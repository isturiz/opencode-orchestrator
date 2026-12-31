import type { FormAnswer, SessionInfo } from "@opencode/client"
import { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { deriveID, type Kind, lastTurn, type Origin, render } from "./notice.ts"
import { findRequest, markAnswered, replyToForm, trackRequests, unmarkAnswered } from "./requests.ts"

// Time for the user to answer in the session itself before it is shown in the orchestrator.
const REQUEST_DELAY_MS = 30_000
// Clients mark a turn as viewed right after it ends when the session is on screen.
const VIEWED_DELAY_MS = 5_000

const EVENTS = [
  "form.created",
  "form.replied",
  "form.cancelled",
  "permission.asked",
  "permission.replied",
  "session.metadata.updated",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
] as const

const ON_SCREEN =
  "A copy of this form is already open for the user here, in your own conversation with them, and their answer goes to the session by itself. Don't ask it again and don't decide it yourself. Only if they answer in words, send their decision as shown above."
const NOT_ON_SCREEN =
  "The session is stopped until this is answered, and the form could not be shown here. Ask the user, and don't decide it yourself. Once they decide, send their decision as shown above."

// Not part of OpenCode: a plugin may add it.
const NOTIFY_TOOL = "notify_phone"
const NOTIFY = `The user may not be looking at this session: use ${NOTIFY_TOOL} now to say what is waiting here.`

const NEXT = {
  question: ON_SCREEN,
  permission: ON_SCREEN,
  unsent: "The user thinks this is answered. Tell them it did not count, and why.",
  turn: "The user hasn't seen this yet. Tell them what matters, above all any question or decision it leaves to them.",
  failed: "The session stopped. Tell the user.",
  update: "For your information: the user already knows, so this notice needs no reply.",
} satisfies Record<Kind, string>

const LABEL = {
  question: "Waiting for an answer",
  permission: "Waiting for a permission",
  unsent: "Answer not used",
  turn: "Finished a turn",
  failed: "Failed",
  update: "Update",
} satisfies Record<Kind, string>

const sessionInput = { type: "string", description: "Session ID (ses_...)" }

/** The session that `session` reports to, kept in its metadata so that it survives restarts. */
const orchestratorOf = (session: SessionInfo) => {
  const link = session.metadata?.orchestrator
  if (!link || typeof link !== "object" || Array.isArray(link)) return undefined
  return typeof link.sessionID === "string" ? link.sessionID : undefined
}

/**
 * Suggests the tool that reaches the user elsewhere, only to sessions that have it. The notice can't say so when it is
 * sent: that happens in the location of the session that asks, and only a request tells which tools its reader has.
 */
const suggestNotifying = ({ tools, messages }: Pick<SessionContext, "tools" | "messages">) => {
  if (!Object.hasOwn(tools, NOTIFY_TOOL)) return
  for (const [index, message] of messages.entries()) {
    if (message.role !== "user" || message.metadata?.source !== "orchestrator" || !message.metadata.onScreen) continue
    // Replaced, not edited: OpenCode shares the parts with its own history.
    messages[index] = { ...message, content: [...message.content, { type: "text", text: NOTIFY }] }
  }
}

const parseModel = (reference: string) => {
  const [, providerID, id, variant] = /^([^/#]+)\/([^#]+)(?:#(.+))?$/.exec(reference) ?? []
  if (!providerID || !id) throw new Error(`"${reference}" is not a model reference such as providerID/modelID#variant`)
  return { providerID, id, variant }
}

export default Plugin.define({
  id: "orchestrator",
  async setup(ctx) {
    const delay = <Fallback>(name: string, fallback: Fallback) => {
      const value = ctx.options[name]
      return typeof value === "number" ? value : fallback
    }
    const requestDelay = delay("requestDelayMs", REQUEST_DELAY_MS)
    const viewedDelay = delay("viewedDelayMs", VIEWED_DELAY_MS)

    const rootOf = async (session: SessionInfo) => {
      let root = session
      while (root.parentID) root = await ctx.session.get({ sessionID: root.parentID })
      return root
    }

    type Source = { root: SessionInfo; orchestrator: string }

    /** Where a session's notices go. Every location runs this plugin, so each one only handles its own sessions. */
    const sourceOf = async (sessionID: string): Promise<Source | undefined> => {
      const session = await ctx.session.get({ sessionID }).catch(() => undefined)
      if (!session || session.location.directory !== ctx.location.directory) return undefined
      const root = await rootOf(session)
      const orchestrator = orchestratorOf(root)
      return orchestrator ? { root, orchestrator } : undefined
    }

    const notify = async (id: string, orchestrator: string, origin: Origin, kind: Kind, body: string, hidden = false) => {
      await ctx.session.synthetic({
        sessionID: orchestrator,
        id,
        text: render(kind, origin, body, hidden ? NOT_ON_SCREEN : NEXT[kind]),
        description: `${LABEL[kind]}: ${origin.title}`,
        metadata: { source: "orchestrator", sessionID: origin.id, kind, onScreen: NEXT[kind] === ON_SCREEN && !hidden },
        // An update waits in the inbox, without using the model, until the orchestrator next runs.
        resume: kind !== "update",
      })
    }
    // OpenCode gives the event's own suffix to the message that marks the end of a turn, so the ID is derived.
    const send = (eventID: string, { root, orchestrator }: Source, kind: Kind, body: string) =>
      notify(
        deriveID("msg", eventID),
        orchestrator,
        { id: root.id, title: root.title ?? root.id, directory: root.location.directory },
        kind,
        body,
      )

    const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; run: () => Promise<void> }>()
    const report = (error: unknown) => console.error("orchestrator:", error)
    const flush = async (key: string) => {
      const entry = pending.get(key)
      if (!entry) return
      clearTimeout(entry.timer)
      pending.delete(key)
      await entry.run().catch(report)
    }
    const schedule = (key: string, ms: number, run: () => Promise<void>) =>
      pending.set(key, { timer: setTimeout(() => void flush(key), ms), run })

    const requests = trackRequests({
      ctx,
      delay: requestDelay,
      // These two are only shortened by the tests.
      pollDelay: delay("pollMs", undefined),
      closedDelay: delay("closedCheckMs", undefined),
      rootOf,
      orchestratorOf,
      send: notify,
      report,
    })

    const finish = async (eventID: string, sessionID: string) => {
      const source = await sourceOf(sessionID)
      // A subagent reports to its parent, which is the one that ends the turn.
      if (!source || source.root.id !== sessionID) return
      const turn = lastTurn(await ctx.session.context({ sessionID }), source.orchestrator)
      if (!turn) return
      schedule(eventID, viewedDelay, async () => {
        const { time } = await ctx.session.get({ sessionID })
        const viewed = (time.viewed ?? 0) >= (time.idle ?? Number.POSITIVE_INFINITY)
        await send(eventID, source, viewed ? "update" : "turn", turn)
      })
    }

    const handle = async (event: Awaited<ReturnType<typeof next>>) => {
      switch (event.type) {
        case "form.created":
          return requests.form(event.data.form, event.location?.directory)
        case "form.replied":
          return requests.settled(event.data.id, { answer: event.data.answer })
        case "form.cancelled":
          return requests.settled(event.data.id, undefined)
        case "permission.asked":
          return requests.permission(event.data)
        case "permission.replied":
          return requests.settled(event.data.requestID, { reply: event.data.reply })
        case "session.metadata.updated": {
          const session = await ctx.session.get({ sessionID: event.data.sessionID }).catch(() => undefined)
          if (!session || session.parentID || session.location.directory !== ctx.location.directory) return
          return requests.adopt(session, 0)
        }
        case "session.execution.succeeded":
          await requests.dropAbandoned().catch(report)
          return finish(event.id, event.data.sessionID)
        case "session.execution.failed":
        case "session.execution.interrupted": {
          await requests.dropAbandoned().catch(report)
          const { sessionID } = event.data
          const failed = event.type === "session.execution.failed"
          // Work interrupted by a shutdown or by a newer message goes on afterwards.
          if (!failed && (event.data.reason === "shutdown" || event.data.reason === "superseded")) return
          const source = await sourceOf(sessionID)
          if (!source || source.root.id !== sessionID) return
          const byUser = !failed && event.data.reason === "user"
          const reason = failed
            ? event.data.error.message
            : byUser
              ? "The user interrupted the session."
              : "The session was stopped because it was inactive."
          const turn = lastTurn(await ctx.session.context({ sessionID }), source.orchestrator)
          return send(event.id, source, byUser ? "update" : "failed", [reason, turn].filter(Boolean).join("\n\n"))
        }
      }
    }

    const controller = new AbortController()
    const events = ctx.event.subscribe({ types: [...EVENTS], signal: controller.signal })[Symbol.asyncIterator]()
    const next = async () => (await events.next()).value
    const listen = async () => {
      // Asked for first, so that no event is lost meanwhile.
      let upcoming = next()
      await requests.resume().catch(report)
      while (true) {
        const event = await upcoming
        if (!event) return
        await handle(event).catch(report)
        upcoming = next()
      }
    }
    void listen().catch((error) => {
      if (!controller.signal.aborted) console.error("orchestrator: the event stream ended", error)
    })

    const own = async (callerID: string, sessionID: string) => {
      const caller = await rootOf(await ctx.session.get({ sessionID: callerID }))
      const target = await rootOf(await ctx.session.get({ sessionID }))
      if (orchestratorOf(target) !== caller.id) throw new Error(`${sessionID} does not report to this session`)
    }

    // The same for the requests that reuse the conversation's cached prefix.
    await ctx.session.hook("context", suggestNotifying)
    await ctx.session.hook("compaction", suggestNotifying)
    await ctx.session.hook("generate", suggestNotifying)

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "orchestrator",
        description:
          "Start or follow sessions in other projects that report back here: questions, permissions, results and failures arrive on their own",
      })
      editor.add({
        name: "delegate",
        description:
          "Start a session in a project's directory that reports back to this one on its own: when it needs an answer or a permission, after each turn, and if it fails. Use it when the user asks for a visible session or their instructions call for one. Don't poll it.",
        input: {
          type: "object",
          properties: {
            directory: { type: "string", description: "Existing directory: absolute, relative to this session's, or with ~" },
            title: { type: "string", description: "Short, specific title" },
            prompt: { type: "string", description: "The task, with all the context it needs" },
            agent: { type: "string", description: "Agent ID. Defaults to the configured one" },
            model: { type: "string", description: "providerID/modelID or providerID/modelID#variant. Defaults to this session's" },
          },
          required: ["directory", "title", "prompt"],
          additionalProperties: false,
        },
        options: { namespace: "orchestrator", codemode: true },
        execute: async (raw, context) => {
          const input = raw as { directory: string; title: string; prompt: string; agent?: string; model?: string }
          const caller = await rootOf(await ctx.session.get({ sessionID: context.sessionID }))
          const directory = path.resolve(caller.location.directory, input.directory.replace(/^~(?=\/|$)/, homedir()))
          if (!(await stat(directory).catch(() => undefined))?.isDirectory()) throw new Error(`${directory} is not a directory`)
          const session = await ctx.session.create({
            title: input.title,
            agent: input.agent,
            model: input.model ? parseModel(input.model) : caller.model,
            location: { directory },
            metadata: { orchestrator: { sessionID: caller.id } },
          })
          await ctx.session.prompt({
            sessionID: session.id,
            text: input.prompt,
            // As OpenCode's own session.prompt tool does, so the message doesn't pass for the user's.
            metadata: { sessionOrigin: { sessionID: caller.id } },
          })
          return { content: `Started ${session.id} in ${session.location.directory}. It will report back here.` }
        },
      })
      editor.add({
        name: "follow",
        description:
          "Make an existing session report back to this one, as if it had been delegated, or stop it from doing so. Use it when the user asks to follow a session.",
        input: {
          type: "object",
          properties: { sessionID: sessionInput, stop: { type: "boolean", description: "Stop following it" } },
          required: ["sessionID"],
          additionalProperties: false,
        },
        options: { namespace: "orchestrator", codemode: true },
        execute: async (raw, context) => {
          const { sessionID, stop } = raw as { sessionID: string; stop?: boolean }
          const caller = await rootOf(await ctx.session.get({ sessionID: context.sessionID }))
          const target = await ctx.session.get({ sessionID })
          if (target.parentID) throw new Error(`${sessionID} is a subagent. Follow its main session instead: ${target.parentID}`)
          const { orchestrator: _, ...metadata } = target.metadata ?? {}
          if (stop) {
            await own(caller.id, sessionID)
            await ctx.session.update({ sessionID, metadata })
            return { content: `${sessionID} no longer reports here.` }
          }
          // Two sessions that report to each other would wake each other forever.
          for (let id: string | undefined = caller.id; id; ) {
            if (id === sessionID) throw new Error(`This session is, or reports to, ${sessionID}`)
            id = orchestratorOf(await ctx.session.get({ sessionID: id }))
          }
          await ctx.session.update({ sessionID, metadata: { ...metadata, orchestrator: { sessionID: caller.id } } })
          return {
            content: [
              `${sessionID} "${target.title ?? ""}" in ${target.location.directory} now reports here.`,
              lastTurn(await ctx.session.context({ sessionID }), caller.id) ?? "It has no replies yet.",
              "If it is waiting for an answer or a permission, that will appear here now.",
            ].join("\n\n"),
          }
        },
      })
      editor.add({
        name: "answer",
        description:
          "Answer a question that a session reporting to this one asked. Only pass on what the user decided: never answer for them.",
        input: {
          type: "object",
          properties: {
            sessionID: { type: "string", description: "Session ID (ses_...) that the notice gives for the answer" },
            formID: { type: "string", description: "Form ID (frm_...) from the notice" },
            answer: {
              type: "object",
              description:
                "Answer for each field key in the notice: an option's value or free text, or a list of them when several are allowed",
              additionalProperties: true,
            },
          },
          required: ["sessionID", "formID", "answer"],
          additionalProperties: false,
        },
        options: { namespace: "orchestrator", codemode: true },
        execute: async (raw, context) => {
          const { sessionID, formID, answer } = raw as { sessionID: string; formID: string; answer: FormAnswer }
          const caller = await rootOf(await ctx.session.get({ sessionID: context.sessionID }))
          const request = await findRequest(ctx, formID)
          // The form of an MCP server has no session of its own to check.
          if (request?.orchestrator !== caller.id || request.sessionID !== sessionID) await own(caller.id, sessionID)
          await markAnswered(ctx, formID)
          await replyToForm(ctx, request?.origin.directory ?? "", sessionID, formID, answer).catch(async (error) => {
            await unmarkAnswered(ctx, formID)
            throw error
          })
          return { content: "Answered. The session goes on and will report back here." }
        },
      })
    })

    return async () => {
      controller.abort()
      requests.stop()
      // A reload must not lose the notices that were still waiting.
      await Promise.all([...pending.keys()].map(flush))
    }
  },
})
