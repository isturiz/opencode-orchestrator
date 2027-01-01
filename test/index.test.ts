import { afterEach, expect, test } from "bun:test"
import { tmpdir } from "node:os"
import plugin from "../src/index.ts"

type Notice = { sessionID: string; id: string; text: string; resume: boolean; metadata: { kind: string; onScreen: boolean } }
type Request = { tools: object; messages: Array<{ role: string; content: Array<{ type: string; text: string }>; metadata: object }> }
type Tool = { name: string; execute: (input: unknown, context: unknown) => Promise<{ content: string }> }

const DELAY = 20
const settle = () => Bun.sleep(DELAY * 3)
const stops: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

const form = {
  id: "frm_00000000b001abc",
  sessionID: "ses_work",
  title: "Questions",
  metadata: { kind: "question", tool: { messageID: "msg_1", id: "call_1" } },
  fields: [
    {
      key: "q0",
      type: "string",
      description: "Which database?",
      custom: true,
      options: [
        { value: "pg", label: "Postgres", description: "Best for production" },
        { value: "SQLite", label: "SQLite" },
      ],
    },
  ],
}
const permission = {
  id: "per_00000000b002abc",
  sessionID: "ses_work",
  action: "shell",
  resources: ["rm -rf build", "rm -rf dist"],
  message: "Deletes files",
}

const reply = [
  { type: "idle" },
  { type: "user", text: "Migrate the data", metadata: { sessionOrigin: { sessionID: "ses_boss" } } },
  { type: "user", text: "Use the new schema" },
  { type: "assistant", content: [{ type: "text", text: "Done. Shall I deploy?" }] },
  { type: "idle" },
]

/** A server with two locations, /boss and /work, that settles forms and permissions as OpenCode does. */
const start = async (options: { delay?: number; only?: string } = {}) => {
  const linked = { orchestrator: { sessionID: "ses_boss" } }
  const session = (id: string, extra = {}) => ({ id, title: id, time: { idle: 100 }, location: { directory: "/work" }, ...extra })
  const sessions: Record<string, any> = {
    ses_boss: session("ses_boss", { location: { directory: "/boss" }, model: { providerID: "acme", id: "one" } }),
    ses_work: session("ses_work", { metadata: linked }),
    ses_child: session("ses_child", { parentID: "ses_work", metadata: linked }),
    ses_free: session("ses_free", { metadata: { keep: true } }),
  }
  const forms = new Map<string, any>()
  const permissions = new Map<string, any>()
  const decisions: any[] = []
  const notices: Notice[] = []
  const prompts: any[] = []
  const storage = new Map<string, unknown>()
  const streams = new Set<{ queue: unknown[]; wake: () => void }>()
  let sequence = 0

  const emit = (type: string, data: unknown, directory = "/work") => {
    const suffix = `00000000a${String(++sequence).padStart(3, "0")}AbCdEfGhIjKlMn`
    for (const stream of streams) {
      stream.queue.push({ id: `evt_${suffix}`, type, data, location: { directory } })
      stream.wake()
    }
    return suffix
  }
  const find = (sessionID: string) => {
    if (!sessions[sessionID]) throw new Error("Session not found")
    return sessions[sessionID]
  }
  const pendingForm = ({ sessionID, formID }: any) => {
    const entry = forms.get(formID)
    if (entry?.sessionID !== sessionID) throw new Error("Form not found")
    if (entry.state.status !== "pending") throw new Error("Form already settled")
    return entry
  }
  const api = {
    get: async ({ sessionID }: any) => find(sessionID),
    list: async ({ directory, parentID }: any) => ({
      data: Object.values(sessions).filter((item) =>
        parentID ? item.parentID === parentID : item.location.directory === directory,
      ),
    }),
    context: async ({ sessionID }: any) => sessions[sessionID].messages ?? reply,
    create: async (input: any) => (sessions.ses_new = session("ses_new", input)),
    update: async ({ sessionID, ...changes }: any) => {
      Object.assign(find(sessionID), changes)
      emit("session.metadata.updated", { sessionID, metadata: changes.metadata })
    },
    prompt: async (input: unknown) => void prompts.push(input),
    synthetic: async (input: Notice) => {
      find(input.sessionID)
      notices.push(input)
    },
    form: {
      list: async ({ sessionID }: any) =>
        [...forms.values()].filter((item) => item.sessionID === sessionID && item.state.status === "pending"),
      get: async ({ formID }: any) => {
        if (!forms.has(formID)) throw new Error("Form not found")
        return forms.get(formID)
      },
      create: async (input: any) => {
        const owner = input.sessionID === "global" ? "/work" : find(input.sessionID).location.directory
        if (forms.has(input.id)) throw new Error("Form already exists")
        forms.set(input.id, { ...input, state: { status: "pending" } })
        emit("form.created", { form: input }, owner)
      },
      reply: async (input: any) => {
        const entry = pendingForm(input)
        entry.state = { status: "answered", answer: input.answer }
        emit("form.replied", { id: entry.id, sessionID: entry.sessionID, answer: input.answer })
      },
      cancel: async (input: any) => {
        const entry = pendingForm(input)
        entry.state = { status: "cancelled", message: input.message }
        emit("form.cancelled", { id: entry.id, sessionID: entry.sessionID })
      },
    },
  }
  const permissionApi = {
    list: async ({ sessionID }: any) => [...permissions.values()].filter((item) => item.sessionID === sessionID),
    reply: async ({ requestID, sessionID, decision }: any) => {
      if (!permissions.delete(requestID)) throw new Error("Permission request not found")
      decisions.push(decision)
      emit("permission.replied", { requestID, sessionID, reply: decision })
    },
  }

  const load = async (directory: string) => {
    const tools = new Map<string, Tool>()
    const hooks = new Map<string, (request: Request) => void>()
    const stop = (await plugin.setup({
      options: {
        requestDelayMs: options.delay ?? DELAY,
        viewedDelayMs: options.delay ?? DELAY,
        closedCheckMs: DELAY,
        pollMs: DELAY,
      },
      location: { directory },
      event: {
        subscribe: async function* ({ signal }: { signal: AbortSignal }) {
          const stream = { queue: [] as unknown[], wake: () => {} }
          streams.add(stream)
          signal.addEventListener("abort", () => stream.wake())
          while (!signal.aborted) {
            if (stream.queue.length) yield stream.queue.shift()
            else await new Promise<void>((resolve) => (stream.wake = resolve))
          }
          streams.delete(stream)
        },
      },
      session: { ...api, hook: async (name: string, run: (request: Request) => void) => void hooks.set(name, run) },
      permission: permissionApi,
      storage: {
        get: async (key: string) => storage.get(key),
        set: async (key: string, value: unknown) => void storage.set(key, value),
        remove: async (key: string) => void storage.delete(key),
        scan: async ({ prefix }: { prefix: string }) => ({
          entries: [...storage].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
        }),
      },
      tool: {
        transform: async (register: (editor: unknown) => void) =>
          register({ namespace: () => {}, add: (tool: Tool) => tools.set(tool.name, tool) }),
      },
    } as never)) as () => Promise<void>
    stops.push(stop)
    await Bun.sleep(1)
    return { stop, hooks, call: (name: string, input: unknown) => tools.get(name)!.execute(input, { sessionID: "ses_boss" }) }
  }

  /** What a request adds to a notice, in a session with these tools. */
  const addedTo = (notice: Notice, request: string, tools: object) => {
    const part = Object.freeze({ type: "text", text: notice.text })
    const messages = [{ role: "user", content: [part], metadata: notice.metadata }]
    boss.hooks.get(request)!({ tools, messages })
    return messages[0]!.content.slice(1).map((added) => added.text).join("\n")
  }

  const boss = await load("/boss")
  const work = await load("/work")
  const copies = () => [...forms.values()].filter((item) => item.sessionID === "ses_boss")
  return {
    ...{ sessions, forms, permissions, decisions, notices, prompts, storage, api, copies, load, work, addedTo },
    call: boss.call,
    emit: async (type: string, data: unknown) => {
      const suffix = emit(type, data)
      await Bun.sleep(1)
      return suffix
    },
    ask: (extra = {}) => api.form.create({ ...form, ...extra }),
    askPermission: (extra = {}) => {
      const request = { ...permission, ...extra }
      permissions.set(request.id, request)
      emit("permission.asked", request)
    },
    answerPermission: (decision: string) =>
      permissionApi.reply({ requestID: permission.id, sessionID: "ses_work", decision }),
  }
}

const kinds = (notices: Notice[]) => notices.map((notice) => [notice.metadata.kind, notice.resume])
const states = (forms: any[]) => forms.map((item) => item.state.status)

test("shows a question nobody answered in the orchestrator, as it was asked", async () => {
  const { notices, ask, copies } = await start()
  await ask()
  expect(copies()).toEqual([])
  await settle()
  expect(copies()).toMatchObject([
    {
      title: "ses_work",
      metadata: { kind: "question", message: 'Asked by the session "ses_work" in work' },
      fields: form.fields,
      state: { status: "pending" },
    },
  ])
  expect(copies()[0].metadata.tool).toBeUndefined()
  expect(kinds(notices)).toEqual([["question", true]])
  expect(notices[0]!.sessionID).toBe("ses_boss")
  expect(notices[0]!.text).toContain('- Postgres (value: "pg"): Best for production\n- SQLite\n(any other text is also accepted)')
  expect(notices[0]!.text).toContain(`answer({ sessionID: "ses_work", formID: "${form.id}", answer: { "q0": ... } })`)
  expect(notices[0]!.text).toContain("already open for the user here")
})

test("passes the answer to the copy on to the session", async () => {
  const { forms, notices, storage, ask, copies, api } = await start()
  await ask()
  await settle()
  await api.form.reply({ sessionID: "ses_boss", formID: copies()[0].id, answer: { q0: "pg" } })
  await settle()
  expect(forms.get(form.id).state).toEqual({ status: "answered", answer: { q0: "pg" } })
  expect(kinds(notices)).toEqual([["question", true], ["update", false]])
  expect(notices[1]!.text).toContain("in the form shown here:\nWhich database? → Postgres")
  expect(storage.size).toBe(0)
})

test("closes the copy when the session is answered or its question is cancelled", async () => {
  for (const [end, expected] of [
    ["reply", [["question", true], ["update", false]]],
    ["cancel", [["question", true]]],
  ] as const) {
    const { notices, storage, ask, copies, api } = await start()
    await ask()
    await settle()
    await api.form[end]({ sessionID: "ses_work", formID: form.id, answer: { q0: "pg" } })
    await settle()
    expect(states(copies())).toEqual(["cancelled"])
    expect(kinds(notices)).toEqual(expected as never)
    expect(storage.size).toBe(0)
  }
})

test("shows nothing when the session is answered quickly", async () => {
  const { notices, ask, copies, api } = await start()
  await ask()
  await api.form.reply({ sessionID: "ses_work", formID: form.id, answer: { q0: "pg" } })
  await settle()
  expect(copies()).toEqual([])
  expect(kinds(notices)).toEqual([["update", false]])
  expect(notices[0]!.text).toContain("in the session:\nWhich database? → Postgres")
})

test("keeps the first of two answers and says that the other did not count", async () => {
  for (const order of [["ses_boss", "ses_work"], ["ses_work", "ses_boss"]]) {
    const { forms, notices, storage, ask, copies, api } = await start()
    await ask()
    await settle()
    const ids: Record<string, string> = { ses_boss: copies()[0].id, ses_work: form.id }
    const answers: Record<string, object> = { ses_boss: { q0: "pg" }, ses_work: { q0: "SQLite" } }
    // Both are in before the plugin sees either event.
    for (const sessionID of order) void api.form.reply({ sessionID, formID: ids[sessionID], answer: answers[sessionID] })
    await settle()
    expect(forms.get(form.id).state.answer).toEqual({ q0: "SQLite" })
    expect(kinds(notices).sort()).toEqual([["question", true], ["unsent", true], ["update", false]])
    const unsent = notices.find((notice) => notice.metadata.kind === "unsent")!
    expect(unsent.text).toContain("Which database? → Postgres\n\nIt was not used")
    expect(storage.size).toBe(0)
  }
})

test("never mixes the answers of two open copies", async () => {
  const { forms, ask, copies, api } = await start()
  await ask()
  await ask({ id: "frm_00000000b009xyz", sessionID: "ses_child" })
  await settle()
  await api.form.reply({ sessionID: "ses_boss", formID: copies()[1].id, answer: { q0: "SQLite" } })
  await settle()
  expect(forms.get("frm_00000000b009xyz").state.answer).toEqual({ q0: "SQLite" })
  expect(forms.get(form.id).state.status).toBe("pending")
  expect(states(copies())).toEqual(["pending", "answered"])
})

test("leaves the session waiting when the user closes the copy", async () => {
  const { forms, permissions, notices, ask, askPermission, copies, api, call } = await start()
  await ask()
  askPermission()
  await settle()
  for (const copy of copies()) await api.form.cancel({ sessionID: "ses_boss", formID: copy.id })
  await settle()
  expect(forms.get(form.id).state.status).toBe("pending")
  expect(permissions.size).toBe(1)
  expect(states(copies())).toEqual(["cancelled", "cancelled"])
  expect(kinds(notices).slice(2)).toEqual([["update", false], ["update", false]])
  expect(notices[2]!.text).toContain("the session still waits")
  // It can still be answered in words.
  await call("answer", { sessionID: "ses_work", formID: form.id, answer: { q0: "pg" } })
  expect(forms.get(form.id).state.answer).toEqual({ q0: "pg" })
})

test("opens the copy again when OpenCode closed its location", async () => {
  const { forms, notices, ask, copies, emit } = await start()
  await ask()
  await settle()
  const { id } = copies()[0]
  forms.delete(id)
  await emit("form.cancelled", { id, sessionID: "ses_boss" })
  await settle()
  expect(states(copies())).toEqual(["pending"])
  expect(kinds(notices)).toEqual([["question", true]])
})

test("does not report back the answer it passed on in words", async () => {
  const { forms, notices, storage, ask, copies, call } = await start()
  await ask()
  await settle()
  await call("answer", { sessionID: "ses_work", formID: form.id, answer: { q0: "pg" } })
  await settle()
  expect(forms.get(form.id).state.answer).toEqual({ q0: "pg" })
  expect(states(copies())).toEqual(["cancelled"])
  expect(kinds(notices)).toEqual([["question", true]])
  expect(storage.size).toBe(0)
})

test("shows a permission in full, with only once and reject", async () => {
  const { notices, askPermission, copies } = await start()
  askPermission()
  await settle()
  const [field] = copies()[0].fields
  expect(field.description).toBe("shell: rm -rf build\nrm -rf dist\n\nDeletes files")
  expect(field.options.map((option: { value: string }) => option.value)).toEqual(["reject", "once"])
  expect(field).toMatchObject({ required: true, custom: false })
  expect(kinds(notices)).toEqual([["permission", true]])
  expect(notices[0]!.text).toContain(`/api/session/ses_work/permission/${permission.id}/reply`)
})

test("keeps the options of a long permission on the screen, and says what is missing", async () => {
  const { notices, askPermission, copies, api } = await start()
  const script = Array.from({ length: 40 }, (_, line) => `step ${line + 1}`)
  askPermission({ resources: [`echo ${"x".repeat(500)}`, ...script] })
  await settle()
  const lines = copies()[0].fields[0].description.split("\n")
  expect(lines).toHaveLength(13)
  expect(lines[0]).toHaveLength(161)
  expect(lines.slice(9)).toEqual(["step 9", "(31 more lines; the session has the full text)", "", "Deletes files"])
  expect(notices[0]!.text).toContain("step 40")

  await api.form.reply({ sessionID: "ses_boss", formID: copies()[0].id, answer: { decision: "once" } })
  await settle()
  expect(notices[1]!.text).toContain("31 more lines")
  expect(notices[1]!.text).not.toContain("step 40")
})

test("sends the decision about a permission, and anything unexpected as a rejection", async () => {
  for (const [decision, sent] of [["once", "once"], ["reject", "reject"], ["always", "reject"], [undefined, "reject"]]) {
    const { decisions, notices, askPermission, copies, api } = await start()
    askPermission({ sessionID: "ses_child" })
    await settle()
    await api.form.reply({ sessionID: "ses_boss", formID: copies()[0].id, answer: { decision } })
    await settle()
    expect(decisions).toEqual([sent])
    expect(notices[1]!.text).toContain(`in the form shown here:\n`)
    expect(notices[1]!.text).toContain(`→ ${sent}`)
  }
})

test("closes the copy of a permission answered in the session, or dropped without an event", async () => {
  const answered = await start()
  answered.askPermission()
  await settle()
  await answered.answerPermission("once")
  await settle()
  expect(states(answered.copies())).toEqual(["cancelled"])
  expect(kinds(answered.notices)).toEqual([["permission", true], ["update", false]])

  const dropped = await start()
  dropped.askPermission()
  await settle()
  dropped.permissions.clear()
  await Bun.sleep(DELAY * 5)
  expect(states(dropped.copies())).toEqual(["cancelled"])
  expect(kinds(dropped.notices)).toEqual([["permission", true]])
  expect(dropped.storage.size).toBe(0)
})

test("stays quiet about a quick approval, but not about a rejection", async () => {
  for (const [decision, expected] of [["once", []], ["reject", [["update", false]]]] as const) {
    const { notices, askPermission, answerPermission, copies } = await start()
    askPermission()
    await answerPermission(decision)
    await settle()
    expect(copies()).toEqual([])
    expect(kinds(notices)).toEqual(expected as never)
  }
})

test("asks the orchestrator to do it when the copy can't be shown", async () => {
  const { notices, ask, api } = await start()
  await ask()
  api.form.create = async () => {
    throw new Error("Invalid form")
  }
  await settle()
  expect(kinds(notices)).toEqual([["question", true]])
  expect(notices[0]!.text).toContain("could not be shown here")
})

test("suggests notify_phone for what is on screen, and only to a session that has it", async () => {
  const { notices, addedTo, ask, askPermission, emit, api } = await start()
  await ask()
  askPermission()
  await emit("session.execution.succeeded", { sessionID: "ses_work" })
  await settle()
  expect(notices.map((notice) => notice.metadata.kind).sort()).toEqual(["permission", "question", "turn"])
  for (const notice of notices) {
    expect(notice.text).not.toContain("notify_phone")
    for (const request of ["context", "compaction", "generate"]) {
      expect(addedTo(notice, request, { shell: {} })).toBe("")
      const added = addedTo(notice, request, { shell: {}, notify_phone: {} })
      if (notice.metadata.kind === "turn") expect(added).toBe("")
      else expect(added).toContain("use notify_phone now")
    }
  }

  // Nothing is on screen when the copy could not be shown.
  api.form.create = async () => {
    throw new Error("Invalid form")
  }
  askPermission({ id: "per_00000000b004abc" })
  await settle()
  expect(notices).toHaveLength(4)
  expect(addedTo(notices[3]!, "context", { notify_phone: {} })).toBe("")
})

test("shows the form of an MCP server and tells which session it comes from", async () => {
  const mcp = {
    id: "frm_00000000b003abc",
    sessionID: "global",
    title: "tickets is requesting input",
    metadata: { kind: "mcp-elicitation", server: "tickets", message: "Close ticket 42?" },
  }
  const running = (tool: string) => [{ type: "assistant", content: [{ type: "tool", name: tool, state: { status: "running" } }] }]
  const { sessions, notices, ask, copies, emit } = await start()
  sessions.ses_work.time = sessions.ses_free.time = { busy: 200, idle: 100 }
  sessions.ses_work.messages = running("tickets_close")
  sessions.ses_free.messages = running("shell")
  await ask(mcp)
  await settle()
  expect(copies()).toMatchObject([{ title: "ses_work: tickets is requesting input", metadata: mcp.metadata, fields: form.fields }])
  expect(notices[0]!.text).toContain("Close ticket 42?")

  // OpenCode may leave the original open when the session stops.
  sessions.ses_work.time = { busy: 200, idle: 300 }
  await emit("session.execution.interrupted", { sessionID: "ses_work", reason: "user" })
  await settle()
  expect(states(copies())).toEqual(["cancelled"])

  // Two sessions use the server, so it could be either.
  const both = await start()
  both.sessions.ses_work.time = both.sessions.ses_free.time = { busy: 200, idle: 100 }
  both.sessions.ses_work.messages = both.sessions.ses_free.messages = running("tickets_close")
  await both.ask(mcp)
  await settle()
  expect(both.copies()).toMatchObject([{ title: "ses_work or ses_free: tickets is requesting input" }])

  const none = await start()
  none.sessions.ses_free.time = { busy: 200, idle: 100 }
  await none.ask(mcp)
  await settle()
  expect(none.copies()).toEqual([])
})

test("reports every turn, and only wakes the orchestrator when the user has not seen it", async () => {
  const { sessions, notices, emit } = await start()
  const suffix = await emit("session.execution.succeeded", { sessionID: "ses_work" })
  await settle()
  sessions.ses_work.time = { idle: 100, viewed: 100 }
  await emit("session.execution.succeeded", { sessionID: "ses_work" })
  await settle()
  expect(kinds(notices)).toEqual([["turn", true], ["update", false]])
  expect(notices[0]!.text).not.toContain("Migrate the data")
  // OpenCode stores the end of the turn as `msg_<event suffix>`, and an ID can't be used twice.
  expect(notices[0]!.id).toMatch(/^msg_00000000a001\w{14}$/)
  expect(notices[0]!.id).not.toBe(`msg_${suffix}`)
  expect(notices[0]!.text).toContain("The user wrote in the session:\nUse the new schema\n\nIts reply:\nDone. Shall I deploy?")
})

test("reports failures and ignores interruptions that go on afterwards", async () => {
  const { notices, emit } = await start()
  await emit("session.execution.failed", { sessionID: "ses_work", error: { type: "x", message: "No credit" } })
  await emit("session.execution.interrupted", { sessionID: "ses_work", reason: "shutdown" })
  await emit("session.execution.interrupted", { sessionID: "ses_work", reason: "user" })
  expect(kinds(notices)).toEqual([["failed", true], ["update", false]])
  expect(notices[0]!.text).toContain("No credit")
  expect(notices[1]!.text).toContain("interrupted the session.\n\nThe user wrote in the session:\nUse the new schema")
})

test("ignores sessions without an orchestrator and subagent turns", async () => {
  const { notices, copies, emit, ask } = await start()
  await emit("session.execution.succeeded", { sessionID: "ses_free" })
  await emit("session.execution.succeeded", { sessionID: "ses_child" })
  await ask({ sessionID: "ses_free" })
  await settle()
  expect(notices).toEqual([])
  expect(copies()).toEqual([])
})

test("takes up open copies after a reload of the plugin", async () => {
  const { forms, notices, storage, ask, askPermission, copies, api, work, load } = await start()
  await ask()
  askPermission()
  await settle()
  await work.stop()
  expect(states(copies())).toEqual(["pending", "pending"])
  // Answered while no plugin was listening.
  await api.form.reply({ sessionID: "ses_boss", formID: copies()[0].id, answer: { q0: "pg" } })
  await load("/work")
  await settle()
  expect(forms.get(form.id).state.answer).toEqual({ q0: "pg" })
  expect(states(copies())).toEqual(["answered", "pending"])
  expect(kinds(notices)).toEqual([["question", true], ["permission", true], ["update", false]])
  expect(storage.size).toBe(1)
})

test("waits again after a reload before the time is up, and forgets what another run left", async () => {
  const { notices, storage, ask, copies, work, load } = await start({ delay: 100 })
  await ask()
  await Bun.sleep(5)
  await work.stop()
  storage.set("request/frm_old", { ...(storage.get(`request/${form.id}`) as object), id: "frm_old", state: "shown", run: 1 })
  await load("/work")
  await Bun.sleep(30)
  expect([...storage.keys()]).toEqual([`request/${form.id}`])
  expect(copies()).toEqual([])
  await Bun.sleep(150)
  expect(states(copies())).toEqual(["pending"])
  expect(kinds(notices)).toEqual([["question", true]])
})

test("delegates with a link to the caller and its model", async () => {
  const { sessions, prompts, call } = await start()
  await call("delegate", { directory: tmpdir(), title: "Task", prompt: "Do it" })
  expect(sessions.ses_new).toMatchObject({
    location: { directory: tmpdir().replace(/\/$/, "") },
    model: { providerID: "acme", id: "one" },
    metadata: { orchestrator: { sessionID: "ses_boss" } },
  })
  expect(prompts).toEqual([
    { sessionID: "ses_new", text: "Do it", metadata: { sessionOrigin: { sessionID: "ses_boss" } } },
  ])
  expect(call("delegate", { directory: "/missing", title: "Task", prompt: "Do it" })).rejects.toThrow("not a directory")
})

test("follows a session, shows what it waits for, and refuses loops", async () => {
  const { sessions, copies, ask, call } = await start({ delay: 60_000 })
  await ask({ sessionID: "ses_free" })
  await Bun.sleep(1)
  const { content } = await call("follow", { sessionID: "ses_free" })
  expect(sessions.ses_free.metadata).toEqual({ keep: true, orchestrator: { sessionID: "ses_boss" } })
  expect(content).toContain("Shall I deploy?")
  await settle()
  expect(states(copies())).toEqual(["pending"])
  await call("follow", { sessionID: "ses_free", stop: true })
  await settle()
  expect(sessions.ses_free.metadata).toEqual({ keep: true })
  expect(states(copies())).toEqual(["cancelled"])

  sessions.ses_boss.metadata = { orchestrator: { sessionID: "ses_free" } }
  expect(call("follow", { sessionID: "ses_free" })).rejects.toThrow("reports to")
  expect(call("answer", { sessionID: "ses_free", formID: form.id, answer: {} })).rejects.toThrow("does not report")
})
