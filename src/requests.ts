import type { FormAnswer, FormInfo, PermissionReply, PermissionRequest, SessionInfo } from "@opencode/client"
import type { Plugin } from "@opencode/plugin"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import {
  copyOfForm,
  copyOfPermission,
  decisionOf,
  deriveID,
  describeAnswer,
  describeForm,
  describePermission,
  howToAnswer,
  howToReply,
  summarizePermission,
  type Kind,
  type Origin,
} from "./notice.ts"

const POLL_MS = 2_000
// Long enough for OpenCode to drop the forms of a location that is closing.
const CLOSED_CHECK_MS = 1_000
// MCP servers ask per location, not per session, so OpenCode gives this owner to their forms.
const GLOBAL = "global"

// OpenCode keeps forms and permission requests in memory, so the ones of another run of the server are gone.
const SERVER_RUN = performance.timeOrigin

type Asked = { type: "form"; form: FormInfo } | { type: "permission"; permission: PermissionRequest }

/** Something a session waits for. Kept in storage until it is settled, so that no copy outlives a reload. */
type Request = Asked & {
  id: string
  sessionID: string
  orchestrator: string
  origin: Origin
  /** When it has waited long enough to show it in the orchestrator. */
  due: number
  state: "waiting" | "shown" | "dismissed"
  run: number
}

type Outcome = { answer: FormAnswer } | { reply: PermissionReply } | undefined

type Options = {
  ctx: Plugin.Context
  delay: number
  pollDelay?: number
  closedDelay?: number
  rootOf: (session: SessionInfo) => Promise<SessionInfo>
  orchestratorOf: (session: SessionInfo) => string | undefined
  send: (id: string, orchestrator: string, origin: Origin, kind: Kind, body: string, hidden?: boolean) => Promise<void>
  report: (error: unknown) => void
}

export type Requests = ReturnType<typeof trackRequests>

const run = promisify(execFile)

/** The plugin context only reaches forms owned by a session, so the ones of MCP servers go through OpenCode's API. */
const api = async (directory: string, method: string, route: string, body?: unknown) => {
  const url = `${route}?${new URLSearchParams({ "location[directory]": directory })}`
  const data = body === undefined ? [] : ["--data", JSON.stringify(body)]
  const { stdout } = await run(process.execPath, ["api", method, url, ...data], { timeout: 15_000 }).catch((error) => {
    throw new Error(String(error.stderr || error.message).trim().split("\n")[0])
  })
  return stdout.trim() ? JSON.parse(stdout).data : undefined
}

export const replyToForm = (ctx: Plugin.Context, directory: string, sessionID: string, formID: string, answer: FormAnswer) =>
  sessionID === GLOBAL
    ? api(directory, "post", `/api/session/${GLOBAL}/form/${formID}/reply`, { answer })
    : ctx.session.form.reply({ sessionID, formID, answer })

const requestKey = (id: string) => `request/${id}`
// The tool runs in the orchestrator's location, and the event of its answer is handled in the session's.
const answeredKey = (id: string) => `answered/${id}`

export const findRequest = async (ctx: Plugin.Context, id: string) =>
  (await ctx.storage.get(requestKey(id))) as unknown as Request | undefined

/** Marks an answer sent by the tool, whose result already tells the orchestrator about it. */
export const markAnswered = (ctx: Plugin.Context, id: string) => ctx.storage.set(answeredKey(id), true)
export const unmarkAnswered = (ctx: Plugin.Context, id: string) => ctx.storage.remove(answeredKey(id))

/**
 * Shows what the sessions of this location wait for in their orchestrators, as copies of the original forms. An answer
 * to a copy goes to the original, and settling the original closes its copy.
 */
export function trackRequests({ ctx, delay, pollDelay = POLL_MS, closedDelay = CLOSED_CHECK_MS, rootOf, orchestratorOf, send, report }: Options) {
  const here = ctx.location.directory
  const requests = new Map<string, Request>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const relayed = new Set<string>()
  const missing = new Set<string>()
  const copyID = (id: string) => deriveID("frm", id)

  const later = (id: string, ms: number, action: () => Promise<void>) => {
    clearTimeout(timers.get(id))
    timers.set(
      id,
      setTimeout(() => {
        timers.delete(id)
        void action().catch(report)
      }, ms),
    )
  }

  const save = (request: Request) => ctx.storage.set(requestKey(request.id), JSON.parse(JSON.stringify(request)))

  /** Takes a request that is over. Undefined when something else already did. */
  const take = async (id: string) => {
    const request = requests.get(id)
    requests.delete(id)
    missing.delete(id)
    clearTimeout(timers.get(id))
    timers.delete(id)
    if (request) await ctx.storage.remove(requestKey(id))
    return request
  }

  const closeCopy = (request: Request, message: string) =>
    ctx.session.form.cancel({ sessionID: request.orchestrator, formID: copyID(request.id), message })

  const copyState = async (request: Request) => {
    const input = { sessionID: request.orchestrator, formID: copyID(request.id) }
    return (await ctx.session.form.get(input).catch(() => undefined))?.state
  }

  const isPending = async (request: Request) => {
    const { id, sessionID } = request
    if (request.type === "permission")
      return (await ctx.permission.list({ sessionID }).catch(() => [])).some((item) => item.id === id)
    const forms: readonly FormInfo[] =
      sessionID === GLOBAL
        ? await api(here, "get", `/api/session/${GLOBAL}/form`)
        : await ctx.session.form.list({ sessionID }).catch(() => [])
    return forms.some((item) => item.id === id)
  }

  /** Tells the orchestrator that an answer the user gave there did not count. */
  const refuse = (request: Request, answer: FormAnswer, reason: string) =>
    send(
      deriveID("msg", `${request.id}/unsent`),
      request.orchestrator,
      request.origin,
      "unsent",
      `The user answered here:\n${describe(request, answer)}\n\nIt was not used: ${reason}`,
    )

  const show = async (request: Request) => {
    // An interrupted session drops its permission requests without an event.
    if (request.type === "permission" && !(await isPending(request))) return void (await take(request.id))
    if (!requests.has(request.id)) return
    const again = request.state === "shown"
    // Saved first, so that a copy can always be found and closed.
    request.state = "shown"
    await save(request)
    const copy =
      request.type === "form" ? copyOfForm(request.form, request.origin) : copyOfPermission(request.permission, request.origin)
    const created = await ctx.session.form.create({ ...copy, id: copyID(request.id), sessionID: request.orchestrator }).then(
      () => true,
      (error) => {
        report(error)
        return false
      },
    )
    // It was settled while its copy was being created.
    if (!requests.has(request.id)) return void (await closeCopy(request, "No longer needed").catch(() => undefined))
    if (again) return
    const kind = request.type === "form" ? "question" : "permission"
    const body =
      request.type === "form"
        ? `${describeForm(request.form)}\n\n${howToAnswer(request.form)}`
        : `${describePermission(request.permission)}\n\n${howToReply(request.permission)}`
    await send(deriveID("msg", request.id), request.orchestrator, request.origin, kind, body, !created)
  }

  const track = async (asked: Asked, origin: Origin, orchestrator: string, wait: number) => {
    const { id, sessionID } = asked.type === "form" ? asked.form : asked.permission
    if (requests.has(id)) return
    const request: Request = {
      ...asked,
      id,
      sessionID,
      orchestrator,
      origin,
      due: Date.now() + wait,
      state: "waiting",
      run: SERVER_RUN,
    }
    requests.set(id, request)
    await save(request)
    if (requests.has(id)) later(id, wait, () => show(request))
    else await ctx.storage.remove(requestKey(id))
  }

  const settle = async (id: string, outcome: Outcome) => {
    const request = await take(id)
    const byTool = await ctx.storage.get(answeredKey(id))
    if (byTool && request) await ctx.storage.remove(answeredKey(id))
    if (!request) return
    const fromCopy = relayed.delete(id)
    if (request.state === "shown" && !fromCopy) {
      const closed = await closeCopy(request, "Settled in the session").then(
        () => true,
        () => false,
      )
      const state = closed ? undefined : await copyState(request)
      if (state?.status === "answered") await refuse(request, state.answer, "the session was answered or stopped first.")
    }
    if (!outcome || byTool) return
    // A quick approval changes nothing the orchestrator knows; a rejection does.
    if ("reply" in outcome && outcome.reply !== "reject" && request.state === "waiting") return
    const text = "answer" in outcome ? describe(request, outcome.answer) : `${describe(request)}\n→ ${outcome.reply}`
    // OpenCode also rejects what is pending when the session is deleted or its location reloads.
    const stopped = "reply" in outcome && outcome.reply === "reject" && !fromCopy
    const intro = stopped
      ? "This was rejected in the session, by the user or because the session stopped"
      : `The user answered ${fromCopy ? "in the form shown here" : "in the session"}`
    await send(deriveID("msg", `${id}/settled`), request.orchestrator, request.origin, "update", `${intro}:\n${text}`)
  }

  /** Passes the answer to a copy on to its original, and only to that one. */
  const relay = async (request: Request, answer: FormAnswer) => {
    const { id, sessionID } = request
    relayed.add(id)
    try {
      if (request.type === "form") await replyToForm(ctx, here, sessionID, id, answer)
      else await ctx.permission.reply({ sessionID, requestID: id, decision: decisionOf(answer) })
    } catch (error) {
      relayed.delete(id)
      const waiting = await isPending(request).catch(() => true)
      request.state = "dismissed"
      await save(request)
      const reason = waiting
        ? `it could not be sent, and the session still waits (${(error as Error).message}).`
        : "the session was answered or stopped first."
      await refuse(request, answer, reason)
    }
  }

  /** Closing a copy decides nothing: the session goes on waiting. */
  const dismiss = (request: Request) =>
    later(request.id, closedDelay, async () => {
      const state = await copyState(request)
      if (!requests.has(request.id)) return
      // Its location was closed for being idle, not by the user.
      if (state?.status !== "cancelled") return show(request)
      request.state = "dismissed"
      await save(request)
      await send(
        deriveID("msg", `${request.id}/dismissed`),
        request.orchestrator,
        request.origin,
        "update",
        `The user closed this form here without answering it, so the session still waits:\n${describe(request)}`,
      )
    })

  const settled = async (id: string, outcome: Outcome) => {
    if (requests.has(id)) return settle(id, outcome)
    const request = [...requests.values()].find((item) => item.state === "shown" && copyID(item.id) === id)
    if (!request) return
    if (outcome && "answer" in outcome) return relay(request, outcome.answer)
    dismiss(request)
  }

  const originOf = (root: SessionInfo): Origin => ({
    id: root.id,
    title: root.title ?? root.id,
    directory: root.location.directory,
  })

  /** The sessions that may have made an MCP server ask: the ones running a tool of that server, or any running one. */
  const askers = async (server: string) => {
    const { data } = await ctx.session.list({ directory: here, limit: 100 })
    const running = data.filter(({ time }) => (time.busy ?? 0) > (time.idle ?? 0))
    const calling: SessionInfo[] = []
    for (const session of running) {
      const last = (await ctx.session.context({ sessionID: session.id })).findLast((message) => message.type === "assistant")
      const calls = last?.content.filter((part) => part.type === "tool" && part.state.status === "running") ?? []
      if (server && JSON.stringify(calls).includes(server)) calling.push(session)
    }
    const roots = await Promise.all((calling.length ? calling : running).map(rootOf))
    return [...new Map(roots.map((root) => [root.id, root])).values()]
  }

  const askedByServer = async (form: FormInfo) => {
    const roots = await askers(String(form.metadata?.server ?? ""))
    const linked = roots.find(orchestratorOf)
    if (!linked) return
    const titles = roots.map((root) => root.title ?? root.id).join(" or ")
    const origin = roots.length > 1 ? { ...originOf(linked), title: titles } : originOf(linked)
    await track({ type: "form", form }, origin, orchestratorOf(linked)!, delay)
  }

  /** OpenCode can leave the form of an MCP server open when the session that caused it stops. */
  const dropAbandoned = async () => {
    for (const request of [...requests.values()]) {
      if (request.type !== "form" || request.sessionID !== GLOBAL) continue
      const roots = await askers(String(request.form.metadata?.server ?? ""))
      if (!roots.some((root) => root.id === request.origin.id)) await settle(request.id, undefined)
    }
  }

  const askedBySession = async (asked: Asked) => {
    const { sessionID } = asked.type === "form" ? asked.form : asked.permission
    const session = await ctx.session.get({ sessionID }).catch(() => undefined)
    // Every location gets every event, so each one only handles its own sessions.
    if (session?.location.directory !== here) return
    const root = await rootOf(session)
    const orchestrator = orchestratorOf(root)
    if (orchestrator) await track(asked, originOf(root), orchestrator, delay)
  }

  /** Brings a session's requests in line with the orchestrator it reports to now. */
  const adopt = async (root: SessionInfo, wait: number) => {
    const orchestrator = orchestratorOf(root)
    for (const request of [...requests.values()]) {
      if (request.origin.id !== root.id || request.orchestrator === orchestrator) continue
      await take(request.id)
      if (request.state === "shown") await closeCopy(request, "No longer followed").catch(() => undefined)
    }
    if (!orchestrator) return
    const children = await ctx.session.list({ parentID: root.id, limit: 100 })
    for (const { id: sessionID } of [root, ...children.data]) {
      for (const form of await ctx.session.form.list({ sessionID }))
        await track({ type: "form", form }, originOf(root), orchestrator, wait)
      for (const permission of await ctx.permission.list({ sessionID }))
        await track({ type: "permission", permission }, originOf(root), orchestrator, wait)
    }
  }

  /** Takes up what was open before a reload or a restart. */
  const resume = async () => {
    let after: string | undefined
    do {
      const page = await ctx.storage.scan({ prefix: "request/", after, limit: 100 })
      for (const { value } of page.entries) {
        const request = value as unknown as Request
        if (request.run !== SERVER_RUN) await ctx.storage.remove(requestKey(request.id))
        if (request.run !== SERVER_RUN || request.origin.directory !== here || requests.has(request.id)) continue
        requests.set(request.id, request)
        if (!(await isPending(request).catch(() => true))) {
          await settle(request.id, undefined)
          continue
        }
        if (request.state === "waiting") later(request.id, Math.max(0, request.due - Date.now()), () => show(request))
        if (request.state !== "shown") continue
        const state = await copyState(request)
        if (state?.status === "answered") await relay(request, state.answer)
        else if (state?.status !== "pending") dismiss(request)
      }
      after = page.next
    } while (after)
    const { data } = await ctx.session.list({ directory: here, limit: 100 })
    for (const session of data)
      if (orchestratorOf(session) && !session.parentID) await adopt(session, delay)
  }

  const poll = async () => {
    for (const request of [...requests.values()]) {
      if (request.type !== "permission" || request.state === "waiting") continue
      if (await isPending(request)) missing.delete(request.id)
      // Seen twice, so that the event of a normal reply is handled first.
      else if (missing.has(request.id)) await settle(request.id, undefined)
      else if (requests.has(request.id)) missing.add(request.id)
    }
  }
  let polling = false
  const interval = setInterval(() => {
    if (polling) return
    polling = true
    void poll()
      .catch(report)
      .finally(() => (polling = false))
  }, pollDelay)

  return {
    resume,
    adopt,
    dropAbandoned,
    settled,
    form: (form: FormInfo, directory: string | undefined) => {
      if (form.sessionID !== GLOBAL) return askedBySession({ type: "form", form })
      return directory === here ? askedByServer(form) : undefined
    },
    permission: (permission: PermissionRequest) => askedBySession({ type: "permission", permission }),
    /** Leaves the copies open: `resume` takes them up again. */
    stop: () => {
      clearInterval(interval)
      for (const timer of timers.values()) clearTimeout(timer)
    },
  }
}

/** What was asked, for a notice that comes after the one that showed it in full. */
const describe = (request: Request, answer?: FormAnswer) => {
  if (request.type === "permission") {
    const text = summarizePermission(request.permission)
    return answer ? `${text}\n→ ${decisionOf(answer)}` : text
  }
  if (!answer) return describeForm(request.form)
  const { metadata } = request.form
  // The fields of a question say what was asked; the ones of other forms may be just "Decision".
  const asked = metadata?.kind !== "question" && typeof metadata?.message === "string" ? `${metadata.message}\n` : ""
  return `${asked}${describeAnswer(request.form, answer)}`
}
