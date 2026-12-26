import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import { setImmediate } from "node:timers/promises"
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { projectHistory } from "./support/history.ts"
import { gist } from "../src/spill.ts"
import { questionRow } from "./support/question.ts"
import { WORKING_PROMPT, RECALL_DESCRIPTION, CHECKPOINT_NOW_DESCRIPTION, METHOD_NOTICE, METHOD_PROMPT, RESUME_NOTICE, budgetGateNotice } from "../src/prompts.ts"
import { tokens } from "../src/tokens.ts"
import { durableTokens, latestProviderUsage, requestTokens, retainedTokens, usageScale } from "../src/estimate.ts"
import { THERMOSTAT_VERSION } from "../src/thermostat.ts"
import { memoryRpc } from "../src/memory-rpc.ts"
import { CHECKPOINT_INPUT } from "../src/checkpoint.ts"
import { episodeNote, LANGUAGE_FAILURE, measureWorking, NOTE_LEVER, RULE_LEVERS } from "../src/working.ts"
import { createController, install } from "../src/runtime.ts"
import { BUILD, carriedNote } from "../src/memory.ts"
import { createProjectStore, createStore, dropWriteJournal, rowCalls } from "../src/store.ts"
import { ALSO_SHOWN } from "../src/recall.ts"
import { classify } from "../src/census.ts"

// Node's dependency-free tests replace only Plugin.define, whose v2.3.2 implementation
// returns its argument. Live-service checks exercise the real installed SDK.
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@opencode/plugin") return {
      url: `data:text/javascript,${encodeURIComponent("export const Plugin = { define: (plugin) => plugin }")}`,
      shortCircuit: true,
    }
    return next(specifier, context)
  },
})
const { setup } = await import("../src/index.ts")
hook.deregister()

class MemoryStorage {
  values = new Map()
  writes = []
  reads = []
  fail = () => false
  async get(key) { this.reads.push(key); return this.values.get(key) }
  async remove(key) { this.values.delete(key) }
  async set(key, value) {
    this.writes.push({ key, value })
    if (this.fail(key, value)) throw new Error("injected storage failure")
    this.values.set(key, value)
  }
  async scan({ prefix, after, limit = 500 }) {
    const keys = [...this.values.keys()].filter((key) => key.startsWith(prefix) && (after === undefined || key > after)).sort()
    const page = keys.slice(0, limit)
    return { entries: page.map((key) => ({ key, value: this.values.get(key) })), ...(keys.length > limit ? { next: page.at(-1) } : {}) }
  }
}

const user = (id, text) => ({ id, type: "user", text })
const running = (id) => ({ id, type: "compaction", status: "running" })
const assistant = (id, text = "") => ({ id, type: "assistant", content: text ? [{ type: "text", text }] : [] })
const model = { providerID: "provider", id: "model" }
const event = (sessionID = "s") => ({ sessionID, model, system: [], tools: {}, messages: [] })
const completed = (id, result) => ({ id, type: "compaction", status: "completed", summary: result.summary, metadata: result.metadata })
const native = (id, summary = "Native fallback summary") => ({ id, type: "compaction", status: "completed", summary })
const location = { directory: "C:/nextdcp-test" }
const owned = (info = {}) => ({ projectID: "test", location, ...info })
const deferred = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

function harness(options = {}, storage = new MemoryStorage()) {
  // The work method arms only when a test opts in; every other flow is a conversation without it.
  options = { method: false, ...options }
  const state = {
    rows: [], prompts: [], stateless: [], compact: 0, info: { model, time: { busy: 1 } }, failAdmission: false,
    failGenerate: false, failStateless: false, hooks: new Map(), entries: [], failEntry: false,
    handoff: { archive: "Title: Continue work\nWork: preserve the exact request.", working: { objective: "Continue current work", constraints: [],
      state: [], next: ["Continue the task"], references: [] }, retiredConstraints: [] },
    models: [{ ...model, enabled: true, capabilities: { input: ["text"], output: ["text"] }, variants: [], limit: { context: 100_000, output: 8_192 } }],
    configured: undefined, warnings: [], permissions: [], tools: new Map(), rpcs: new Map(), synthetic: [],
    agents: [{ id: "build", permissions: [{ action: "*", resource: "*", effect: "allow" }] }],
  }
  const ctx = {
    options, storage, location: { ...location, project: { id: "test" } },
    model: { list: async () => ({ data: state.models }) },
    agent: {
      get: async () => ({ data: { model: state.configured } }),
      transform: async (callback) => {
        callback({ list: () => state.agents, update: (id, update) => update(state.agents.find((agent) => agent.id === id)) })
        return { dispose: async () => {} }
      },
    },
    permission: { assert: async (input) => { state.permissions.push(input) } },
    rpc: { register: async (definition, handlers) => {
      state.rpcs.set(definition.id, handlers)
      if (definition.id === "nextdcp.model") state.rpc = handlers
      return { dispose: async () => {}, events: { emit: async (name, data) => state.warnings.push({ name, data }) } }
    } },
    session: {
      context: async () => state.rows,
      get: async () => owned(state.info),
      compact: async () => { state.compact++; if (state.failAdmission) throw new Error("admission failed"); return {} },
      generate: async ({ prompt }) => {
        state.prompts.push(prompt)
        if (state.failGenerate) throw new Error("model failed")
        return { text: JSON.stringify(state.queue?.length ? state.queue.shift() : state.handoff) }
      },
      hook: async (name, callback) => { state.hooks.set(name, callback); return { dispose: async () => {} } },
      synthetic: async (input) => { state.synthetic.push(input) },
      // The host's instruction entries, per session; nextdcp's only writer is the work method.
      instructions: { entry: {
        list: async ({ sessionID }) => { if (state.failEntry) throw new Error("entry unavailable"); return state.entries.filter((entry) => entry.sessionID === sessionID) },
        put: async (input) => { if (state.failEntry) throw new Error("entry write failed"); state.entries.push(input) },
        remove: async ({ sessionID, key }) => { state.entries = state.entries.filter((entry) => entry.sessionID !== sessionID || entry.key !== key) },
      } },
    },
    experimental: { generate: { text: async (input) => {
      state.stateless.push(input)
      if (state.failStateless) throw new Error("stateless generation failed")
      return { text: JSON.stringify(state.queue?.length ? state.queue.shift() : state.handoff) }
    } } },
    tool: { transform: async (callback) => {
      callback({ add: (definition) => { state.tools.set(definition.name, definition); if (definition.name === "recall") state.tool = definition } })
      return { dispose: async () => {} }
    } },
    event: { subscribe: () => (async function* () {})() },
  }
  return { ctx, state, storage, store: createStore(storage, "s"), controller: createController(ctx) }
}

function wideHarness(options = {}) {
  const h = harness(options)
  h.state.models[0].limit = { context: 1_050_000, input: 922_000, output: 128_000 }
  return h
}
const timed = (row, created) => ({ ...row, time: { created } })
const readStep = (id, chars, created, text = "") => timed({ id, type: "assistant", content: [
  ...(text ? [{ type: "text", text }] : []),
  { type: "tool", id: `${id}-call`, name: "read", state: { status: "completed", input: { path: id }, content: [{ type: "text", text: "r".repeat(chars) }] } },
] }, created)
// A silent successful action, nothing said and nothing large unseen: any such
// step of the model's own work is a pause.
const actionStep = (id, created) => timed({ id, type: "assistant", content: [
  { type: "tool", id: `${id}-call`, name: "bash", state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }] } },
] }, created)

// Successful turns only record growth. A subsequent prompt consumes that boundary.
async function idle(h) {
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await h.controller.onIdle("s")
  await setImmediate()
}

const prompt = () => ({ sessionID: "s", messageID: "next", metadata: {}, prompt: { text: "continue", files: [] }, delivery: "steer" })
async function resume(h) {
  await idle(h)
  await h.controller.onPrompt(prompt())
  await setImmediate()
}

async function compactRows(h, rows) {
  h.state.rows = rows
  const item = event()
  await h.controller.onCompaction(item)
  assert.ok(item.result, "custom compaction must produce a checkpoint")
  return item.result
}
/** The working state of a stored summary, without the cut's findings. */
const stateOf = (summary) => summary.split("\n\nLast cut:")[0]

const toolContext = { sessionID: "s", agent: "build", messageID: "assistant", id: "checkpoint-1" }
const edit = (working = {}) => ({ archive: "Title: Main-authored checkpoint\nCurrent work and exact next action.", working })
/** An edit past the default 2k ceiling — 600 × 16 characters of state — with a note and fields of its own. */
const oversized = (working = {}) => ({ archive: "Title: First edit\nThe first edit concluded this and ruled out the other path.",
  working: { objective: "Ship Issue 2", ...working, state: [`Fact ${"verified detail ".repeat(600)}`] } })
/** The retry that shrinks it: the state alone, every other field left to carry. */
const shrunk = (working = {}) => ({ working: { state: ["Fact: the detail lives in notes.md."], ...working } })
/** A standing rule as a record stores it: the user's own words, pinned to their message. */
const stored = (rule, messageID = "u1") => ({ rule, quote: rule, messageID })
const publication = (input, context = toolContext, beside = []) => ({ id: context.messageID, type: "assistant", content: [
  ...beside,
  { type: "tool", id: context.id, name: "checkpoint_now", state: { status: "running", input } },
] })
async function publishCheckpoint(h, input, observe = true, context = toolContext, beside = []) {
  if (observe) await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  const row = publication(input, context, beside)
  h.state.rows.push(row)
  const output = await h.controller.checkpointNow(input, context)
  row.content.find((part) => part.id === context.id).state = { status: "completed", input, content: [{ type: "text", text: output }] }
  return { row, output }
}
/** A built-in file edit beside the checkpoint call, as the step holds it while it runs. */
const fileEdit = (id = "edit-1", input = { path: "src/a.ts", oldString: "before", newString: "after" }) =>
  ({ type: "tool", id, name: "edit", state: { status: "running", input } })
/** The edit settles: applied, or failed with its error. */
const settle = (part, status = "completed") => {
  part.state = { status, input: part.state.input, ...(status === "completed" ? { content: [{ type: "text", text: `Applied by ${part.id}` }] } : { error: "No such file" }) }
  return part
}
// Build N of the budget gate: a fresh crossing arms instead of compacting, with its notice.
// Tests that run through setup() pass the registered hook as run to reach its own controller.
const armGate = async (h, run = (request) => h.controller.onContext(request)) => {
  const request = { ...event(), messages: projectHistory(h.state.rows).messages }
  const before = h.state.compact
  await run(request)
  await setImmediate()
  assert.equal(h.state.compact, before, "the crossing arms the gate instead of compacting")
  assert.equal(request.system.length, 0, "the notice rides the conversation tail, not the system block")
  const notice = request.messages.at(-1)
  assert.equal(notice?.role, "user", "the notice is a trailing user-role message")
  assert.match(notice?.content?.[0]?.text ?? "", /(?:Compaction budget gate|Overdue checkpoint safeguard) — automated notice/, "attributed as an automated notice")
  assert.match(notice?.content?.[0]?.text ?? "", /A compaction lands right after this step; the task continues afterwards\./, "the notice fixes when the cut lands and that work goes on")
  assert.doesNotMatch(notice?.content?.[0]?.text ?? "", /finish your reply|steered by it|Decide in THIS reply/, "the notice never invites ending the turn")
}

test("compaction archives every original before generation and recall retrieves episode and call", async () => {
  const h = harness()
  h.state.rows = [user("u1", "exact user wording with archiveneedle"), { id: "a1", type: "assistant", content: [
    { type: "tool", id: "tool-1", name: "read", state: { status: "completed", input: { path: "file.ts" }, content: [{ type: "text", text: "complete output" }] } },
  ] }, running("c1")]
  const generate = h.ctx.session.generate
  h.ctx.session.generate = async (input) => {
    assert.equal((await h.store.getPending("c1")).archived, true)
    const [question, answer] = h.state.rows.slice(0, -1)
    assert.deepEqual(JSON.parse(await h.store.getRow(question.id)), question)
    assert.deepEqual(JSON.parse(await h.store.getRow(answer.id)), { ...answer, content: [{ ...answer.content[0], state: { status: "completed", input: { path: "file.ts" } } }] }, "a completed call's output is archived once, under its call")
    assert.equal((await h.store.getCall("tool-1")).result.value, "complete output")
    return generate(input)
  }
  const compact = event()
  await h.controller.onCompaction(compact)
  assert.equal(h.state.prompts.length, 1)
  assert.ok(h.state.prompts[0].startsWith(WORKING_PROMPT))
  assert.match(compact.result.summary, /^## Current working state/)
  assert.match(compact.result.summary, /Conclusions of the last cut \(E1\):\nWork: preserve the exact request\.\n\nOlder episodes and exact evidence: recall id=catalog; search: recall\(query\)\.$/, "the handoff carries the author's conclusions, then one pointer to everything older")
  assert.deepEqual(compact.result.metadata, { keepID: null, nextdcp: { version: 2, build: BUILD, author: "compactor" } }, "no verbatim host tail duplicates the working state")
  assert.equal(compact.result.native, undefined)
  assert.deepEqual((await h.store.getCheckpoint("c1")).episode.rowIDs, ["u1", "a1"])
  assert.equal((await h.store.getCheckpoint("c1")).build, BUILD, "the record names the build that wrote it, as its row does")

  h.state.rows = [completed("c1", compact.result), user("live", "currentcontextneedle")]
  assert.match(await h.controller.recall("s", { id: "E1" }), /exact user wording with archiveneedle/)
  assert.match(await h.controller.recall("s", { id: "tool-1" }), /file\.ts[\s\S]*complete output/)
  assert.match(await h.controller.recall("s", { query: "archiveneedle" }), /recall id=E1 page 1/)
  assert.match(await h.controller.recall("s", { query: "currentcontextneedle" }), /No matching/)
  assert.match(await h.controller.recall("s", { id: "E1", query: "currentcontextneedle" }), /No matching/, "a label under id beside a query is that episode's search")
  assert.match(await h.controller.recall("s", { id: "tool-1", query: "x" }), /either id or query, not both/)
  assert.match(await h.controller.recall("s", { id: "E1", page: 0 }), /positive safe integer; a range goes in the address, as id "E57 layer tools page 2-6"\./)
})

// The drift test: what the runtime answers is classed by the census's reader as `ocq census`
// counts it, so a wording change in recall.ts that would miscount shows here first.
test("recall's answers read back as the census classes them", async () => {
  const h = harness()
  h.state.rows = [user("u1", "exact user wording with archiveneedle"), running("c1")]
  const compact = event()
  await h.controller.onCompaction(compact)
  h.state.rows = [completed("c1", compact.result), user("live", "currentcontextneedle")]
  const shape = async (input) => { const { class: class_, search } = classify("completed", await h.controller.recall("s", input)); return [class_, search] }
  assert.deepEqual(await shape({ id: "E1" }), ["fetch", false], "a read")
  assert.deepEqual(await shape({ id: "catalog" }), ["fetch", false], "the catalog is a read")
  assert.deepEqual(await shape({ query: "archiveneedle" }), ["search", true], "a search")
  assert.deepEqual(await shape({ query: "currentcontextneedle" }), ["miss", false], "a miss")
  assert.deepEqual(await shape({ id: "tool-1", query: "x" }), ["refused", false], "an answer about the input")
  assert.deepEqual(await shape({ id: "nope" }), ["miss", false], "an unknown id is a miss, not a failure")
  assert.deepEqual(await shape({ id: "E1 page 1-1" }), ["fetch", false], "a page range is a read")
  assert.deepEqual(await shape({ id: "E1 page 3-2" }), ["refused", false], "a reversed range is an answer about the input")
  assert.deepEqual(await shape({ id: "E1 page 9" }), ["refused", false], "a page past the last reads nothing, so it is no read")
})

test("an episode too long for one call answers with its archive note and a page map; a call keeps its head", async () => {
  const h = harness()
  h.state.rows = [
    user("u1", "exact user wording"),
    { id: "a-big", type: "assistant", content: [{ type: "tool", id: "call-big", name: "read", state: { status: "completed", input: { path: "big.ts" }, content: [{ type: "text", text: "bigtool ".repeat(4_000) }] } }] },
    running("c1"),
  ]
  const compact = event()
  await h.controller.onCompaction(compact)
  h.state.rows = [completed("c1", compact.result), user("live", "currentcontextneedle")]
  assert.match(await h.controller.recall("s", { id: "E1" }), /^recall id=E1 \(whole output\)\n/, "at the default depth a call is a tag: the episode fits")
  const overview = await h.controller.recall("s", { id: "E1", layer: "full" })
  const lines = overview.split("\n")
  assert.deepEqual([lines[0], ...lines.slice(1, 4), ...lines.slice(5)], [
    "recall id=E1 layer full (whole output too large: 32103 characters in 6 pages; overview: the archive note, then a page map)",
    "Archive note for E1 — the catalog entry, an archive note, not original evidence:",
    "E1 — Continue work",
    "Work: preserve the exact request.",
    '1 [User]: exact user wording | 1–6 [Tool read {"path":"big.ts"}]:',
    "  2–6 … (one long line continues)",
    'Fetch pages: recall id=E1 layer full page <n> (6 is the last), or page <n>-<m> for up to 5 pages in one call; or narrow: recall episode=E1 layer full query="<keywords or an exact identifier>".',
  ], "the head line is no map entry: the note above names the title")
  assert.match(lines[4], /^Pages \(one line per page: /)
  assert.equal(lines.length, 8)
  assert.equal(classify("completed", overview).class, "overview")
  assert.match(await h.controller.recall("s", { id: "E1", layer: "full", page: 6 }), /^recall id=E1 layer full page 6 \([^\n]*\)\n[\s\S]*bigtool /, "an explicit page fetches the original")
  // 0.53.0: a range goes in the address; the page field stays one integer.
  assert.match(await h.controller.recall("s", { id: "E1 layer full page 2-6" }), /^recall id=E1 layer full page 2-6 \(pages 2-6 of 6\)\n[\s\S]*bigtool /, "a range of pages fetches in one call")
  assert.equal(classify("completed", await h.controller.recall("s", { id: "call-big page 2-4" })).class, "fetch", "an opaque target takes a range too")
  assert.equal(classify("completed", await h.controller.recall("s", { id: "call-big page 5-2" })).class, "refused", "a reversed range is an answer about the input, not a failure")
  assert.match(await h.controller.recall("s", { id: "E1", query: "exact" }), /^Historical evidence in E1/, "a query inside a long episode still searches")
  assert.match(await h.controller.recall("s", { id: "call-big" }), /^recall id=call-big \(whole output too large: first 30000 of \d+ characters/, "a call's original keeps its head: it has no note to answer with")
})

test("episode-scoped queries include only that episode's dialogue, notes, call and row originals", async () => {
  const h = harness()
  const rows = (suffix) => [
    { ...user(`u-${suffix}`, `episcope dialogue ${suffix} ${suffix.toUpperCase()}_SCOPE_ONLY`), skills: [{ name: "scope", text: `episcope injected ${suffix}` }] },
    { id: `a-${suffix}`, type: "assistant", content: [{ type: "tool", id: `call-${suffix}`, name: "read", state: {
      status: "completed", input: { path: `${suffix}.ts` }, content: [{ type: "text", text: `episcope tool original ${suffix}` }],
    } }] },
    { id: `shell-${suffix}`, type: "shell", command: "test", output: { output: `episcope shell original ${suffix}` } },
  ]
  h.state.handoff.archive = "Title: First scoped task\nepiscope first archive note"
  const first = await compactRows(h, [...rows("first"), running("c1")])
  h.state.handoff.archive = "Title: Second scoped task\nepiscope second archive note"
  const second = await compactRows(h, [completed("c1", first), ...rows("second"), running("c2")])
  h.state.rows = [completed("c2", second)]
  await h.store.saveCall({ id: "outside-only", name: "read", input: {}, result: { type: "text", value: "episcope orphan original" } })
  await createProjectStore(h.storage, "test").graduate(await h.store.episodeNotes(), "other-session")
  h.storage.reads.length = 0

  const conversation = await h.controller.recall("s", { query: "episcope", episode: "E1" })
  assert.match(conversation, /Historical evidence in E1, page 1 of 1 \(2 hits\)/)
  assert.match(conversation, /- recall id=E1 page 1:/)
  assert.match(conversation, /- recall id=catalog E1 page 1 \(archive note, not original evidence\)/, "the author's conclusions rank at the default depth too")
  const tools = await h.controller.recall("s", { query: "episcope", episode: "E1", layer: "tools" })
  for (const id of ["call-first", "u-first", "shell-first"]) assert.ok(tools.includes(`recall id=${id} page 1`))
  assert.match(tools, /recall id=catalog E1 page 1 \(archive note/, "notes rank at every depth")
  assert.doesNotMatch(tools, /call-second|shell-second|outside-only|recall P\d/)
  const full = (await Promise.all([1, 2].map((page) => h.controller.recall("s", { query: "episcope", episode: "E1", layer: "full", page })))).join("\n")
  assert.match(full, /recall id=catalog E1 page 1 \(archive note/)
  assert.doesNotMatch(full, /call-second|shell-second|outside-only|(recall id=)?P\d page|(recall id=)?E2 page/)
  assert.ok(!h.storage.reads.some((key) => key.startsWith("projects/test/episodes")), "an episode-scoped query never loads project-wide graduated notes")
  assert.match(await h.controller.recall("s", { query: "SECOND_SCOPE_ONLY", episode: "E2" }), /recall id=E2 page 1/)
  assert.match(await h.controller.recall("s", { query: "SECOND_SCOPE_ONLY", episode: "E1" }), /No matching snippets/, "a scoped miss never widens silently")
  assert.match(await h.controller.recall("s", { query: "SECOND_SCOPE_ONLY" }), /recall id=E2 page 1/, "scoping never mutates the shared corpus")

  // What callers mean is taken as meant: a label under id beside a query is that episode's search (B1),
  // beside a read `episode` narrows nothing (B2), and under `episode` alone an episode is read (B4).
  assert.match(await h.controller.recall("s", { id: "E1", episode: "E1" }), /^recall id=E1 \(whole output\)/, "an id fetch with its own label under episode fetches")
  assert.equal(await h.controller.recall("s", { episode: "E1" }), await h.controller.recall("s", { id: "E1" }), "a label under episode alone reads the episode")
  assert.equal(await h.controller.recall("s", { episode: "E1", layer: "tools", page: 2 }), await h.controller.recall("s", { id: "E1", layer: "tools", page: 2 }), "layer and page apply to that read")
  assert.match(await h.controller.recall("s", { episode: "E999" }), /No episode "E999" in the active archive/, "an unknown label under episode alone is the normal not-found text")
  assert.match(await h.controller.recall("s", { id: "E1", query: "SECOND_SCOPE_ONLY" }), /No matching snippets/, "a label under id beside a query searches that episode only")
  assert.match(await h.controller.recall("s", { id: "E2", query: "SECOND_SCOPE_ONLY" }), /recall id=E2 page 1/, "the search is scoped to the label under id")
  assert.match(await h.controller.recall("s", { id: "E2", query: "SECOND_SCOPE_ONLY", episode: "E2" }), /recall id=E2 page 1/, "the same label under id and episode is one scope")
  assert.match(await h.controller.recall("s", { id: "call-first", episode: "E1" }), /^recall id=call-first /, "episode beside another kind of read narrows nothing")
  assert.match(await h.controller.recall("s", { id: "call-first", query: "first" }), /^Provide either id or query, not both — to search inside an episode, pass its label as episode with the query; a search returns hits with their own addresses, so a page range in the id would narrow nothing\.$/)
  assert.match(await h.controller.recall("s", { id: "E1 layer tools page 2-6", query: "first" }), /page range in the id would narrow nothing/, "a range written beside a query is refused with why it cannot scope a search")
  assert.match(await h.controller.recall("s", { id: "E1", episode: "E2", query: "SECOND_SCOPE_ONLY" }), /^id names E1 and episode E2: search one episode at a time\.$/)
  assert.equal(await h.controller.recall("s", {}), "Provide either id or query.")
  // The schema is open: closed, the host would delete a misspelled key without a word.
  assert.match(await h.controller.recall("s", { id: "E1", episod: "E1" }), /^Unknown episod; recall takes id, query, episode, layer, page\.$/)
  for (const episode of ["", "E", "E0", "E-1", "E1 layer tools", 1]) assert.match(await h.controller.recall("s", { query: "episcope", episode }), /exact episode label/)
  assert.match(await h.controller.recall("s", { query: "episcope", episode: "E999" }), /No episode "E999" in the active archive/)
  h.state.rows = [completed("c1", first)]
  assert.match(await h.controller.recall("s", { query: "episcope", episode: "E2", layer: "full" }), /No episode "E2" in the active archive/, "a reverted episode cannot masquerade as an active scope")
})

test("model thinking is fetched by episode at its own layer, labeled by the calls it precedes, and ranked by each step's settled tail alone", async () => {
  const h = harness()
  h.state.handoff.archive = "Title: Thinking task\nthinkingtask archive conclusions"
  // A long step: its settled tail is the last ~1,000 tokens; the exploration before it is echo.
  const thought = "thinkingtask private reasoning " + "explore the layout ".repeat(700) + "settled on tailword"
  const step = (suffix, first) => ({ id: `a${suffix}`, type: "assistant", content: [
    { type: "reasoning", text: thought, providerMetadata: { signature: "hidden-signature" } },
    { type: "text", text: "visible answer" },
    { type: "tool", id: `call-${first}`, name: "read", state: { status: "completed", input: { path: "a.ts" }, content: [{ type: "text", text: "thinkingtask tool output" }] } },
    { type: "reasoning", text: "after the read" },
    { type: "tool", id: `call-${first + 1}`, name: "edit", state: { status: "completed", input: { path: "b.ts" } } },
  ] })
  const cut = await compactRows(h, [
    user("u1", "thinkingtask user words"),
    step(1, 1),
    { id: "sh1", type: "shell", command: "node test", output: { output: "thinkingtask shell output" } },
    running("c1"),
  ])
  // A second episode reasons identically: its tail is the same evidence, so it merges as a location.
  const second = await compactRows(h, [completed("c1", cut), user("u2", "second task user words"), step(2, 3), running("c2")])
  h.state.rows = [completed("c2", second)]
  const thinking = await h.controller.recall("s", { id: "E1", layer: "thinking" })
  const header = "recall id=E1 layer thinking (whole output)\nEpisode E1 — Thinking task — model thinking (past reasoning, unverified; not evidence of results)\n\n"
  assert.ok(thinking.startsWith(`${header}[Thinking before read, edit]:\nthinkingtask private reasoning `), "reasoning alone: dialogue, tool output and provider metadata stay in their own layers")
  assert.ok(thinking.endsWith("settled on tailword\nafter the read"), "a step's blocks join under one label naming the calls it precedes")
  assert.doesNotMatch(thinking, /hidden-signature/)
  assert.equal(await h.controller.recall("s", { id: "E1 layer thinking" }), thinking, "the address parses to the same fetch")
  for (const layer of ["conversation", "tools", "full"]) {
    assert.doesNotMatch(await h.controller.recall("s", { id: "E1", layer }), /private reasoning|tailword|after the read/, `${layer}: only the thinking layer renders reasoning`)
  }
  assert.match(await h.controller.recall("s", { id: "E1" }), /visible answer/, "the default layer still carries the dialogue")
  // The tail ranks at every depth, labeled; the exploration before it never ranks anywhere.
  const hit = "- recall id=E1 layer thinking page 3 (also E2 layer thinking page 3) (model thinking, unverified; not evidence of results): "
  const snippet = "…the layout explore the layout explore the layout explore the layout explore the layout explore the layout explore the layout explore the layout settled on tailword after the read"
  assert.equal(await h.controller.recall("s", { query: "tailword", layer: "thinking" }), `Historical evidence, page 1 of 1 (1 hit)\n${hit}${snippet}`)
  for (const layer of [undefined, "full"]) {
    assert.match(await h.controller.recall("s", { query: "tailword", ...(layer ? { layer } : {}) }), new RegExp(`^Historical evidence, page 1 of 1 \\(1 hit\\)\\n${hit.replace(/[()]/g, "\\$&")}`), `${layer ?? "default"}: tails rank below equal evidence, never merged with it`)
  }
  for (const layer of ["conversation", "tools", "full", "thinking"]) {
    assert.match(await h.controller.recall("s", { query: "private reasoning", layer }), /No matching snippets/, `${layer}: a long step's exploration is echo, never ranked`)
  }
  const [, target] = /- recall id=(E1 layer thinking page \d+)/.exec(await h.controller.recall("s", { query: "tailword", layer: "thinking" }))
  const page = await h.controller.recall("s", { id: target })
  assert.match(page, /^recall id=E1 layer thinking page 3 \(page 3 of 3\)\n/)
  assert.match(page, /settled on tailword/, "a hit's page is the page its address fetches")
  assert.match(await h.controller.recall("s", { id: "E2 layer thinking page 3" }), /settled on tailword/, "an also-location carries the layer, so it fetches reasoning, not dialogue")
  assert.equal(await h.controller.recall("s", { query: "tailword", episode: "E1", layer: "thinking" }), `Historical evidence in E1, page 1 of 1 (1 hit)\n- recall id=E1 layer thinking page 3 (model thinking, unverified; not evidence of results): ${snippet}`, "an episode scope ranks that episode's tails alone")
  assert.match(await h.controller.recall("s", { query: "thinkingtask" }), /Historical evidence, page 1 of 1 \(\d+ hits\)/)
  assert.doesNotMatch(await h.controller.recall("s", { query: "thinkingtask", layer: "full" }), /private reasoning/)
  assert.equal(await h.controller.recall("s", { query: "thinkingtask", layer: "reasoning" }), "layer must be one of: conversation, tools, thinking, full.")
})

test("catalog listings are compact and paged on demand; an entry note fetches whole like any original", async () => {
  const h = harness()
  h.state.handoff.archive = "Title: Alpha title\nalpha archive note"
  h.state.rows = [user("u1", "first work"), running("c1")]
  const first = event()
  await h.controller.onCompaction(first)
  h.state.handoff.archive = "Title: Beta title\nbeta archive note"
  h.state.rows = [completed("c1", first.result), user("u2", "second work"), running("c2")]
  const second = event()
  await h.controller.onCompaction(second)
  h.state.rows = [completed("c1", first.result), user("u2", "second work"), completed("c2", second.result)]

  const compact = await h.controller.recall("s", { id: "catalog" })
  assert.match(compact, /^recall id=catalog page 1 \(page 1 of 1\)/, "listings return one page per call, never a whole dump")
  assert.match(compact, /\nObjective E1–E2 \(2 episodes[^)]*\): Continue current work\n  under no lane: 2 episodes\n  episodes: recall id=catalog objective E2$/m, "compact is the hierarchy: one era over both episodes — the goal as first stated, its episodes counted, the drill line")
  assert.doesNotMatch(compact, /archive note/, "compact lines carry no note bodies")
  const all = await h.controller.recall("s", { id: "catalog all" })
  assert.match(all, /^recall id=catalog all page 1 \(page 1 of 1\)/, "the all view pages like any listing")
  assert.match(all, /alpha archive note/, "the all view carries every note")
  assert.match(all, /beta archive note/)
  assert.ok(all.indexOf("\nE2 — Beta title") < all.indexOf("\nE1 — Alpha title"), "newest first")
  const era = await h.controller.recall("s", { id: "catalog objective E2" })
  assert.match(era, /^recall id=catalog objective E2 \(whole output\)/, "any episode of an era names it")
  assert.match(era, /\n {4}E2 — Beta title[^\n]*\n {4}E1 — Alpha title/, "an objective's episodes newest first, each with its title")
  const entry = await h.controller.recall("s", { id: "catalog E1" })
  assert.match(entry, /^recall id=catalog E1 \(whole output\)/)
  assert.match(entry, /alpha archive note/)
  assert.doesNotMatch(entry, /beta archive note/, "an entry label is exact")
  assert.match(await h.controller.recall("s", { id: "catalog E9" }), /No catalog entry "E9"/)
  assert.match(await h.controller.recall("s", { id: "catalog objective E9" }), /No episode "E9" in the archive/)

  const empty = harness()
  assert.match(await empty.controller.recall("s", { id: "catalog" }), /Nothing is archived yet/)
})

test("a long session reads as objectives over lanes over episodes; a drill line names an era by any of its episodes", async () => {
  const h = harness()
  const lane = (name, status = "active") => ({ lane: name, status })
  const cut = (title, note, lanes) => ({ archive: `Title: ${title}\n${note}`, working: { objective: "Ship the catalog hierarchy", constraints: [], state: [], next: [], references: [], lanes }, retiredConstraints: [] })
  h.state.queue = [
    cut("Notes", "release notes drafted", [lane("Write the release notes")]),
    cut("Notes done", "notes shipped", [lane("Write the release notes", "done"), lane("Report to the user", "pending")]),
    cut("Report", "still reporting", [lane("Report to the user")]),
  ]
  const done = []
  const cutUnder = async (at, rows) => {
    h.state.rows = [...done, ...rows, running(`c${at}`)]
    const item = event()
    await h.controller.onCompaction(item)
    assert.ok(item.result, `cut ${at} produces a checkpoint`)
    done.push(completed(`c${at}`, item.result))
  }
  for (let at = 1; at <= 3; at++) await cutUnder(at, [user(`u${at}`, `work ${at}`)])
  // A generated handoff never rewrites a standing objective; a staged edit opens the next era.
  h.state.rows = [...done, user("u4", "now the installer")]
  await publishCheckpoint(h, { archive: "Title: Installer\nA new goal: package the installer.", working: { objective: "Ship the Debian installer to the board", constraints: [], state: [], next: [], references: [], lanes: [lane("Package the installer", "pending")] } })
  await cutUnder(4, h.state.rows.slice(done.length))
  h.state.rows = [...done, user("u5", "still working"), running("c5")]

  const compact = await h.controller.recall("s", { id: "catalog" })
  assert.match(compact, /\nObjective E4 \(1 episode[^)]*\): Ship the Debian installer to the board\n  pending  Package the installer  \(no episode yet\)\n  under no lane: 1 episode\n  episodes: recall id=catalog objective E4\n\nObjective E1–E3 \(3 episodes[^)]*\): Ship the catalog hierarchy\n  open when the objective ended \(active\)  Report to the user  \(E3 \| 1 episode\)\n  done  Write the release notes  \(E1–E2 \| 2 episodes\)\n  episodes: recall id=catalog objective E3$/m,
    "newest era first over a blank line: the goal as first stated, one line per lane with its latest status and the episodes it took")
  for (const id of ["E1", "E2", "E3"]) {
    const era = await h.controller.recall("s", { id: `catalog objective ${id}` })
    assert.match(era, new RegExp(`^recall id=catalog objective ${id} \\(whole output\\)`))
    assert.match(era, /\n {4}E3 — Report[^\n]*\n  done  Write the release notes[^\n]*\n {4}E2 — Notes done[^\n]*\n {4}E1 — Notes/, `${id} names the whole era, its episodes under the lane that took them`)
  }
  assert.match(await h.controller.recall("s", { id: "catalog objective E9" }), /No episode "E9" in the archive/)
})


test("the checkpoint summary carries the last cut's conclusions; the Title line only names the episode", async () => {
  const h = harness()
  h.state.handoff.archive = "Title: Recall fixes\nWork: preserve the exact request."
  const result = await compactRows(h, [user("u1", "original words"), running("c1")])
  assert.match(result.summary, /Conclusions of the last cut \(E1\):\nWork: preserve the exact request\./)
  assert.doesNotMatch(result.summary, /Recall fixes/, "a title labels the catalog entry; it is not a conclusion")
  h.state.rows = [completed("c1", result)]
  assert.match(await h.controller.recall("s", { id: "catalog objective E1" }), /\n {4}E1 — Recall fixes/, "the title labels the episode where the catalog lists episodes")
})

test("repeated evidence across episodes collapses in search with fetchable locations", async () => {
  const h = harness()
  const shared = "consent then several filler words pass before the window closes"
  const first = await compactRows(h, [user("u1", `first three words ${shared} one tail here`), running("c1")])
  const second = await compactRows(h, [completed("c1", first), user("u2", `other three words ${shared} two tails there`), running("c2")])
  h.state.rows = [completed("c2", second), user("live", "x")]
  const found = await h.controller.recall("s", { query: "consent window" })
  assert.match(found, /\(also (E1|E2) page 1\)/)
  assert.equal(found.split("\n").filter((line) => line.startsWith("- recall ")).length, 1)
})

test("a hit lists its first copies and counts the rest, so a flood of one line cannot stretch a results page", async () => {
  const h = harness()
  const shared = "consent then several filler words pass before the window closes"
  let result
  for (let at = 0; at < 12; at++) {
    result = await compactRows(h, [...(at ? [completed(`c${at}`, result)] : []), user(`u${at + 1}`, `copy ${at}: ${shared}; the tail differs per copy`), running(`c${at + 1}`)])
  }
  h.state.rows = [completed("c12", result), user("live", "x")]
  const found = await h.controller.recall("s", { query: "consent window" })
  assert.equal(found.split("\n").filter((line) => line.startsWith("- recall ")).length, 1, "twelve copies are one hit")
  const [, listed] = /\(also ([^)]*)\)/.exec(found)
  const [locations, rest] = listed.split("; ")
  const copies = locations.split(", ")
  assert.equal(copies.length, ALSO_SHOWN)
  assert.ok(copies.every((location) => /^E\d+ page 1$/.test(location)), locations)
  assert.equal(rest, `and ${11 - ALSO_SHOWN} more`)
})

test("archived recall output never outranks the evidence it quotes", async () => {
  const h = harness()
  const echoed = "freshechoedneedle appears inside an archived recall result"
  const first = await compactRows(h, [user("u1", "session context"), { id: "a1", type: "assistant", content: [
    { type: "tool", id: "call-echo", name: "recall", state: { status: "completed", input: { query: "x" },
      content: [{ type: "text", text: `Historical evidence, page 1\n- recall {"id":"E1","page":1}: ${echoed}` }] } },
  ] }, running("c1")])
  h.state.rows = [completed("c1", first), user("live", "x")]
  assert.match(await h.controller.recall("s", { query: "freshechoedneedle" }), /No matching snippets\. Try broader keywords/)
  assert.match(await h.controller.recall("s", { query: "freshechoedneedle", layer: "full" }), /No matching snippets\. Try broader keywords/, "an echo never ranks, at any depth")
  assert.match(await h.controller.recall("s", { id: "E1", layer: "tools" }), /freshechoedneedle/, "the echo stays fetchable in the transcript")
  assert.match(await h.controller.recall("s", { id: "nope" }), /Try a query search by content instead/)
  const found = await h.controller.recall("s", { query: "session context" })
  assert.match(found, /page 1 of 1 \(1 hit\)/)
})

test("the latest note rides with the summary and is no search hit; an older note's hit shows the note itself, not a fetch call", async () => {
  const h = harness()
  h.state.handoff.archive = "Title: Completed work\nnotekeyword recorded in the cold archive note."
  const first = await compactRows(h, [user("u1", "some context"), running("c1")])
  assert.match(first.summary, /Conclusions of the last cut \(E1\):\nnotekeyword recorded in the cold archive note\./)
  h.state.rows = [completed("c1", first), user("live", "x")]
  assert.equal(await h.controller.recall("s", { query: "notekeyword", layer: "full" }), "No matching snippets. Try broader keywords or exact identifiers.",
    "a note already in view is not searched: its hit would only point back at the summary")
  assert.match(await h.controller.recall("s", { id: "catalog E1 page 1" }), /notekeyword recorded in the cold archive note/, "the catalog still fetches the note")

  h.state.handoff.archive = "Title: Later work\nplain conclusions."
  const second = await compactRows(h, [completed("c1", first), user("u2", "more context"), running("c2")])
  assert.match(second.summary, /Conclusions of the last cut \(E2\):\nplain conclusions\./)
  h.state.rows = [completed("c1", first), user("u2", "more context"), completed("c2", second)]
  assert.equal(await h.controller.recall("s", { query: "plain conclusions", layer: "full" }), "No matching snippets. Try broader keywords or exact identifiers.")
  const found = await h.controller.recall("s", { query: "notekeyword", layer: "full" })
  assert.match(found, /- recall id=catalog E1 page 1 \(archive note, not original evidence\):/)
  assert.doesNotMatch(found, /- recall \{/, "no call that would fetch different content")
  assert.match(found, /page 1 of 1 \(1 hit\)/)
  assert.match(await h.controller.recall("s", { id: "catalog E1 page 1" }), /notekeyword recorded in the cold archive note/, "the rendered target fetches the note, not a different transcript")
})

test("injected content homes in row originals and stays out of conversation search", async () => {
  const h = harness()
  const skillBody = Array.from({ length: 80 }, (_, index) => `companion directive ${index} for the bench phone camera`).join("\n")
  const first = await compactRows(h, [
    { id: "u1", type: "user", text: "activate the skill", skills: [{ name: "companion", text: skillBody }] },
    running("c1"),
  ])
  h.state.rows = [completed("c1", first), user("live", "x")]
  assert.match(await h.controller.recall("s", { query: "directive bench camera", layer: "conversation" }), /No matching snippets/, "the dialogue home carries only the tag")
  const hit = await h.controller.recall("s", { query: "directive bench camera", layer: "tools" })
  assert.match(hit.split("\n")[1], /^- recall id=u1 page 1:/, "the skill body's search home is its row original")
  const fetched = await h.controller.recall("s", { id: "u1" })
  assert.match(fetched, /\[Skill activated: companion\]\ncompanion directive 0 /)
  assert.match(fetched, /companion directive 42/)
  assert.ok(!fetched.includes("activate the skill"), "the user's words stay in the conversation home")
  assert.match(await h.controller.recall("s", { id: "x".repeat(2_500) }), /^Use an id of at most 2,000 characters/)
})

// One episode holding the query's words in three homes: the dialogue, one call's output, reasoning.
async function threeHomes() {
  const h = harness()
  const first = await compactRows(h, [
    user("u1", "we discussed alpha and delta-7 here"),
    { id: "a1", type: "assistant", content: [
      { type: "reasoning", text: "the epsilon-4 option was weighed and set aside" },
      { type: "tool", id: "call-x", name: "read", state: { status: "completed", input: { path: "a.ts" }, content: [{ type: "text", text: "the build printed beta-9 before it stopped" }] } },
    ] },
    running("c1"),
  ])
  h.state.rows = [completed("c1", first), user("live", "x")]
  return h
}

test("a first search page says where the exact identifiers its hits do not show are archived, and every place fetches", async () => {
  const h = await threeHomes()
  const query = "alpha beta-9 delta-7 epsilon-4"
  // Thinking ranks at every depth, so epsilon-4 is a hit of its own; delta-7 is on the page shown.
  const conversation = (await h.controller.recall("s", { query, layer: "conversation" })).split("\n")
  assert.equal(conversation[0], "Historical evidence, page 1 of 1 (2 hits)")
  assert.match(conversation[1], /^- recall id=E1 page 1: /)
  assert.match(conversation[2], /^- recall id=E1 layer thinking page 1 \(model thinking, unverified; not evidence of results\): /)
  assert.deepEqual(conversation.slice(3, 4), ["Exact query identifiers the hits above do not show:"])
  assert.match(conversation[4], /^- "beta-9" in tool output — recall id=call-x page 1: …call call-x Tool: read .*the build printed beta-9 before it stopped$/)
  assert.equal(conversation.length, 5)
  // The same evidence from the two other homes: each page points at what its layer cannot show.
  const tools = (await h.controller.recall("s", { query, layer: "tools" })).split("\n")
  assert.equal(tools[0], "Historical evidence, page 1 of 1 (2 hits)")
  assert.match(tools[1], /^- recall id=call-x page 1: /)
  assert.match(tools[2], /^- recall id=E1 layer thinking page 1 /)
  assert.deepEqual(tools.slice(3, 4), ["Exact query identifiers the hits above do not show:"])
  assert.match(tools[4], /^- "delta-7" in the conversation — recall id=E1 page 1: Episode E1 — Continue work — conversation \[User\]: we discussed alpha and delta-7 here/)
  assert.equal(tools.length, 5)
  const thinking = (await h.controller.recall("s", { query, layer: "thinking" })).split("\n")
  assert.equal(thinking[0], "Historical evidence, page 1 of 1 (1 hit)")
  assert.match(thinking[1], /^- recall id=E1 layer thinking page 1 /)
  assert.deepEqual(thinking.slice(2, 3), ["Exact query identifiers the hits above do not show:"])
  assert.match(thinking[3], /^- "beta-9" in tool output — recall id=call-x page 1: …call call-x Tool: read .*the build printed beta-9 before it stopped$/)
  assert.match(thinking[4], /^- "delta-7" in the conversation — recall id=E1 page 1: Episode E1 — Continue work — conversation \[User\]: we discussed alpha and delta-7 here/)
  assert.equal(thinking.length, 5)
  // Every pointer is an address a fetch takes, to a page holding its identifier.
  for (const [, identifier, target] of [...conversation, ...tools, ...thinking].map((line) => /^- "([^"]+)" .* — recall id=(.+?): /.exec(line) ?? [])) {
    if (!identifier) continue
    const fetched = await h.controller.recall("s", { id: target })
    assert.ok(fetched.startsWith(`recall id=${target} `), `${target} is an address a fetch takes: ${fetched.slice(0, 60)}`)
    assert.ok(fetched.includes(identifier), `${target} fetches a page holding ${identifier}`)
  }
  // At the full depth every page is a hit itself: nothing is left to point at.
  const full = await h.controller.recall("s", { query, layer: "full" })
  assert.equal(full.split("\n")[0], "Historical evidence, page 1 of 1 (3 hits)")
  assert.doesNotMatch(full, /Exact query identifiers/)
})

test("a first page without a hit says where the exact identifiers are, or that no archived page holds them", async () => {
  const h = await threeHomes()
  assert.match(await h.controller.recall("s", { query: "beta-9", layer: "conversation" }),
    /^No matching snippets\. Where exact query identifiers appear:\n- "beta-9" in tool output — recall id=call-x page 1: .*beta-9/)
  const nowhere = 'No matching snippets. "gamma-7" appears on no archived page; try broader keywords.'
  for (const layer of ["conversation", "tools", "thinking", "full"]) {
    assert.equal(await h.controller.recall("s", { query: "gamma-7", layer }), nowhere, layer)
  }
  assert.equal(await h.controller.recall("s", { query: "gamma-7", layer: "conversation", episode: "E1" }),
    'No matching snippets. "gamma-7" appears on no archived page in E1; try broader keywords.')
  // A later page of nothing stays as it was.
  assert.equal(await h.controller.recall("s", { query: "gamma-7", layer: "conversation", page: 2 }), "No more search results.")
})

test("an identifier no page of this session holds is pointed at its graduated note, which fetches", async () => {
  const h = harness()
  const first = await compactRows(h, [user("u1", "session wording"), running("c1")])
  h.state.rows = [completed("c1", first), user("live", "x")]
  await createProjectStore(h.storage, "test").graduate([{ note: "Title: Earlier\nWork: delta-5 was settled in the earlier session.", end: Date.now() }], "origin")
  for (const layer of ["conversation", "tools", "thinking"]) {
    assert.match(await h.controller.recall("s", { query: "delta-5", layer }),
      /^No matching snippets\. Where exact query identifiers appear:\n- "delta-5" in an archive note — recall id=P1 page 1: .*delta-5/, layer)
  }
  assert.match(await h.controller.recall("s", { id: "P1 page 1" }), /delta-5 was settled/, "the pointer's address fetches the note")
  const page = (await h.controller.recall("s", { query: "session delta-5 zzz-typo", layer: "conversation" })).split("\n")
  assert.match(page[1], /^- recall id=E1 page 1: /)
  assert.deepEqual(page.slice(2, 3), ["Exact query identifiers the hits above do not show:"])
  assert.deepEqual(page.slice(3).map((line) => line.replace(/: .*$/, "")).sort(), [
    '- "delta-5" in an archive note — recall id=P1 page 1',
    '- "zzz-typo" appears on no archived page.',
  ])
  assert.equal(page.length, 5)
})

test("only a first page carries the trailer: a second page of the same query stays as it was", async () => {
  const h = harness()
  const call = { id: "a3", type: "assistant", content: [
    { type: "tool", id: "call-x", name: "read", state: { status: "completed", input: { path: "a.ts" }, content: [{ type: "text", text: "the build printed beta-9" }] } },
  ] }
  // Eleven episodes hold alpha: ten fill the first page, the eleventh is a second page.
  const words = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "eleventh"]
  const rows = []
  let result
  for (const [at, word] of words.entries()) {
    if (at) rows.push(completed(`c${at}`, result))
    if (at === 2) rows.push(call)
    rows.push(user(`u${at + 1}`, `${word} wording about alpha`), running(`c${at + 1}`))
    result = await compactRows(h, rows)
    rows.length = 0
  }
  // A live context holds every completed compaction, then the work after the last cut.
  h.state.rows = [completed("c11", result), user("live", "x")]
  const query = { query: "alpha beta-9", layer: "conversation" }
  const first = (await h.controller.recall("s", { ...query, page: 1 })).split("\n")
  assert.equal(first[0], "Historical evidence, page 1 of 2 (11 hits; lines shorten by rank—each id fetches its whole page)")
  assert.equal(first.length, 13, "header, ten hits, the trailer's heading and its one line")
  assert.deepEqual(first.slice(11, 12), ["Exact query identifiers the hits above do not show:"])
  assert.match(first[12], /^- "beta-9" in tool output — recall id=call-x page 1: ….*the build printed beta-9$/)
  assert.equal((await h.controller.recall("s", { ...query, page: 2 })).split("\n").length, 2, "the eleventh hit alone")
})

test("a capped unscoped search maps its matches by episode: where the same query comes back whole", async () => {
  const h = harness()
  const parts = (word, count, prefix) => Array.from({ length: count }, (_, at) => ({ type: "tool", id: `${prefix}-${at + 1}`, name: "read",
    state: { status: "completed", input: { path: `${prefix}-${at + 1}.ts` }, content: [{ type: "text", text: `${word} item ${at + 1} checked` }] } }))
  // Three episodes: 45 zeta calls, 5 more, and 40 kappa calls — exactly at the cap.
  const said = ["first episode", "second episode", "third episode"], work = [parts("zeta", 45, "z"), parts("zeta", 5, "y"), parts("kappa", 40, "k")]
  const rows = []
  let result
  for (const [at, parts] of work.entries()) {
    if (at) rows.push(completed(`c${at}`, result))
    rows.push(user(`u${at + 1}`, said[at]), { id: `a${at + 1}`, type: "assistant", content: parts }, running(`c${at + 1}`))
    result = await compactRows(h, rows)
    rows.length = 0
  }
  h.state.rows = [completed("c3", result), user("live", "x")]
  const first = (await h.controller.recall("s", { query: "zeta", layer: "tools", page: 1 })).split("\n")
  assert.equal(first[0], "Historical evidence, page 1 of 4 (40 hits; lines shorten by rank—each id fetches its whole page); top 40 matches only—scope the query to one episode")
  assert.equal(first.length, 14, "header, ten hits, the map's lead and its two lines")
  for (const line of first.slice(1, 11)) assert.match(line, /^- recall id=[zy]-\d+ page 1: .*zeta item \d+ checked$/)
  assert.equal(first[11], 'Matches by episode, 50 in all (the 40 shown included). The same query inside one episode: recall episode=E2 query="zeta" layer=tools')
  // The map's lines carry the catalog's own labels; the two episodes rank either way first.
  const catalog = (await h.controller.recall("s", { id: "catalog objective E1" })).split("\n")
  const lines = first.slice(12, 14).map((line) => line.replace(/ — (\d+ hits?, (?:comes back whole|still capped))$/, "|$1")).sort()
  assert.deepEqual(lines.map((line) => line.split("|")[1]), ["45 hits, still capped", "5 hits, comes back whole"])
  for (const [label] of lines.map((line) => line.split("|"))) assert.ok(catalog.includes(`    ${label.slice(2)}`), `${label} is the catalog's own line; the catalog reads:\n${catalog.join("\n")}\nthe map:\n${first.join("\n")}`)
  assert.equal((await h.controller.recall("s", { query: "zeta", layer: "tools", page: 2 })).includes("Matches by episode"), false, "the map rides the first page alone")
  assert.equal((await h.controller.recall("s", { query: "zeta", layer: "tools", episode: "E1", page: 1 })).split("\n")[0], "Historical evidence in E1, page 1 of 4 (40 hits; lines shorten by rank—each id fetches its whole page); top 40 matches only—narrow the query for other evidence")
  const whole = (await h.controller.recall("s", { query: "zeta", layer: "tools", episode: "E2", page: 1 })).split("\n")
  assert.equal(whole[0], "Historical evidence in E2, page 1 of 1 (5 hits; lines shorten by rank—each id fetches its whole page)")
  assert.equal(whole.length, 6, "a header and its five hits, no map: a scoped page never carries one")
  const exact = (await h.controller.recall("s", { query: "kappa", layer: "tools", page: 1 })).split("\n")
  assert.equal(exact[0], "Historical evidence, page 1 of 4 (40 hits; lines shorten by rank—each id fetches its whole page)", "forty hits is the cap, not past it")
  assert.equal(exact.length, 11, "no clause and no map")
})

test("a corrupt archived row and an out-of-range page return plain content, never a tool failure", async () => {
  const h = harness()
  const first = await compactRows(h, [user("u1", "episode wording"), running("c1")])
  h.state.rows = [completed("c1", first), user("live", "x")]
  await h.storage.set("sessions/s/rows/u1", "corrupt not json {")
  assert.equal(await h.controller.recall("s", { id: "u1" }), "recall id=u1 (whole output)\n[Invalid archived row; recall gap]")
  assert.match(await h.controller.recall("s", { id: "E1" }), /Invalid archived row; recall gap/, "the episode transcript discloses the gap the same way")
  assert.equal(await h.controller.recall("s", { id: "E1", page: 99 }), "recall id=E1 page 99 is out of range: this original has 1 page; the last page is 1.")
  assert.match(await h.controller.recall("s", { query: "wording" }), /No matching snippets/, "search skips the unreadable row without failing")
})

test("exact call and row fetches read only their originals and referenced calls, not the archive or project notes", async () => {
  const h = harness()
  await h.store.saveCall({ id: "call-good", name: "read", input: {}, result: { type: "text", value: "exact_call_needle" } })
  await h.storage.set("sessions/s/rows/msg-good", JSON.stringify({ id: "msg-good", type: "assistant", content: [{ type: "tool", id: "call-good", name: "read", state: {
    status: "completed", input: {}, content: [{ type: "text", text: "not the authoritative first original" }],
  } }] }))
  await h.storage.set("sessions/s/calls/unrelated-corrupt", "not json")
  h.ctx.session.get = async () => { throw new Error("ownership is unavailable") }
  h.ctx.session.context = async () => { throw new Error("context is unavailable") }
  h.storage.scan = async () => { throw new Error("an exact original must not scan") }
  h.storage.reads.length = 0
  assert.match(await h.controller.recall("s", { id: "call-good" }), /exact_call_needle/)
  assert.match(await h.controller.recall("s", { id: "msg-good" }), /exact_call_needle/)
  assert.ok(h.storage.reads.every((key) => ["deleted/s", "sessions/s/calls/call-good", "sessions/s/calls/msg-good", "sessions/s/rows/msg-good"].includes(key)), "only the requested originals and the deletion fence are read")
})

test("an exact graduated-note fetch reads its own project record without scanning unrelated originals", async () => {
  const h = harness()
  await createProjectStore(h.storage, "test").graduate([{ note: "direct_graduated_note_needle", end: 1_000 }], "origin")
  await h.storage.set("projects/test/episodes/P2", "not json")
  h.storage.scan = async () => { throw new Error("an exact project original must not scan") }
  assert.match(await h.controller.recall("s", { id: "P1" }), /direct_graduated_note_needle/)
})

test("corrupt calls do not poison exact, prefix, episode, query or graduated-note recall", async (t) => {
  t.mock.method(console, "warn", () => {})
  const h = harness()
  const first = await compactRows(h, [user("u1", "intact_conversation_needle"), { id: "a1", type: "assistant", content: [
    { type: "tool", id: "call-good", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: "intact_tool_needle" }] } },
  ] }, running("c1")])
  h.state.rows = [completed("c1", first)]
  await createProjectStore(h.storage, "test").graduate([{ note: "intact_project_needle", end: Date.now() }], "origin")
  for (const bad of ["not json", JSON.stringify({ id: "call-bad", name: "read" })]) {
    await h.storage.set("sessions/s/calls/call-bad", bad)
    const reloaded = createController(h.ctx)
    assert.match(await reloaded.recall("s", { id: "call-good" }), /intact_tool_needle/)
    assert.match(await reloaded.recall("s", { id: "call-go" }), /intact_tool_needle/)
    assert.match(await reloaded.recall("s", { id: "call-" }), /Ambiguous target/, "corrupt matching IDs still participate in ambiguity checks")
    assert.match(await reloaded.recall("s", { id: "call-bad" }), /Recall unavailable: Invalid/)
    assert.match(await reloaded.recall("s", { id: "E1" }), /intact_conversation_needle/)
    assert.match(await reloaded.recall("s", { id: "E1", layer: "tools" }), /intact_tool_needle/)
    assert.match(await reloaded.recall("s", { query: "intact_tool_needle", layer: "tools" }), /recall id=call-good page 1/)
    assert.match(await reloaded.recall("s", { id: "P1" }), /intact_project_needle/)
  }
})

test("the search corpus is cached per checkpoint: warm queries rescan nothing, and a new cut applies its journal delta without rescanning", async () => {
  const h = harness()
  let scans = 0
  const scan = h.storage.scan.bind(h.storage)
  h.storage.scan = async (options) => { scans++; return scan(options) }
  const first = await compactRows(h, [user("u1", "firstcacheneedle wording"), running("c1")])
  h.state.rows = [completed("c1", first), user("live", "x")]
  assert.match(await h.controller.recall("s", { query: "firstcacheneedle" }), /recall id=E1 page 1/)
  const cold = scans
  assert.ok(cold > 0, "the cold query scans calls and rows")
  assert.match(await h.controller.recall("s", { query: "firstcacheneedle" }), /recall id=E1 page 1/, "the warm query still answers")
  assert.equal(scans, cold, "a warm query at the same checkpoint rescans nothing")
  const second = await compactRows(h, [completed("c1", first), user("u2", "secondcacheneedle wording"), running("c2")])
  h.state.rows = [completed("c1", first), user("u2", "secondcacheneedle wording"), completed("c2", second)]
  assert.match(await h.controller.recall("s", { query: "secondcacheneedle" }), /recall id=E2 page 1/, "the refreshed corpus sees the new episode")
  assert.equal(scans, cold, "a new cut applies its journal delta without rescanning")
})

test("a cut's corpus refresh reads only the rows and calls the cut journaled", async () => {
  const h = harness()
  const first = await compactRows(h, [user("u1", "deltaneedle wording"), running("c1")])
  h.state.rows = [completed("c1", first), user("live", "x")]
  assert.match(await h.controller.recall("s", { query: "deltaneedle" }), /recall id=E1 page 1/)
  const second = await compactRows(h, [completed("c1", first), user("u2", "secondcacheneedle wording"), running("c2")])
  h.state.rows = [completed("c1", first), user("u2", "secondcacheneedle wording"), completed("c2", second)]
  h.storage.reads.length = 0
  assert.match(await h.controller.recall("s", { query: "secondcacheneedle" }), /recall id=E2 page 1/)
  const originals = h.storage.reads.filter((key) => key.startsWith("sessions/s/rows/") || key.startsWith("sessions/s/calls/"))
  assert.ok(!originals.includes("sessions/s/rows/u1"), "the earlier episode's rows are not read again")
  // c1 is the summary row the cut closes under: the cut archives it beside u2.
  assert.deepEqual(originals, ["sessions/s/rows/c1", "sessions/s/rows/u2"], "only the rows the cut journaled are read, once each")
})

test("a cut carries the earlier episodes' documents over, and a journaled rewrite re-renders the rows it names", async () => {
  const h = harness(), big = "x ".repeat(4_250_000) // over TRANSCRIPT_CACHE_CHARS: the transcript cache cannot hide a re-render
  const planning = (text) => ({ id: "a1", type: "assistant", content: [{ type: "reasoning", text }] })
  const first = await compactRows(h, [user("u1", `${big} firstcacheneedle`), planning("planning firstcacheneedle"), running("c1")])
  h.state.rows = [completed("c1", first), user("live", "x")]
  assert.match(await h.controller.recall("s", { query: "firstcacheneedle" }), /recall id=E1 page 1/)
  // A rewrite of archived rows is journaled: episode 1's documents render again and carry
  // the marker where the needle was.
  await h.store.archiveRows([user("u1", `${big} rewrittenmarker`), planning("planning rewrittenmarker")])
  const second = await compactRows(h, [completed("c1", first), user("u2", "secondcacheneedle wording"), running("c2")])
  h.state.rows = [completed("c1", first), user("u2", "secondcacheneedle wording"), completed("c2", second)]
  assert.match(await h.controller.recall("s", { query: "secondcacheneedle" }), /recall id=E2 page 1/, "the refreshed corpus sees the new episode")
  assert.match(await h.controller.recall("s", { query: "rewrittenmarker" }), /recall id=E1/, "a journaled rewrite re-renders episode 1")
  assert.match(await h.controller.recall("s", { query: "firstcacheneedle" }), /No matching snippets/, "the needle the rewrite replaced is gone")
})

test("a failed corpus build strands nothing: the next query rebuilds", async () => {
  const h = harness()
  const first = await compactRows(h, [user("u1", "strandedneedle wording"), running("c1")])
  h.state.rows = [completed("c1", first), user("live", "x")]
  const scan = h.storage.scan.bind(h.storage)
  let fail = true
  h.storage.scan = async (options) => { if (fail) { fail = false; throw new Error("storage is down") } return scan(options) }
  assert.match(await h.controller.recall("s", { query: "strandedneedle" }), /Recall unavailable: storage is down/)
  assert.match(await h.controller.recall("s", { query: "strandedneedle" }), /recall id=E1 page 1/)
})

test("a failed delta read costs one full scan instead of failing the checkpoint's queries", async () => {
  const h = harness()
  let scans = 0
  const scan = h.storage.scan.bind(h.storage)
  h.storage.scan = async (options) => { scans++; return scan(options) }
  const first = await compactRows(h, [user("u1", "firststranded wording"), running("c1")])
  h.state.rows = [completed("c1", first), user("live", "x")]
  assert.match(await h.controller.recall("s", { query: "firststranded" }), /recall id=E1 page 1/)
  const cold = scans
  const second = await compactRows(h, [completed("c1", first), user("u2", "secondstranded wording"), running("c2")])
  h.state.rows = [completed("c1", first), user("u2", "secondstranded wording"), completed("c2", second)]
  const get = h.storage.get.bind(h.storage)
  let fail = true
  h.storage.get = async (key) => { if (fail && key === "sessions/s/rows/u2") { fail = false; throw new Error("storage is down") } return get(key) }
  assert.match(await h.controller.recall("s", { query: "secondstranded" }), /Recall unavailable: storage is down/)
  assert.match(await h.controller.recall("s", { query: "secondstranded" }), /recall id=E2 page 1/)
  assert.ok(scans > cold, "the carry is dropped, so the next query scans in full")
})

test("a query that arrives during an incremental build awaits it, then applies the write that landed meanwhile", async () => {
  const h = harness()
  let scans = 0
  const scan = h.storage.scan.bind(h.storage)
  h.storage.scan = async (options) => { scans++; return scan(options) }
  const first = await compactRows(h, [user("u1", "straddlefirst wording"), running("c1")])
  h.state.rows = [completed("c1", first), user("live", "x")]
  assert.match(await h.controller.recall("s", { query: "straddlefirst" }), /recall id=E1 page 1/)
  const cold = scans
  const second = await compactRows(h, [completed("c1", first), user("u2", "straddlesecond wording"), running("c2")])
  h.state.rows = [completed("c1", first), user("u2", "straddlesecond wording"), completed("c2", second)]
  const get = h.storage.get.bind(h.storage), gate = deferred(), held = deferred()
  let once = true
  h.storage.get = async (key) => {
    const value = await get(key)
    if (once && key === "sessions/s/rows/u2") { once = false; held.resolve(); await gate.promise }
    return value
  }
  const one = h.controller.recall("s", { query: "straddlesecond" })
  await held.promise
  await h.store.archiveRows([user("u1", "straddlelate wording")])
  const two = h.controller.recall("s", { query: "straddlelate" })
  gate.resolve()
  assert.match(await one, /recall id=E2 page 1/, "the first query answers from the build it started")
  assert.match(await two, /recall id=E1 page 1/, "the second query sees the write that landed during that build")
  assert.equal(scans, cold, "a write that lands during a build is applied without a scan")
})

test("a dropped write journal costs one full scan", async () => {
  const h = harness()
  let scans = 0
  const scan = h.storage.scan.bind(h.storage)
  h.storage.scan = async (options) => { scans++; return scan(options) }
  const first = await compactRows(h, [user("u1", "droppedjournal wording"), running("c1")])
  h.state.rows = [completed("c1", first), user("live", "x")]
  assert.match(await h.controller.recall("s", { query: "droppedjournal" }), /recall id=E1 page 1/)
  const cold = scans
  assert.match(await h.controller.recall("s", { query: "droppedjournal" }), /recall id=E1 page 1/)
  assert.equal(scans, cold, "warm")
  dropWriteJournal("s")
  assert.match(await h.controller.recall("s", { query: "droppedjournal" }), /recall id=E1 page 1/)
  assert.equal(scans, cold * 2, "a corpus read under a journal that is gone rebuilds in full")
})

test("a full build streams the archive: no row is read back by key", async () => {
  const h = harness()
  const first = await compactRows(h, [user("u1", "streamneedle wording"), { id: "a1", type: "assistant", content: [
    { type: "tool", id: "call-stream", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: "streamtoolneedle" }] } },
  ] }, running("c1")])
  h.state.rows = [completed("c1", first), user("live", "x")]
  assert.match(await h.controller.recall("s", { query: "streamneedle" }), /recall id=E1 page 1/)
  dropWriteJournal("s")
  h.storage.reads.length = 0
  assert.match(await h.controller.recall("s", { query: "streamtoolneedle", layer: "tools" }), /recall id=call-stream page 1/)
  assert.match(await h.controller.recall("s", { query: "streamneedle" }), /recall id=E1 page 1/)
  assert.deepEqual(h.storage.reads.filter((key) => key.startsWith("sessions/s/rows/")), [], "a row is rendered from the page that scanned it")
})

test("a row the archive lost still renders its gap in a streamed build", async () => {
  const h = harness()
  const first = await compactRows(h, [user("u1", "lostrownedle wording"), { id: "a1", type: "assistant", content: [
    { type: "tool", id: "call-lost", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: "losttoolneedle" }] } },
  ] }, running("c1")])
  h.state.rows = [completed("c1", first), user("live", "x")]
  await h.storage.remove("sessions/s/rows/u1")
  assert.match(await h.controller.recall("s", { query: "losttoolneedle", layer: "tools" }), /recall id=call-lost page 1/, "the build survives a row the archive no longer holds")
  const episode = await h.controller.recall("s", { query: "lostrownedle", id: undefined })
  assert.match(episode, /No matching snippets/, "the lost row's text is in no document")
  assert.match(await h.controller.recall("s", { id: "E1" }), /\[Unavailable archived row; recall gap\]/)
})

test("a listed row the archive holds unreadable shows as a gap with a report; a read that fails otherwise still fails the build", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {})
  const h = harness()
  const first = await compactRows(h, [user("u1", "unreadablerownedle wording"), running("c1")])
  h.state.rows = [completed("c1", first), user("live", "x")]
  h.storage.values.set("sessions/s/rows/u1", { not: "serialized" })
  dropWriteJournal("s")
  assert.match(await h.controller.recall("s", { id: "E1" }), /\[Unavailable archived row; recall gap\]/)
  assert.ok(warnings.mock.calls.some((call) => String(call.arguments[0]).includes("read archived row u1; its transcript shows a gap: Invalid archived row: ")), "the unreadable row is reported")
  dropWriteJournal("s")
  const get = h.storage.get.bind(h.storage)
  h.storage.get = async (key) => { if (key === "sessions/s/rows/u1") throw new Error("storage is down"); return get(key) }
  assert.match(await h.controller.recall("s", { id: "E1" }), /Recall unavailable: storage is down/, "only an unreadable row is a gap")
})

test("an episode renders from the rows it lists whatever key order and page size the archive scans in", async () => {
  const h = harness()
  const first = await compactRows(h, [user("z1", "zebraneedle wording"), running("c1")])
  const second = await compactRows(h, [completed("c1", first), user("a1", "alpacaneedle wording"), running("c2")])
  h.state.rows = [completed("c1", first), user("a1", "alpacaneedle wording"), completed("c2", second)]
  // One row per page, in key order: a1, c1, z1, so the first episode's last row arrives on the last page.
  const scan = h.storage.scan.bind(h.storage)
  const pages = []
  h.storage.scan = async ({ prefix, ...options }) => {
    if (prefix !== "sessions/s/rows/") return scan({ prefix, ...options })
    const page = await scan({ prefix, ...options, limit: 1 })
    pages.push(...page.entries.map(({ key }) => key.slice("sessions/s/rows/".length)))
    return page
  }
  h.storage.reads.length = 0
  assert.match(await h.controller.recall("s", { query: "alpacaneedle" }), /recall id=E2 page 1/, "the episode whose rows scan first")
  assert.deepEqual(pages, ["a1", "c1", "z1"], "every archived row arrived on a page of its own")
  assert.match(await h.controller.recall("s", { query: "zebraneedle" }), /recall id=E1 page 1/, "the episode whose rows scan last")
  assert.deepEqual(h.storage.reads.filter((key) => key.startsWith("sessions/s/rows/")), [], "neither episode reads a row back")
  assert.match(await h.controller.recall("s", { id: "E1" }), /zebraneedle/)
  assert.match(await h.controller.recall("s", { id: "E2" }), /alpacaneedle/)
})

test("a strip re-renders nothing: its journal mark changes no document", async () => {
  const h = harness()
  const whole = { id: "a1", type: "assistant", content: [{ type: "tool", id: "call-strip", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: "stripoutputneedle" }] } }] }
  const raw = JSON.stringify(whole)
  // A row archived whole, as before 0.35, beside the call original that holds its output.
  assert.equal(await h.store.saveCall(rowCalls(whole)[0]), true)
  await h.storage.set("sessions/s/rows/a1", raw)
  assert.match(await h.controller.recall("s", { query: "stripoutputneedle", layer: "tools" }), /recall id=call-strip page 1/)
  let scans = 0
  const scan = h.storage.scan.bind(h.storage)
  h.storage.scan = async (options) => { scans++; return scan(options) }
  assert.equal(await h.store.compactRow("a1", raw), "stripped")
  // The strip's own reads (the original it verifies, the row it finds unchanged) precede the mark.
  h.storage.reads.length = 0
  assert.match(await h.controller.recall("s", { query: "stripoutputneedle", layer: "tools" }), /recall id=call-strip page 1/)
  assert.equal(scans, 0, "a strip is applied from its mark alone")
  assert.ok(!h.storage.reads.some((key) => key.startsWith("sessions/s/rows/") || key.startsWith("sessions/s/calls/")), "nothing is read again for a strip")
})

test("a cut that journals a tool row again keeps its call document's real output", async () => {
  const h = harness()
  const whole = { id: "a1", type: "assistant", content: [{ type: "tool", id: "call-cutagain", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: "cutagainoutputneedle" }] } }] }
  const raw = JSON.stringify(whole)
  assert.equal(await h.store.saveCall(rowCalls(whole)[0]), true)
  await h.storage.set("sessions/s/rows/a1", raw)
  assert.match(await h.controller.recall("s", { query: "cutagainoutputneedle", layer: "tools" }), /recall id=call-cutagain page 1/)
  let scans = 0
  const scan = h.storage.scan.bind(h.storage)
  h.storage.scan = async (options) => { scans++; return scan(options) }
  // The next cut archives the row once more through the store: it lands without its output copy.
  const first = await compactRows(h, [user("u1", "cutagain wording"), whole, running("c1")])
  h.state.rows = [completed("c1", first), user("live", "x")]
  assert.match(await h.controller.recall("s", { query: "cutagainoutputneedle", layer: "tools" }), /recall id=call-cutagain page 1/)
  assert.equal(scans, 0, "the corpus is refreshed from the journal's delta alone")
  const page = await h.controller.recall("s", { id: "call-cutagain" })
  assert.match(page, /cutagainoutputneedle/, "the call original renders its output")
  assert.doesNotMatch(page, /Tool output unavailable/)
  assert.match(await h.controller.recall("s", { id: "E1", layer: "tools" }), /cutagainoutputneedle/, "the episode's fetch resolves the row's call from its original")
})

test("a row archived after its episode rendered repairs the gap on the next query", async () => {
  const h = harness()
  const first = await compactRows(h, [user("u1", "gapwording"), assistant("a1", "the gapneedle stands here"), running("c1")])
  h.state.rows = [completed("c1", first), user("live", "x")]
  await h.storage.remove("sessions/s/rows/a1")
  assert.match(await h.controller.recall("s", { id: "E1" }), /\[Unavailable archived row; recall gap\]/, "a row the archive lacks is disclosed")
  assert.match(await h.controller.recall("s", { query: "gapneedle" }), /No matching snippets/)
  await h.store.archiveRows([assistant("a1", "the gapneedle stands here")])
  const repaired = await h.controller.recall("s", { id: "E1" })
  assert.match(repaired, /gapneedle/)
  assert.doesNotMatch(repaired, /Unavailable archived row/)
  assert.match(await h.controller.recall("s", { query: "gapneedle" }), /recall id=E1 page 1/)
})

test("concurrent cold queries on one session share one rebuild", async () => {
  const h = harness()
  let callsScans = 0
  const scan = h.storage.scan.bind(h.storage)
  h.storage.scan = async (options) => { if (options.prefix.includes("/calls")) callsScans++; return scan(options) }
  const first = await compactRows(h, [user("u1", "firstcacheneedle wording"), running("c1")])
  h.state.rows = [completed("c1", first), user("live", "x")]
  const answers = await Promise.all(["firstcacheneedle", "wording"].map((query) => h.controller.recall("s", { query })))
  for (const answer of answers) assert.match(answer, /Historical evidence, page 1 of 1 \(1 hit\)/)
  assert.equal(callsScans, 1, "two queries that arrive before the corpus exists rebuild it once")
})

test("the index cache keeps a corpus larger than one transcript and does not evict another session for it", async () => {
  const h = harness()
  await h.store.archiveRows(Array.from({ length: 9 }, (_, i) => readStep(`s${i}`, 1_000_000, i)))
  await createStore(h.storage, "t").archiveRows([readStep("t0", 100, 1)])
  let scans = 0
  const scan = h.storage.scan.bind(h.storage)
  h.storage.scan = async (options) => { scans++; return scan(options) }
  const query = async (sessionID) => { scans = 0; await h.controller.recall(sessionID, { query: "zzqqxxvv" }); return scans }
  const out = []
  for (const id of ["s", "s", "t", "t", "s", "t", "s", "t", "s"]) out.push(`${id}:${await query(id)}`)
  assert.equal(out.join("  "), "s:2  s:0  t:2  t:0  s:0  t:0  s:0  t:0  s:0", "[2 = corpus built, 0 = served from the cache]")
})

test("under an indexCache too small for two corpora each session is warned once, at the rebuild another session cost it", async (t) => {
  const warnings = []
  t.mock.method(console, "warn", (text) => warnings.push(text))
  const h = harness({ indexCache: 5_000_000 })
  await h.store.archiveRows(Array.from({ length: 9 }, (_, i) => readStep(`s${i}`, 1_000_000, i)))
  await createStore(h.storage, "t").archiveRows([readStep("t0", 100, 1)])
  let scans = 0
  const scan = h.storage.scan.bind(h.storage)
  h.storage.scan = async (options) => { scans++; return scan(options) }
  const query = async (sessionID) => { scans = 0; await h.controller.recall(sessionID, { query: "zzqqxxvv" }); return scans }
  const out = [], counts = []
  for (const id of ["s", "s", "t", "s", "t", "s", "t"]) {
    out.push(`${id}:${await query(id)}`)
    counts.push(warnings.length)
  }
  // t's build puts s out; s's next query rebuilds and says so; t's likewise; then silence.
  assert.equal(counts.join(" "), "0 0 0 1 2 2 2", "each session is told once, at the rebuild the other cost it")
  assert.equal(out.join("  "), "s:2  s:0  t:2  s:2  t:2  s:2  t:2", "each corpus is built again at every return: neither stays under the limit together")
  assert.equal(warnings.length, 2, "one warning for each session, however many rebuilds follow")
  for (const id of ["s", "t"]) {
    const own = warnings.filter((text) => text.includes(`index ${id}:`))
    assert.equal(own.length, 1)
    assert.match(own[0], new RegExp(`^\\[nextdcp\\] index ${id}: rebuilt in [\\d.]+ s because another session's corpus put it out of the cache \\(5 M characters together\\); the indexCache option raises that$`))
  }
})

/** A session with one archived compaction behind it: a cut archives the rows and completes. */
const archiveSession = async (h, sessionID, text) => {
  h.state.rows = [user("u1", text), running("c1")]
  const item = event(sessionID)
  await h.controller.onCompaction(item)
  assert.ok(item.result, "custom compaction must produce a checkpoint")
  h.state.rows = [completed("c1", item.result), user("live", "x")]
}

test("builds run one at a time: two sessions' cold queries never overlap their scans of the archive", async () => {
  const h = harness()
  await archiveSession(h, "s", "onesessionneedle wording")
  await archiveSession(h, "t", "othersessionneedle wording")
  // Which sessions have a scan of their rows or calls in flight, one count each.
  const inflight = new Map()
  let overlap = 0
  const scan = h.storage.scan.bind(h.storage)
  h.storage.scan = async ({ prefix, ...options }) => {
    if (!/\/(rows|calls)/.test(prefix)) return scan({ prefix, ...options })
    const owner = prefix.slice(0, prefix.indexOf("/", "sessions/".length))
    inflight.set(owner, (inflight.get(owner) ?? 0) + 1)
    if (inflight.size > 1) overlap++
    try { await setImmediate(); return await scan({ prefix, ...options }) } finally {
      if (inflight.get(owner) === 1) inflight.delete(owner); else inflight.set(owner, inflight.get(owner) - 1)
    }
  }
  const answers = await Promise.all([h.controller.recall("s", { query: "onesessionneedle" }), h.controller.recall("t", { query: "othersessionneedle" })])
  for (const answer of answers) assert.match(answer, /Historical evidence, page 1 of 1 \(1 hit\)/)
  assert.equal(overlap, 0, "a build is the largest allocation the plugin makes, so a second waits for the first")
})

test("a session deleted while its build waits for another's builds nothing", async () => {
  const h = harness()
  await archiveSession(h, "s", "onesessionneedle wording")
  await archiveSession(h, "t", "othersessionneedle wording")
  // s's first read of its rows stays open until t's query has queued behind it.
  const scanned = new Set()
  let release, opened
  const open = new Promise((resolve) => { opened = resolve })
  const scan = h.storage.scan.bind(h.storage)
  h.storage.scan = async ({ prefix, ...options }) => {
    const owner = prefix.slice("sessions/".length, prefix.indexOf("/", "sessions/".length))
    if (/\/(rows|calls)/.test(prefix)) {
      scanned.add(owner)
      if (owner === "s" && release === undefined) { opened(); await new Promise((resolve) => { release = resolve }) }
    }
    return scan({ prefix, ...options })
  }
  const first = h.controller.recall("s", { query: "onesessionneedle" })
  await open
  const second = h.controller.recall("t", { query: "othersessionneedle" })
  await setImmediate()
  const deleting = h.controller.onDeleted("t")
  release()
  assert.match(await first, /Historical evidence, page 1 of 1 \(1 hit\)/)
  assert.doesNotMatch(await second, /othersessionneedle/, "the deleted session's query is answered from nothing")
  await deleting
  assert.ok(scanned.has("s") && !scanned.has("t"), "the build the deleted session had queued never reads its archive")
})

test("deleted sessions graduate their episode notes into the project archive; a fresh session searches and fetches them", async () => {
  const h = harness()
  await compactRows(h, [user("u1", "needle wording"), running("c1")])
  await h.controller.onDeleted("s")
  const graduatedKeys = [...h.storage.values.keys()].filter((key) => key.startsWith("projects/test/episodes/"))
  assert.deepEqual(graduatedKeys, ["projects/test/episodes/P1"], "the episode note graduated exactly once")
  assert.ok(![...h.storage.values.keys()].some((key) => key.startsWith("sessions/s/")), "the session archive is still cleared")
  assert.deepEqual(JSON.parse(h.storage.values.get("projects/test/episodes/P1")), { id: "P1", note: "Continue work\nWork: preserve the exact request.", session: "s", end: JSON.parse(h.storage.values.get("projects/test/episodes/P1")).end })

  const fresh = harness({}, h.storage)
  assert.match(await fresh.controller.recall("fresh", { query: "preserve the exact request", layer: "full" }),
    /- recall id=P1 page 1 \(graduated session note, s, 0s ago\): /, "the full layer surfaces the graduated note as a fetchable hit")
  assert.match(await fresh.controller.recall("fresh", { query: "preserve the exact request" }),
    /Nothing is archived to search yet/, "layer-scoped queries never load graduated notes: they have no home")
  const fetched = await fresh.controller.recall("fresh", { id: "P1" })
  assert.match(fetched, /Graduated session note P1 \(from session s\)/, "an opaque fetch returns the note with its stable provenance header")
  assert.match(fetched, /preserve the exact request/, "the whole note text is the original")
  assert.match(await fresh.controller.recall("fresh", { id: "catalog" }), /Nothing is archived yet/, "the catalog still lists episodes only, never P entries")
})

test("graduated-note search addresses fetch the same page across a changing relative age", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 })
  const h = harness()
  await createProjectStore(h.storage, "test").graduate([{ note: `${"filler ".repeat(854)} boundary_note_needle ${"tail ".repeat(1_500)}`, end: 1_000 }], "origin")
  const hits = await h.controller.recall("s", { query: "boundary_note_needle", layer: "full" })
  const target = /- recall id=(P1 page \d+)/.exec(hits)?.[1]
  assert.ok(target)
  const before = await h.controller.recall("s", { id: target })
  assert.match(before, /boundary_note_needle/, "the search result lands on the page containing the match")
  t.mock.timers.tick(86_400_000)
  assert.equal(await h.controller.recall("s", { id: target }), before, "fetched page bytes are independent of relative age")
})

test("graduation ranks a recent note above an equally matching stale one", async () => {
  const day = 86_400_000, stale = Date.now() - 40 * day, recent = Date.now()
  const h = harness()
  h.state.queue = [
    { archive: "Title: Gauge\nWork: gauge needle one", working: h.state.handoff.working, retiredConstraints: [] },
    { archive: "Title: Gauge\nWork: gauge needle two", working: h.state.handoff.working, retiredConstraints: [] },
  ]
  const first = await compactRows(h, [{ id: "u1", type: "user", text: "task", time: { created: stale } }, running("c1")])
  await compactRows(h, [completed("c1", first), { id: "u2", type: "user", text: "task", time: { created: recent } }, running("c2")])
  await h.controller.onDeleted("s")
  const fresh = harness({}, h.storage)
  const hits = await fresh.controller.recall("fresh", { query: "gauge needle", layer: "full" })
  assert.match(hits, /- recall id=P2 page 1 \(graduated session note, s, 0s ago\)/, "the recent note outranks the equal term match")
  assert.match(hits, /- recall id=P1 page 1 \(graduated session note, s, /, "the stale note still matches, just below")
  assert.ok(hits.indexOf("recall id=P2") < hits.indexOf("recall id=P1"), "recency ordering is strict")
})

test("subagent sessions never graduate their notes into the project archive", async () => {
  const sub = harness()
  sub.state.info = { model, time: { busy: 1 }, parentID: "parent-session" }
  await compactRows(sub, [user("u1", "needle wording"), running("c1")])
  // The session is gone at deletion time: only the stashed flag can identify the subagent.
  sub.ctx.session.get = async () => { throw new Error("session deleted") }
  await sub.controller.onDeleted("s")
  assert.ok(![...sub.storage.values.keys()].some((key) => key.startsWith("projects/test/episodes/")), "a subagent's episodes never graduate")
  const parent = harness()
  await compactRows(parent, [user("u1", "needle wording"), running("c1")])
  parent.ctx.session.get = async () => { throw new Error("session deleted") }
  await parent.controller.onDeleted("s")
  assert.ok(parent.storage.values.has("projects/test/episodes/P1"), "persisted ownership survives the session disappearing")
})

test("graduation storage failures never block the deletion", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {})
  const h = harness()
  h.storage.fail = (key) => key.startsWith("projects/test/episodes/")
  await compactRows(h, [user("u1", "needle wording"), running("c1")])
  await h.controller.onDeleted("s")
  assert.ok(![...h.storage.values.keys()].some((key) => key.startsWith("sessions/s/")), "the session archive is cleared regardless")
  assert.ok(warnings.mock.calls.some((call) => String(call.arguments[0]).includes("graduate session notes")), "the failure is reported")
})

test("forks retain episode IDs and originals, branch independently, and survive parent deletion/reload", async () => {
  const h = harness()
  const first = await compactRows(h, [user("u1", "parent original uniqueparent"), running("c1")])
  const checkpoint = completed("c1", first)
  const sessions = new Map([["s", [checkpoint, user("future", "parent work after the fork boundary")]], ["child", [{ ...checkpoint, id: "copied-c1" }, user("child-u", "child-specific original")]]])
  const infos = new Map([["s", {}], ["child", { fork: { sessionID: "s", boundary: { type: "through", messageID: "c1" } } }]])
  h.ctx.session.context = async ({ sessionID }) => sessions.get(sessionID)
  h.ctx.session.get = async ({ sessionID }) => {
    if (!infos.has(sessionID)) throw new Error("parent deleted")
    return owned(infos.get(sessionID))
  }
  await h.controller.onFork("child")
  assert.equal((await createStore(h.storage, "child").getCheckpoint("copied-c1")).episode.id, "E1")
  assert.match(await h.controller.recall("child", { id: "E1" }), /parent original uniqueparent/)
  sessions.get("child").push(running("c2"))
  const second = event("child")
  await h.controller.onCompaction(second)
  assert.match(second.result.summary, /Older episodes and exact evidence/)
  sessions.set("child", [completed("c2", second.result)])
  assert.match(await h.controller.recall("child", { id: "E2" }), /child-specific original/)
  assert.match(await h.controller.recall("s", { id: "E2" }), /No matching/)
  await h.controller.onDeleted("s")
  sessions.delete("s")
  infos.delete("s")
  const reloaded = createController(h.ctx)
  assert.match(await reloaded.recall("child", { id: "E1" }), /parent original uniqueparent/)
  infos.set("grandchild", { fork: { sessionID: "child", boundary: { type: "through", messageID: "c2" } } })
  sessions.set("grandchild", sessions.get("child").map((row) => ({ ...row, id: `grandchild-${row.id}` })))
  await reloaded.onFork("grandchild")
  assert.match(await reloaded.recall("grandchild", { id: "E1" }), /parent original uniqueparent/)
  assert.match(await reloaded.recall("grandchild", { id: "E2" }), /child-specific original/)
})

test("ordinary subagents do not inherit archives and cyclic fork ancestry fails safely", async () => {
  const h = harness()
  const first = await compactRows(h, [user("u", "parent-only original"), running("cp")])
  h.state.rows = [completed("cp", first)]
  h.ctx.session.get = async ({ sessionID }) => owned(sessionID === "subagent" ? { parentID: "s" }
    : { fork: { sessionID: sessionID === "cycle-a" ? "cycle-b" : "cycle-a", boundary: { type: "through", messageID: "cp" } } })
  assert.match(await h.controller.recall("subagent", { id: "E1" }), /Recall gap/)
  const reloaded = createController(h.ctx)
  assert.match(await reloaded.recall("cycle-a", { id: "E1" }), /Cyclic fork ancestry/)
})

test("first use of an existing fork imports its inherited checkpoint without replacing newer native work", async () => {
  const h = harness()
  const first = await compactRows(h, [user("u", "inherited original"), running("parent-cp")])
  const parent = completed("parent-cp", first)
  const child = [{ ...parent, id: "copied-cp" }, user("child-u", "newer child work"), native("child-native", "child's own summary")]
  h.ctx.session.get = async ({ sessionID }) => owned(sessionID === "s" ? {} : { fork: { sessionID: "s", boundary: { type: "through", messageID: "parent-cp" } } })
  h.ctx.session.context = async ({ sessionID }) => sessionID === "s" ? [parent] : child
  assert.match(await h.controller.recall("existing-child", { id: "E1" }), /inherited original/)
  const store = createStore(h.storage, "existing-child")
  const adopted = await store.getCheckpoint("child-native")
  assert.equal(adopted.parent, "copied-cp")
  assert.equal(adopted.build, BUILD, "an adopted native cut names the build that adopted it")
  assert.equal(adopted.episode.id, "E2")
  assert.equal(adopted.episode.summary, "child's own summary")
  assert.match(String(h.storage.values.get("sessions/existing-child/model/warning") ?? ""), /without a nextdcp handoff/,
    "a native row the plugin never hooked reports the possible recall gap")
})

test("historical forks recover their boundary from the archive after the parent compacts again", async () => {
  const h = harness()
  const tool = { id: "a1", type: "assistant", content: [{ type: "tool", id: "old-call", name: "read",
    state: { status: "completed", input: { path: "original.ts" }, content: [{ type: "text", text: "original tool output" }] } }] }
  const first = await compactRows(h, [user("u1", "inherited original"), tool, running("c1")])
  const c1 = completed("c1", first)
  const second = await compactRows(h, [c1, user("u2", "parent future must not leak"), running("c2")])
  const sessions = new Map([["s", [completed("c2", second)]], ["child", [{ ...c1, id: "copied-c1" }]]])
  h.ctx.session.context = async ({ sessionID }) => sessions.get(sessionID)
  h.ctx.session.get = async ({ sessionID }) => owned(sessionID === "s" ? {} : {
    fork: { sessionID: "s", boundary: { type: "before", messageID: "u2" } },
  })
  await h.controller.onFork("child")
  assert.match(await h.controller.recall("child", { id: "E1" }), /inherited original/)
  assert.match(await h.controller.recall("child", { id: "old-call" }), /original tool output/)
  assert.match(await h.controller.recall("child", { query: "future" }), /No matching/)
  sessions.get("child").push(user("new", "child work"), running("child-cp"))
  const item = event("child")
  await h.controller.onCompaction(item)
  assert.match(item.result.summary, /Older episodes and exact evidence/)
  sessions.set("child", [completed("child-cp", item.result)])
  await h.controller.onDeleted("s")
  sessions.delete("s")
  assert.match(await createController(h.ctx).recall("child", { id: "E1" }), /inherited original/)
})

test("an inheritance or context failure does not hide a locally archived call", async () => {
  const h = harness()
  await h.store.saveCall({ id: "local-call", name: "read", input: {}, result: { type: "text", value: "safe local original" } })
  h.state.info = { fork: { sessionID: "missing-parent", boundary: { type: "through", messageID: "missing" } } }
  assert.match(await h.controller.recall("s", { id: "local-call" }), /safe local original/)
  h.ctx.session.context = async () => { throw new Error("context unavailable") }
  assert.match(await h.controller.recall("s", { id: "local-call" }), /safe local original/)
})

test("forking a checkpoint hidden by a revert does not require a later compaction", async () => {
  const h = harness()
  const first = await compactRows(h, [user("u1", "REVERTED_CHECKPOINT_ORIGINAL"), {
    id: "a1", type: "assistant", content: [{ type: "tool", id: "reverted-call", name: "read", state: {
      status: "completed", input: { path: "original" }, content: [{ type: "text", text: "REVERTED_CALL_ORIGINAL" }],
    } }],
  }, running("c1")])
  // No later cut has saved the completed native row before the host reverts.
  assert.equal(await h.store.getRow("c1"), undefined)
  h.state.rows = [user("new-branch", "unrelated branch after revert")]
  const childRows = [completed("copied-c1", first)]
  h.ctx.session.context = async ({ sessionID }) => sessionID === "child" ? childRows : h.state.rows
  h.ctx.session.get = async ({ sessionID }) => owned(sessionID === "child" ? { fork: { sessionID: "s", boundary: { type: "through", messageID: "c1" } } } : {})
  await h.controller.onFork("child")
  assert.match(await h.controller.recall("child", { id: "E1" }), /REVERTED_CHECKPOINT_ORIGINAL/)
  assert.match(await h.controller.recall("child", { id: "reverted-call" }), /REVERTED_CALL_ORIGINAL/)
})

test("native media survives archived recall, transcript caching, and the installed tool result", async () => {
  const h = harness()
  const media = { type: "file", uri: "data:image/png;base64,AAAA", mime: "image/png", name: "tool.png" }
  const first = await compactRows(h, [{ ...user("u", "image question"), files: [{ mime: "application/pdf", name: "user.pdf", data: "BBBB", source: { type: "inline" } }] },
    { id: "a", type: "assistant", content: [{ type: "tool", id: "media-call", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: "image result" }, media] } }] }, running("cp")])
  h.state.rows = [completed("cp", first)]
  const call = await h.controller.recall("s", { id: "media-call" })
  assert.deepEqual(call.slice(1), [media])
  const episode = await h.controller.recall("s", { id: "E1", layer: "full" })
  assert.deepEqual(episode.slice(1).map((part) => part.mime), ["application/pdf", "image/png"])
  assert.doesNotMatch(episode[0].text, /base64|AAAA|BBBB/)
  assert.deepEqual(await h.controller.recall("s", { id: "E1", layer: "full" }), episode, "cache retains native attachments")
  const cleanup = await setup(h.ctx)
  try {
    assert.deepEqual((await h.state.tool.execute({ id: "media-call" }, { sessionID: "s" })).content, call)
  } finally { cleanup() }
})

test("failure to write the pending boundary falls back natively with a gap", async () => {
  const h = harness()
  h.state.rows = [user("u1", "important original"), running("c1")]
  h.storage.fail = (key) => key.endsWith("/pending/c1")
  const first = event()
  await h.controller.onCompaction(first)
  assert.equal(first.result, undefined)
  assert.equal(h.state.prompts.length, 0)
  h.storage.fail = () => false
  h.state.rows = [native("c1"), user("u2", "later work"), running("c2")]
  const second = event()
  await h.controller.onCompaction(second)
  assert.match(second.result.summary, /Some original history was not archived/)
  assert.match(second.result.summary, /Older episodes and exact evidence/)
  const adopted = await h.store.getCheckpoint("c1")
  assert.equal(adopted.parent, null)
  assert.equal(adopted.episode.gap, true)
  assert.deepEqual(adopted.episode.rowIDs, ["u1"])
  h.state.rows = [completed("c2", second.result)]
  assert.match(await h.controller.recall("s", { id: "E1" }), /recall gap/)
})

test("a failed archive item records a gap but does not block the custom episode", async () => {
  const h = harness()
  h.state.rows = [user("u1", "cannot archive"), user("u2", "retained original"), running("c1")]
  h.storage.fail = (key) => key.endsWith("/rows/u1")
  const compact = event()
  await h.controller.onCompaction(compact)
  assert.match(compact.result.summary, /Some original history was not archived/)
  assert.equal(h.state.prompts.length, 1)
  assert.ok(h.state.prompts[0].startsWith(WORKING_PROMPT))
  assert.equal((await h.store.getPending("c1")).archived, false)
  assert.equal((await h.store.getCheckpoint("c1")).episode.gap, true)
  h.storage.fail = () => false
  h.state.rows = [completed("c1", compact.result)]
  const recalled = await h.controller.recall("s", { id: "E1" })
  assert.match(recalled, /Unavailable archived row; recall gap/)
  assert.match(recalled, /retained original/)
})

test("model failure leaves the native fallback fully archived and preserves the previous branch", async () => {
  const h = harness()
  h.state.rows = [user("u1", "archived first"), running("c1")]
  h.state.failGenerate = true
  const first = event()
  await h.controller.onCompaction(first)
  assert.equal(first.result, undefined)
  assert.equal((await h.store.getPending("c1")).archived, true)
  h.state.failGenerate = false
  h.state.rows = [native("c1"), user("u2", "next"), running("c2")]
  const second = event()
  await h.controller.onCompaction(second)
  assert.match(second.result.summary, /Current working state/)
  assert.doesNotMatch(second.result.summary, /Native fallback summary/)
  assert.doesNotMatch(second.result.summary, /recall gap/)
  assert.equal((await h.store.getCheckpoint("c1")).episode.gap, undefined)
})

test("an empty handoff leaves native compaction in control and keeps the archive", async () => {
  const h = harness()
  h.state.rows = [user("u1", "important context"), { id: "a1", type: "assistant", content: [
    { type: "tool", id: "tool-1", name: "read", state: { status: "completed", input: { path: "file.ts" }, content: [{ type: "text", text: "original output" }] } },
  ] }, running("c1")]
  h.ctx.session.generate = async () => ({ text: "  \n" })
  const compact = event()
  await h.controller.onCompaction(compact)
  assert.equal(compact.result, undefined)
  assert.equal((await h.store.getPending("c1")).archived, true)
  assert.equal(JSON.parse(await h.store.getRow("u1")).text, "important context")
  assert.equal((await h.store.getCall("tool-1")).result.value, "original output")
  assert.equal(await h.store.getCheckpoint("c1"), undefined)
})

test("revert follows only the active working-state chain; old evidence remains retrievable", async () => {
  const h = harness()
  const compact = async (rows) => { h.state.rows = rows; const item = event(); await h.controller.onCompaction(item); assert.ok(item.result); return item.result }
  const first = await compact([user("u1", "firstbranchneedle"), running("c1")])
  const c1 = completed("c1", first)
  const second = await compact([c1, user("u2", "abandonedbranchneedle"), running("c2")])
  assert.match(second.summary, /Older episodes and exact evidence/)
  const c2 = completed("c2", second)
  h.state.rows = [c2]
  assert.match(await h.controller.recall("s", { id: "E1" }), /firstbranchneedle/)
  assert.match(await h.controller.recall("s", { id: "E2" }), /abandonedbranchneedle/)

  const third = await compact([c1, user("u3", "activebranchneedle"), running("c3")])
  assert.doesNotMatch(third.summary, /E2/)
  assert.equal((await h.store.getCheckpoint("c3")).parent, "c1")
  h.state.rows = [completed("c3", third)]
  assert.match(await h.controller.recall("s", { query: "abandonedbranchneedle" }), /No matching snippets/)
  assert.match(await h.controller.recall("s", { id: "E2" }), /No matching episode/)
  assert.match(await h.controller.recall("s", { query: "activebranchneedle" }), /recall id=E3 page 1/)
})

const cheap = { providerID: "memory-provider", id: "cheap/model", variant: "light" }
function addCheap(h) {
  h.state.models.push({ ...cheap, name: "Cheap", enabled: true, capabilities: { input: ["text"], output: ["text"] }, variants: [{ id: "light" }], limit: { context: 200_000, output: 8_192 } })
}
const errorContext = { error: (code, message) => ({ code, message }) }
async function saveModel(h, preference, sessionID = "s") {
  await h.controller.registerModels()
  return h.state.rpc.set({ sessionID, preference }, errorContext)
}

test("an untitled handoff is named by its opening line, without a repair", async () => {
  const h = harness()
  h.state.queue = [{ ...h.state.handoff, archive: "no title line" }]
  const result = await compactRows(h, [user("u1", "some words"), running("c1")])
  assert.equal(h.state.prompts.length, 1, "a missing Title line is not a failure")
  assert.doesNotMatch(result.summary, /Conclusions of the last cut/, "a one-line note is all title: no conclusions ride with the state")
  assert.equal((await h.store.getCheckpoint("c1")).episode.summary, "Title: no title line")
})

test("an invalid handoff is repaired once by the main model, carrying the exact failure", async () => {
  const h = harness()
  const valid = h.state.handoff
  h.state.queue = [{ ...valid, working: { ...valid.working, state: "not a list" } }, { ...valid, archive: "Title: Repaired\nfixed note" }]
  const result = await compactRows(h, [user("u1", "some words"), running("c1")])
  assert.match(result.summary, /Conclusions of the last cut \(E1\):\nfixed note/)
  assert.equal(h.state.prompts.length, 2)
  assert.doesNotMatch(h.state.prompts[0], /previous attempt failed/)
  assert.match(h.state.prompts.at(-1), /previous attempt failed: Handoff has an invalid handoff schema: state must be a string list/)
})

test("a separate compaction model's drifted handoff falls back to the main model with the exact failure", async () => {
  const h = harness()
  addCheap(h)
  await saveModel(h, { mode: "specific", model: cheap })
  h.state.queue = [{ ...h.state.handoff, archive: "Title: 修复标签\n中文笔记。" }]
  const result = await compactRows(h, [user("u1", "english words"), running("c1")])
  assert.match(result.summary, /Conclusions of the last cut \(E1\):\nWork: preserve the exact request\./)
  assert.equal(h.state.stateless.length, 1)
  assert.equal(h.state.prompts.length, 1)
  assert.match(h.state.prompts[0], /previous attempt failed: Write the note and the working state in English; quotes stay verbatim — put a term that is not English in backticks \(not in English: the note\)\. Produce a complete valid replacement/)
  assert.ok(h.state.warnings.some((item) => String(item.data?.message ?? "").includes("Cannot produce a handoff")))
})

test("a cut a stateless model generated names that model in the row and on the record; an inline or main-authored cut names none", async () => {
  const label = "memory-provider/cheap/model#light"
  const stateless = harness()
  addCheap(stateless)
  await saveModel(stateless, { mode: "specific", model: cheap })
  const generated = await compactRows(stateless, [user("u1", "some words"), running("c1")])
  assert.deepEqual(generated.metadata, { keepID: null, nextdcp: { version: 2, build: BUILD, author: "compactor", model: label } })
  assert.equal((await stateless.store.getCheckpoint("c1")).generator, label)
  const inline = await compactRows(harness(), [user("u1", "some words"), running("c1")])
  assert.deepEqual(inline.metadata, { keepID: null, nextdcp: { version: 2, build: BUILD, author: "compactor" } })
  const authored = harness({ idle: false, budget: false })
  authored.state.rows = [user("u1", "some words")]
  assert.match((await publishCheckpoint(authored, edit({ objective: "Continue current work" }))).output, /Prepared:/)
  const main = await compactRows(authored, [...authored.state.rows, running("c1")])
  assert.deepEqual(main.metadata, { keepID: null, nextdcp: { version: 2, build: BUILD, author: "main" } })
  assert.equal((await authored.store.getCheckpoint("c1")).generator, undefined)
})

test("a CJK-writing user's task continues in English through generated and main-authored checkpoints, its reply language carried, with no new user row", async () => {
  const h = harness()
  h.state.handoff = { archive: "Title: Fix the history\nInvestigated the polluted conversation layer.", working: {
    objective: "Investigate and fix the polluted conversation layer", replyLanguage: "简体中文", constraints: [], state: ["The defect is reproduced"], next: ["Continue testing"], references: [],
  }, retiredConstraints: [] }
  const first = await compactRows(h, [user("u1", "请调查并修复对话层污染问题。"), running("c1")])
  assert.match(first.summary, /\nObjective \(omit to carry\): Investigate and fix the polluted conversation layer\nReply language: 简体中文 — reply and query recall in it\n/)
  assert.equal((await h.store.getCheckpoint("c1")).working.replyLanguage, "简体中文", "a generated handoff fills the reply language from unset")
  h.state.handoff = { archive: "Title: Verify the fix\nContinued verifying.", working: {}, retiredConstraints: [] }
  const second = await compactRows(h, [completed("c1", first), assistant("a2", "继续验证修复结果。"), running("c2")])
  assert.match(second.summary, /Reply language: 简体中文 — reply and query recall in it/, "carried when the handoff omits it")
  assert.equal(h.state.prompts.length, 2, "an English handoff succeeds on its first attempt")
  h.state.rows = [completed("c2", second), assistant("a3", "测试已通过。")]
  const input = { archive: "Title: Tests pass\nAll tests pass.", working: { next: ["Commit the fix"] } }
  assert.match((await publishCheckpoint(h, input)).output, /Prepared:/)
  h.state.rows.push(running("c3"))
  const cut = event()
  await h.controller.onCompaction(cut)
  assert.equal(cut.result?.metadata.nextdcp.author, "main")
  assert.match(cut.result.summary, /Next:\n- Commit the fix\n/)
  assert.equal(h.state.prompts.length, 2, "revalidation of a main-authored continuation needs no generation")
})

test("a CJK native summary and a CJK user message alike anchor no language: both authors' checkpoints are English, with no retry and no fallback", async (t) => {
  t.mock.method(console, "warn", () => {})
  const handoff = { archive: "Title: Verify the fix\nContinued verifying.", working: {
    objective: "Investigate and fix the polluted conversation layer", replyLanguage: "简体中文", constraints: [], state: ["The defect is reproduced"], next: ["Continue testing"], references: [],
  }, retiredConstraints: [] }
  for (const author of ["compactor", "main"]) {
    const h = harness()
    h.state.handoff = handoff
    const cjk = user("u0", "请调查并修复对话层污染问题。")
    await h.store.archiveRows([cjk])
    h.state.rows = [cjk, native("prior", "调查并修复了对话层污染问题。"), assistant("a1", "继续验证修复结果。")]
    if (author === "main") assert.match((await publishCheckpoint(h, { archive: handoff.archive, working: handoff.working })).output, /Prepared:/)
    h.state.rows.push(running("c1"))
    const cut = event()
    await h.controller.onCompaction(cut)
    assert.equal(cut.result?.metadata.nextdcp.author, author)
    assert.match(cut.result.summary, /\nObjective \(omit to carry\): Investigate and fix the polluted conversation layer\nReply language: 简体中文/)
    assert.equal(h.state.prompts.length, author === "main" ? 0 : 1, "no retry, no fallback")
  }
})

test("a note not in English is repaired once, then reduced to its episode name — never native", async () => {
  const h = harness()
  // The native row is adopted as E1, so the cut below allocates E2 and names it.
  h.state.rows = [native("prior", "调查并修复了对话层污染问题。"), assistant("a1", "继续验证修复结果。")]
  h.state.queue = [{ ...h.state.handoff, archive: "Title: 验证修复\n继续验证修复结果。" }, { ...h.state.handoff, archive: "标题：再次验证\n继续验证。" }]
  const result = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(h.state.prompts.length, 2, "one repair attempt, carrying the exact failure")
  assert.match(h.state.prompts[1], /previous attempt failed: Write the note and the working state in English; quotes stay verbatim — put a term that is not English in backticks \(not in English: the note\)\. Produce a complete valid replacement/)
  assert.equal(result.metadata.nextdcp.author, "compactor")
  assert.deepEqual((await h.store.getCheckpoint("c1")).episode.summary, "Title: E2", "the drifting note is reduced to the episode's name")
  assert.match(stateOf(result.summary), /Older episodes and exact evidence: recall id=catalog; search: recall\(query\)\./)
  assert.doesNotMatch(stateOf(result.summary), /Conclusions of the last cut/, "a note reduced to the episode's name carries no conclusions")
  assert.doesNotMatch(result.summary, /验证修复|再次验证/)
  assert.match(result.summary, /\n\nLast cut: The archive note was not in English; it was reduced to "Title: E2"\.$/)
  assert.match(await h.storage.get("sessions/s/model/warning"), /accepted the shortest valid handoff rather than falling back to unbounded native compaction; its archive note was reduced to "Title: E2" \(/)
})

test("a main-authored note or prose not in English is refused by name, whatever the user wrote, and {} still generates", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "请继续。")]
  const refusal = (fields) => new RegExp(`^Not admitted: Write the note and the working state in English; quotes stay verbatim — put a term that is not English in backticks \\(not in English: ${fields}\\)\\. Nothing of this edit was kept: send it whole again\\.$`)
  const cjk = { archive: "Title: 验证修复\n继续验证修复结果。", working: { ...h.state.handoff.working, objective: "调查并修复对话层污染问题" } }
  assert.match((await publishCheckpoint(h, cjk, false, { ...toolContext, messageID: "cjk", id: "cjk-cut" })).output, refusal("the note, objective"))
  assert.match((await publishCheckpoint(h, { ...cjk, archive: "标题：验证修复\n继续验证修复结果。" }, false, { ...toolContext, messageID: "titled", id: "titled-cut" })).output, refusal("the note, objective"))
  const state = { archive: "Title: Verify by hand\nVerified the fix.", working: { ...h.state.handoff.working, state: ["已验证问题"] } }
  assert.match((await publishCheckpoint(h, state, false, { ...toolContext, messageID: "state", id: "state-cut" })).output, refusal("state"), "an English note with prose not in English names the field alone")
  assert.equal(await h.storage.get("sessions/s/model/warning"), undefined, "a refusal is the tool result, never a warning")
  assert.match((await h.controller.checkpointNow({}, toolContext)), /^Prepared:/, "nothing was staged by a refused edit")
})

test("prose not in English is repaired once like a note; then the note is dropped, the prose fields are kept and named, and a lost rule has the repair first", async () => {
  const h = harness()
  const cjk = { ...h.state.handoff, working: { ...h.state.handoff.working, state: ["已验证问题"], next: ["继续测试"] } }
  h.state.queue = [cjk, cjk]
  const result = await compactRows(h, [user("u1", "words"), running("c1")])
  assert.equal(h.state.prompts.length, 2, "one repair, carrying the exact failure")
  assert.match(h.state.prompts[1], /previous attempt failed: Write the note and the working state in English; quotes stay verbatim — put a term that is not English in backticks \(not in English: state, next\)\. Produce a complete valid replacement/)
  assert.match(result.summary, /State:\n- 已验证问题\n\nNext:\n- 继续测试\n/, "prose not in English is kept, never dropped")
  assert.match(result.summary, /Last cut: (.* )?Sent not in English and kept: state, next — rewrite in English at the next edit; quotes stay verbatim\./)
  assert.equal((await h.store.getCheckpoint("c1")).note, "Sent not in English and kept: state, next — rewrite in English at the next edit; quotes stay verbatim.")
  // A lost rule and a note not in English: the one repair goes to the rule.
  const both = harness()
  const lost = { ...h.state.handoff, archive: "Title: 验证修复\n继续验证修复结果。", working: { ...h.state.handoff.working, constraints: [{ rule: "Never deploy on Fridays.", quote: "never deploy on fridays" }] } }
  both.state.queue = [lost, { ...both.state.handoff, archive: "Title: 验证修复\n继续验证修复结果。" }]
  const ranked = await compactRows(both, [user("u1", "words"), running("c1")])
  assert.match(both.state.prompts[1], /previous attempt failed: the handoff dropped 1 proposed constraint that no user message proves and no standing rule repeats: constraint "Never deploy on Fridays\."/)
  assert.equal((await both.store.getCheckpoint("c1")).episode.summary, "Title: E1", "the repair proved the rule; the note it wrote again is dropped at the cut")
  assert.doesNotMatch(ranked.summary, /验证修复|继续验证/)
})

test("a generated handoff cannot change the reply language: the standing one is kept and the other is proposed in the cut's note", async () => {
  const h = harness()
  const handoff = (replyLanguage) => ({ ...h.state.handoff, working: { ...h.state.handoff.working, replyLanguage } })
  h.state.queue = [handoff("简体中文")]
  const first = await compactRows(h, [user("u1", "words"), running("c1")])
  assert.match(first.summary, /Reply language: 简体中文/)
  h.state.queue = [handoff("日本語")]
  const second = await compactRows(h, [completed("c1", first), assistant("a2", "继续。"), running("c2")])
  assert.match(second.summary, /Reply language: 简体中文 — reply and query recall in it/)
  assert.match(second.summary, /Last cut: (.* )?Reply language kept; the compactor proposed: "日本語" — stage an edit if the user changed it\./)
})

test("an over-budget handoff commits the shortest valid artifact with a warning instead of native fallback", async () => {
  const probe = harness()
  const measured = measureWorking(probe.state.handoff.working, "").size
  const h = harness({ memory: { budget: measured - 2 } })
  await h.controller.registerModels()
  h.state.queue = [
    h.state.handoff,
    { ...h.state.handoff, working: { ...h.state.handoff.working, state: [...h.state.handoff.working.state, "x".repeat(400)] } },
  ]
  const result = await compactRows(h, [user("u1", "words"), running("c1")])
  assert.match(result.summary, /Continue current work/)
  assert.doesNotMatch(result.summary, /x{20}/, "the shorter first attempt beats the padded repair")
  assert.equal(h.state.prompts.length, 2, "attempt 0 is strict; the repair carries the exact overage")
  assert.match(h.state.prompts[1], /previous attempt failed: Working state exceeds its budget/)
  // The state that stands is over the ceiling — accepted as the least defective handoff — and the next
  // context is told so, the note counted apart and under on its own, with what to cut: the finding is
  // for the next edit, which alone can bring it back under.
  assert.match(result.summary, new RegExp(`Last cut: The working state is ~${measured} tokens, ~2 over the ${measured - 2} ceiling, the archive note ~\\d+ counted apart: cut at least ~2, more rather than less(?:; heaviest: [^.]+)?\\.`))
  assert.ok(h.state.warnings.some((item) => String(item.data?.message ?? "").includes("accepted the shortest valid handoff")))
})

test("rules heavier than the ceiling beside a fitting generated state land whole, the user told; an author's own overflow names its sections only", async () => {
  const rules = Array.from({ length: 20 }, (_, at) => `Release step ${at + 1} stays in the checklist, with the reason it exists and the name of its owner.`)
  const asRules = () => rules.map((rule) => ({ rule, quote: rule }))
  const generated = (h, state) => [
    { ...h.state.handoff, working: { ...h.state.handoff.working, constraints: asRules(), state } },
    { ...h.state.handoff, working: { ...h.state.handoff.working, constraints: asRules(), state: ["Short."] } },
  ]
  {
    const h = harness({ memory: { budget: 400 } })
    await h.controller.registerModels()
    // Twenty rules render ~500 tokens: alone over a 400 ceiling, and no author's to cut — so they are counted apart.
    // The state ~150 fits the author's ceiling, the first attempt lands, and the rules ride whole.
    h.state.rows = [user("u1", rules.join(" ")), running("c1")]
    h.state.queue = generated(h, [`${"verified state ".repeat(40)}END`])
    const result = await compactRows(h, h.state.rows)
    assert.match(result.summary, /Release step 12/, "the rules ride whole")
    assert.doesNotMatch(result.summary, /Short\./, "the first attempt lands: nothing to repair")
    assert.equal(h.state.prompts.length, 1, "the author's content fits; the rules are no overflow")
    assert.match(h.state.prompts[0], /; ceiling: 400 for the working state you write, headings and references included, and the same 400 for the archive note on its own; the kept rules are counted apart and kept whole\.\nCompaction context/, "the prompt draws the ceiling where the measure does")
    const weight = measureWorking({ ...h.state.handoff.working, constraints: asRules() }, "").rules
    assert.match(result.summary, new RegExp(`\\n\\nLast cut: The kept rules alone are ~${weight} tokens, over the 400 ceiling, and ride whole: ${RULE_LEVERS}\\.$`),
      "the finding rides into the next context: the cut lands, and the levers are the two that exist")
    assert.ok(h.state.warnings.some((item) => /Your kept rules alone are ~\d+ tokens, over the working state's 400-token ceiling; they ride every cut whole\. Withdraw the ones you no longer hold to retire them\./.test(String(item.data?.message ?? ""))),
      "only the user's words retire a rule: the warning row is the one line they read")
  }
  {
    // The author's own overflow: the repair names its sections, never the rules, and no lever the author lacks.
    const h = harness({ memory: { budget: 400 } })
    await h.controller.registerModels()
    h.state.rows = [user("u1", rules.join(" ")), running("c1")]
    h.state.queue = generated(h, [`${"verified state ".repeat(200)}END`])
    const result = await compactRows(h, h.state.rows)
    assert.match(result.summary, /Short\./, "the repair stands")
  assert.match(result.summary, /Release step 20/, "the rules carried forward whole")
    assert.equal(h.state.prompts.length, 2, "the repair is the last attempt")
    assert.match(h.state.prompts[1], /previous attempt failed: Working state exceeds its budget \(your content ~\d+ > 400 estimated tokens, the kept rules and the archive note counted apart\): cut at least ~\d+, more rather than less; heaviest: state ~\d+ \(1 item\); active rules were not truncated\. Produce a complete valid replacement, not a patch/,
      "the overshoot on the author's own content and its heaviest section; the rules are neither a weight nor a lever here")
    const [, failure] = h.state.prompts[1].match(/previous attempt failed: (.+?)\. Produce a complete valid replacement/)
    assert.doesNotMatch(failure, /rules ~|replaces|retire only|re-sends the whole edit/, "no lever is named that the author lacks, and no reason that is not its own: a second failure is accepted, not refused")
  }
})

test("a shorter over-budget repair wins the same contest", async () => {
  const probe = harness()
  const measured = measureWorking(probe.state.handoff.working, "").size
  const h = harness({ memory: { budget: measured - 2 } })
  await h.controller.registerModels()
  h.state.queue = [
    { ...h.state.handoff, working: { ...h.state.handoff.working, state: [...h.state.handoff.working.state, "y".repeat(400)] } },
    { ...h.state.handoff, working: { ...h.state.handoff.working, state: [...h.state.handoff.working.state, "SHORTER-REPAIR-MARK"] } },
  ]
  const result = await compactRows(h, [user("u1", "words"), running("c1")])
  assert.match(result.summary, /SHORTER-REPAIR-MARK/, "the shorter repair beats the padded first attempt")
  assert.doesNotMatch(result.summary, /y{20}/)
  assert.ok(h.state.warnings.some((item) => String(item.data?.message ?? "").includes("accepted the shortest valid handoff")))
})

test("a compactor's handoff is judged on each document alone: an archive note over its ceiling spends the repair on the note's one failure, and over twice the shortest by both stands, the next context told of the note alone", async () => {
  const wide = (repeat) => `Title: Wide conclusions\n${"conclusion ".repeat(repeat)}`
  const weighed = (h, handoff) => measureWorking(handoff.working, "", false, episodeNote(handoff.archive).body)
  const warnings = (h) => h.state.warnings.map((item) => String(item.data?.message ?? ""))
  // The note alone over: the repair carries the note's failure — the state fits — and the repair stands.
  const h = harness({ memory: { budget: 400 } })
  await h.controller.registerModels()
  h.state.rows = [user("u1", "words"), running("c1")]
  const first = { ...h.state.handoff, archive: wide(200) }, second = { ...h.state.handoff, archive: "Title: Narrowed conclusions\nConclusions stay short." }
  assert.ok(weighed(h, first).note > 400 && weighed(h, first).size < 300, `the fixture: the note alone over the 400 ceiling (${JSON.stringify(weighed(h, first))})`)
  h.state.queue = [first, second]
  const result = await compactRows(h, h.state.rows)
  assert.equal(h.state.prompts.length, 2, "the one repair, carrying the note's failure")
  assert.match(h.state.prompts[1], new RegExp(`previous attempt failed: Archive note exceeds its ceiling \\(~\\d+ > 400 estimated tokens, counted apart from the working state\\): ${NOTE_LEVER.replace(/[.()"]/g, "\\$&")}; nothing was truncated\\. Produce a complete valid replacement`),
    "the note's lever is the repair: no state clause, for a state that fits")
  assert.match(result.summary, /Conclusions stay short\./, "the repair's note stands")
  assert.doesNotMatch(result.summary, /conclusion conclusion/, "the over-long note is not the one that stands")
  assert.equal((await h.store.getCheckpoint("c1")).episode.summary, second.archive)
  assert.doesNotMatch(result.summary, /Last cut:/, "in budget on both documents, nothing is said of size")

  // Over twice: the shorter by the two documents together stands — never the one with the smaller
  // state — accepted over the note's ceiling rather than falling back to native compaction, and
  // the next context reads the note's own distance and lever: the state is small, and gets no clause.
  const twice = harness({ memory: { budget: 400 } })
  await twice.controller.registerModels()
  twice.state.rows = [user("u1", "words"), running("c1")]
  const padded = { ...twice.state.handoff, working: { ...twice.state.handoff.working, state: ["x".repeat(400)] }, archive: wide(150) }
  const [wider, shorter] = [weighed(twice, first), weighed(twice, padded)]
  assert.ok(wider.note > 400 && shorter.note > 400 && wider.size < shorter.size && wider.size + wider.note > shorter.size + shorter.note && shorter.size * 4 < 400 * 3,
    `the fixture: both notes over, the padded one shorter by both together, its state out of the zone (${JSON.stringify([wider, shorter])})`)
  twice.state.queue = [first, padded]
  const over = await compactRows(twice, twice.state.rows)
  assert.equal((await twice.store.getCheckpoint("c1")).episode.summary, padded.archive.trim(), "the note that stands is the shorter one, over its ceiling as it is")
  assert.match(over.summary, /x{20}/, "with its state")
  assert.ok(warnings(twice).includes(`The archive note exceeded its ceiling (${shorter.note} > 400 estimated tokens, counted apart); accepted the shortest valid handoff rather than falling back to unbounded native compaction.`),
    `the note's part of the accepted-over warning, by its own weight: ${JSON.stringify(warnings(twice))}`)
  assert.match(over.summary, new RegExp(`\\n\\nLast cut: The working state is ~${shorter.size} tokens, the archive note ~${shorter.note} counted apart, ~${shorter.note - 400} over the 400 ceiling on its own: ${NOTE_LEVER.replace(/[.()"]/g, "\\$&")}(?:; heaviest: [^.]+)?\\.$`),
    "the note's distance and lever alone: a state out of the zone has no distance, and nothing of its own is over")
})

test("a handoff accepted over in both documents tells the next context of each in one line, the note riding the state's clause as in the refusal", async () => {
  const wide = (repeat) => `Title: Wide conclusions\n${"conclusion ".repeat(repeat)}`
  const weighed = (handoff) => measureWorking(handoff.working, "", false, episodeNote(handoff.archive).body)
  const h = harness({ memory: { budget: 400 } })
  await h.controller.registerModels()
  h.state.rows = [user("u1", "words"), running("c1")]
  const both = (mark, repeat) => ({ ...h.state.handoff, working: { ...h.state.handoff.working, state: [mark.repeat(2_400)] }, archive: wide(repeat) })
  const [first, second] = [both("y", 200), both("x", 150)]
  const [, shorter] = [weighed(first), weighed(second)]
  assert.ok(shorter.size > 400 && shorter.note > 400, `the fixture: the shorter is over on both (${JSON.stringify(shorter)})`)
  h.state.queue = [first, second]
  const result = await compactRows(h, h.state.rows)
  assert.match(result.summary, /x{400}/, "the shorter by both together stands")
  const state = shorter.sections.find((section) => section.name === "state")
  const said = h.state.warnings.map((item) => String(item.data?.message ?? ""))
  assert.ok(said.includes(`Working state exceeded its budget (${shorter.size} > 400 estimated tokens); The archive note exceeded its ceiling (${shorter.note} > 400 estimated tokens, counted apart); accepted the shortest valid handoff rather than falling back to unbounded native compaction.`),
    `each document's part: ${JSON.stringify(said)}`)
  assert.match(result.summary, new RegExp(`\\n\\nLast cut: The working state is ~${shorter.size} tokens, ~${shorter.size - 400} over the 400 ceiling, the archive note ~${shorter.note} counted apart, ~${shorter.note - 400} over the 400 ceiling on its own: cut at least ~${shorter.size - 400}, more rather than less, and the archive note to its 150-word target; heaviest: state ~${state.size} \\(1 item\\)\\.$`),
    "one colon: the state's clause carries the note to its target, and no second lever follows it")
})

test("a candidate over on the note alone is a defective one: an in-budget candidate stands over it, the shorter by neither document", async () => {
  const wide = (repeat) => `Title: Wide conclusions\n${"conclusion ".repeat(repeat)}`
  const h = harness()
  await h.controller.registerModels()
  h.state.rows = [user("u1", "words"), running("c1")]
  // The in-budget attempt is the longer by both together: a wide note of its own, in budget, beside its
  // state; the note-over attempt is the shorter, its note just across the ceiling.
  let repeat = 700
  while (measureWorking(h.state.handoff.working, "", false, episodeNote(`Title: Wide conclusions\n${"conclusion ".repeat(repeat)}`).body).note <= 2000) repeat += 5
  const inBudget = { ...h.state.handoff, archive: wide(200), working: { ...h.state.handoff.working, state: [`Fact ${"verified detail ".repeat(420)}`], constraints: [{ rule: "Never deploy on Fridays.", quote: "never deploy on fridays" }] } }
  const noteOver = { ...h.state.handoff, archive: `Title: Wide conclusions\n${"conclusion ".repeat(repeat)}` }
  const weigh = (handoff) => measureWorking(handoff.working, "", false, episodeNote(handoff.archive).body)
  const [fits, over] = [weigh(inBudget), weigh(noteOver)]
  assert.ok(fits.size <= 2000 && fits.note <= 2000 && over.note > 2000 && fits.size + fits.note > over.size + over.note,
    `the fixture: one in budget and longer, one over on the note and shorter (${JSON.stringify([fits.size, fits.note, over.size, over.note])})`)
  h.state.queue = [inBudget, noteOver]
  const result = await compactRows(h, h.state.rows)
  assert.match(result.summary, /verified detail verified detail/, "the in-budget candidate stands")
  assert.match(result.summary, /conclusion conclusion/, "with its own wide note, in budget")
  // The in-budget candidate's own note is 200 repeats: the note-over one's are past 700.
  assert.ok(!result.summary.includes("conclusion ".repeat(400)), "the shorter note-over candidate loses: the note that stands is the in-budget one")
  assert.match(h.state.prompts[1], /previous attempt failed: the handoff dropped 1 proposed constraint that no user message proves and no standing rule repeats: constraint "Never deploy on Fridays\."/, "the repair went to the rule, the one failure of a handoff in budget")
  const said = h.state.warnings.map((item) => String(item.data?.message ?? ""))
  assert.ok(said.includes("accepted the valid handoff in budget and in English over a shorter defective one rather than falling back to unbounded native compaction."), JSON.stringify(said))
  assert.ok(!said.some((text) => /exceeded its (budget|ceiling)/.test(text)), "the handoff that stands is in budget on both documents")
  assert.ok(said.some((text) => text.startsWith('The compactor\'s handoff dropped 1 proposed constraint: constraint "Never deploy on Fridays."')), "the rule the standing handoff dropped is said once")
  assert.doesNotMatch(stateOf(result.summary), /Never deploy on Fridays/, "an unproved rule is dropped from the state, never kept on trust")
  assert.match(result.summary, /Dropped at the cut: constraint "Never deploy on Fridays\." \(quote not found in a user message\)\.$/, "and named as dropped, in the cut's note")
})

test("a handoff that never validates falls back to native compaction", async () => {
  const h = harness()
  await h.controller.registerModels()
  const invalid = { ...h.state.handoff, working: { ...h.state.handoff.working, objective: "" } }
  h.state.queue = [invalid, { ...invalid, archive: "Title: Still invalid\nThe objective stays empty." }]
  h.state.rows = [user("u1", "words"), running("c1")]
  const item = event()
  await h.controller.onCompaction(item)
  assert.equal(item.result, undefined, "no valid handoff exists; native compaction stays in control")
  assert.equal(h.state.prompts.length, 2, "the repair also ran and failed validation")
  assert.match(h.state.prompts[1], /previous attempt failed: Handoff has an invalid handoff schema: objective must be text/)
  assert.ok(h.state.warnings.some((entry) => String(entry.data?.message ?? "").includes("Working-state compaction failed")))
  h.state.rows = [native("c1", "native fallback summary")]
  await h.controller.recall("s", { id: "catalog" })
  assert.ok(await h.store.getCheckpoint("c1"), "the plugin-driven fallback row is adopted with its reserved episode")
  assert.doesNotMatch(String(h.storage.values.get("sessions/s/model/warning") ?? ""), /without a nextdcp handoff/,
    "a fallback the plugin drove itself needs no adoption warning")
})

test("a committed handoff retires the stale fallback warning while history stays auditable", async () => {
  const h = harness()
  await h.storage.set("sessions/s/model/warning", "stale fallback warning")
  await h.storage.set("sessions/s/model/warnings", JSON.stringify([{ time: 1, message: "stale fallback warning" }]))
  assert.ok(await compactRows(h, [user("u1", "words"), running("c1")]), "the handoff commits")
  assert.equal(await h.storage.get("sessions/s/model/warning"), undefined, "the success path clears the current warning")
  assert.match(String(await h.storage.get("sessions/s/model/warnings")), /stale fallback warning/, "append-only history keeps the record")
})

test("specific model replaces working state in one request without changing the main model", async () => {
  const h = harness()
  addCheap(h)
  await saveModel(h, { mode: "specific", model: cheap })
  assert.equal(h.state.prompts.length + h.state.stateless.length, 0, "saving makes no model request")
  const first = await compactRows(h, [user("u1", "PRIVATE_FIRST exact constraint 853"), running("c1")])
  const second = await compactRows(h, [completed("c1", first), user("u2", "PRIVATE_SECOND"), running("c2")])
  assert.match(second.summary, /Older episodes and exact evidence/)
  assert.equal(h.state.stateless.length, 2)
  assert.equal(h.state.prompts.length, 0)
  for (const request of h.state.stateless) assert.deepEqual(request.model, cheap)
  assert.match(h.state.stateless[0].prompt, /PRIVATE_FIRST exact constraint 853/)
  assert.match(h.state.stateless[1].prompt, /"previous":\{"objective"[\s\S]*PRIVATE_SECOND/)
  assert.doesNotMatch(h.state.stateless[1].prompt, /PRIVATE_FIRST/)
  assert.deepEqual(h.state.info.model, model)
  assert.deepEqual((await h.state.rpc.get({ sessionID: "s" })).preference, { mode: "specific", model: cheap })
})

test("the selected model receives readable text only: no hidden reasoning or row metadata", async () => {
  const h = harness()
  addCheap(h)
  await saveModel(h, { mode: "specific", model: cheap })
  const rows = [
    user("u1", "VISIBLE_USER_TEXT needle"),
    { id: "a1", type: "assistant", model: { providerID: "provider", id: "model" }, providerMeta: "SECRET_PROVIDER_META", cost: { tokens: 12345 },
      content: [{ type: "reasoning", text: "SECRET_REASONING_TRACE" }, { type: "text", text: "VISIBLE_ASSISTANT_TEXT" }] },
    running("c1"),
  ]
  const result = await compactRows(h, rows)
  assert.match(result.summary, /Older episodes and exact evidence/)
  const prompt = h.state.stateless[0].prompt
  assert.match(prompt, /VISIBLE_USER_TEXT/)
  assert.match(prompt, /VISIBLE_ASSISTANT_TEXT/)
  assert.doesNotMatch(prompt, /SECRET_REASONING_TRACE/, "hidden reasoning is not sent as conversation content")
  assert.doesNotMatch(prompt, /SECRET_PROVIDER_META/, "provider metadata is not sent as conversation content")
  assert.doesNotMatch(prompt, /12345/, "transport fields do not ride along")
})

test("configured compaction model is honored and explicit main ignores it across reloads", async () => {
  const h = harness()
  addCheap(h)
  h.state.configured = cheap
  const first = await compactRows(h, [user("u1", "first"), running("c1")])
  assert.deepEqual(h.state.stateless[0].model, cheap)
  await saveModel(h, { mode: "main" })
  h.controller = createController(h.ctx)
  await compactRows(h, [completed("c1", first), user("u2", "second"), running("c2")])
  assert.equal(h.state.prompts.length, 1)
  assert.equal(h.state.stateless.length, 1, "following main requires no secondary merge request")
  await h.controller.registerModels()
  const snapshot = await h.state.rpc.get({ sessionID: "s" })
  assert.deepEqual(snapshot.configured, cheap)
  assert.deepEqual(snapshot.preference, { mode: "main" })
  assert.deepEqual((await h.state.rpc.get({ sessionID: "other" })).preference, { mode: "default" })
})

test("model selection is snapshotted for the entire compaction", async () => {
  const h = harness()
  addCheap(h)
  const first = await compactRows(h, [user("u1", "first"), running("c1")])
  await saveModel(h, { mode: "specific", model: cheap })
  const original = h.ctx.experimental.generate.text
  h.ctx.experimental.generate.text = async (input) => {
    await h.state.rpc.set({ sessionID: "s", preference: { mode: "main" } }, errorContext)
    return original(input)
  }
  const second = await compactRows(h, [completed("c1", first), user("u2", "second"), running("c2")])
  assert.equal(h.state.stateless.length, 1)
  for (const request of h.state.stateless) assert.deepEqual(request.model, cheap)
  await compactRows(h, [completed("c2", second), user("u3", "third"), running("c3")])
  assert.equal(h.state.prompts.length, 2, "the next compaction follows the newly saved policy")
  assert.equal(h.state.stateless.length, 1)
})

test("standing-constraint retirement uses new user evidence and persists across reloads", async () => {
  const h = harness()
  h.state.handoff.working.constraints = ["Preserve the exact request."]
  const first = await compactRows(h, [user("u1", "Preserve the exact request."), running("c1")])
  const constraint = h.state.handoff.working.constraints[0]
  h.state.handoff.working.constraints = []
  h.state.handoff.retiredConstraints = [{ constraint, messageID: "u2", quote: "Replace that request" }]
  const second = await compactRows(h, [completed("c1", first), user("u2", "Replace that request with the current task."), running("c2")])
  assert.ok(second)
  assert.equal(second.summary.includes(constraint), false)
  const saved = await h.store.getCheckpoint("c2")
  assert.deepEqual(saved.working.constraints, [])
  assert.deepEqual(saved.retiredConstraints, h.state.handoff.retiredConstraints)
  h.state.handoff.retiredConstraints = []
  h.controller = createController(h.ctx)
  const third = await compactRows(h, [completed("c2", second), user("u3", "Continue."), running("c3")])
  assert.ok(third)
  assert.deepEqual((await h.store.getCheckpoint("c3")).working.constraints, [])
})

test("unavailable, undersized, failed and empty models visibly fall back without truncation", async (t) => {
  t.mock.method(console, "warn", () => {})
  for (const mode of ["unavailable", "small", "input", "unknown", "failed", "empty"]) {
    const h = harness()
    addCheap(h)
    await saveModel(h, { mode: "specific", model: cheap })
    if (mode === "unavailable") h.state.models.pop()
    if (mode === "small") h.state.models.at(-1).limit.context = 100
    if (mode === "input") h.state.models.at(-1).limit.input = 100
    if (mode === "unknown") h.state.models.at(-1).limit.context = 0
    if (mode === "failed") h.ctx.experimental.generate.text = async () => { throw new Error("SECRET provider request") }
    if (mode === "empty") h.ctx.experimental.generate.text = async () => ({ text: "  " })
    const result = await compactRows(h, [user("u1", "END_MARKER never truncate"), running("c1")])
    assert.match(result.summary, /Older episodes and exact evidence/)
    assert.equal(h.state.prompts.length, 1)
    assert.ok(h.state.prompts[0].startsWith(WORKING_PROMPT))
    assert.equal(h.state.warnings.length, 1)
    assert.match(h.state.warnings[0].data.message, /using the main model[\s\S]*No transcript was truncated/)
    assert.doesNotMatch(h.state.warnings[0].data.message, /SECRET/)
    assert.match((await h.state.rpc.get({ sessionID: "s" })).warning, /main model/)
    h.state.rows = [completed("c1", result)]
    assert.match(await h.controller.recall("s", { id: "E1" }), /END_MARKER never truncate/)
  }
})

test("a missing experimental generate surface degrades to the main model with a clear warning", async (t) => {
  t.mock.method(console, "warn", () => {})
  const h = harness()
  addCheap(h)
  await saveModel(h, { mode: "specific", model: cheap })
  h.ctx.experimental = undefined
  h.controller = createController(h.ctx)
  await h.controller.registerModels()
  const result = await compactRows(h, [user("u1", "END_MARKER never truncate"), running("c1")])
  assert.match(result.summary, /Older episodes and exact evidence/)
  assert.equal(h.state.stateless.length, 0, "no stateless call was attempted")
  assert.equal(h.state.prompts.length, 1, "the main model produced the handoff")
  assert.match(h.state.warnings[0].data.message, /cannot run stateless generation in this OpenCode build\); using the main model[\s\S]*No transcript was truncated/)
})

test("attachments use native projection, never a lossy text-only summary", async (t) => {
  t.mock.method(console, "warn", () => {})
  const h = harness()
  addCheap(h)
  await saveModel(h, { mode: "specific", model: cheap })
  await compactRows(h, [{ ...user("u1", "Read this image"), files: [{ type: "file", mediaType: "image/png", url: "data:image/png;base64,AAAA" }] }, running("c1")])
  assert.equal(h.state.stateless.length, 0)
  assert.equal(h.state.prompts.length, 1)
  assert.ok(h.state.prompts[0].startsWith(WORKING_PROMPT))
  assert.match(h.state.warnings[0].data.message, /attachments/)
})

test("RPC rejects invalid selections and unavailable variants without changing durable state", async () => {
  const h = harness()
  addCheap(h)
  await saveModel(h, { mode: "specific", model: cheap })
  for (const preference of [{ mode: "bogus" }, { mode: "main", model: cheap }, { mode: "specific", model: { ...cheap, variant: "missing" } }]) {
    const result = await h.state.rpc.set({ sessionID: "s", preference }, errorContext)
    assert.equal(result.code, "invalid_selection")
    assert.deepEqual((await h.state.rpc.get({ sessionID: "s" })).preference, { mode: "specific", model: cheap })
  }
  h.storage.fail = (key) => key.endsWith("/model")
  await assert.rejects(h.state.rpc.set({ sessionID: "s", preference: { mode: "main" } }, errorContext), /storage/)
  assert.deepEqual((await h.state.rpc.get({ sessionID: "s" })).preference, { mode: "specific", model: cheap })
  assert.equal(h.state.stateless.length + h.state.prompts.length, 0)
})

test("model catalog exposes text variants only and policies are session-isolated across reloads", async () => {
  const h = harness()
  addCheap(h)
  await h.controller.registerModels()
  h.state.models.push({ ...h.state.models[0], id: "images", capabilities: { input: ["text"], output: ["image"] } })
  h.state.models.push({ ...h.state.models[0], id: "audio-only", capabilities: { input: ["audio"], output: ["text"] } })
  const view = await h.state.rpc.get({ sessionID: "s" })
  assert.ok(view.choices.some((choice) => choice.model.id === cheap.id && choice.model.variant === cheap.variant))
  assert.ok(view.choices.every((choice) => !["images", "audio-only"].includes(choice.model.id)))
  assert.deepEqual((await h.state.rpc.get({ sessionID: "other" })).preference, { mode: "default" })
  await h.state.rpc.set({ sessionID: "s", preference: { mode: "main" } })
  h.controller = createController(h.ctx)
  await h.controller.registerModels()
  assert.deepEqual((await h.state.rpc.get({ sessionID: "s" })).preference, { mode: "main" })
  assert.deepEqual((await h.state.rpc.get({ sessionID: "other" })).preference, { mode: "default" })
})

test("selected variants are honored and catalog failures do not leak provider errors", async () => {
  const h = harness()
  addCheap(h)
  await saveModel(h, { mode: "specific", model: cheap })
  const first = await compactRows(h, [user("u1", "first"), running("c1")])
  assert.deepEqual(h.state.stateless[0].model, cheap)
  h.ctx.model.list = async () => { throw new Error("SECRET_CREDENTIAL") }
  await compactRows(h, [completed("c1", first), user("u2", "second"), running("c2")])
  assert.match(h.state.warnings.at(-1).data.message, /catalog is unavailable/)
  assert.doesNotMatch(h.state.warnings.at(-1).data.message, /SECRET/)
})

test("100 checkpoints replace working state without a growing diary, directory, or merge request", async () => {
  const h = harness({ memory: { budget: 512 } })
  h.state.handoff.working.constraints = ["Preserve the exact request."]
  let previous, firstSize
  for (let i = 1; i <= 100; i++) {
    h.state.handoff.archive = `Title: Completed topic ${i}\narchivekeyword${i}.`
    h.state.handoff.working.state = [`currentfact${i}`]
    if (i > 1) h.state.handoff.working.constraints = [] // A careless omission must not erase the old constraint.
    const result = await compactRows(h, [...(previous ? [previous] : []), user(`u${i}`, `originaltopic${i}${i === 1 ? ". Preserve the exact request." : ""}`), running(`c${i}`)])
    assert.match(result.summary, /Preserve the exact request/)
    assert.match(result.summary, new RegExp(`currentfact${i}\\b`))
    assert.match(result.summary, new RegExp(`Conclusions of the last cut \\(E${i}\\):\\narchivekeyword${i}\\.`), "the last cut's conclusions ride with the state")
    assert.doesNotMatch(result.summary, /originaltopic/, "originals stay out of the working state")
    assert.deepEqual(result.summary.match(/archivekeyword\d+/g), [`archivekeyword${i}`], "older notes wait for recall")
    if (i > 1) assert.doesNotMatch(result.summary, new RegExp(`currentfact${i - 1}\\b`))
    assert.ok(Math.ceil(result.summary.length / 4) <= 512)
    // Baseline from the second episode on: only the episode id grows, by digits.
    if (i > 1) firstSize ??= result.summary.length
    if (firstSize !== undefined) assert.ok(result.summary.length <= firstSize + 24)
    previous = completed(`c${i}`, result)
    if (i % 10 === 0) h.controller = createController(h.ctx)
  }
  assert.equal(h.state.prompts.length, 100)
  assert.equal(h.state.stateless.length, 0)
  h.state.rows = [previous]
  assert.match(await h.controller.recall("s", { id: "E1" }), /originaltopic1/)
  assert.match(await h.controller.recall("s", { query: "archivekeyword1", layer: "full" }), /archive note, not original evidence/)
  assert.match(await h.controller.recall("s", { query: "originaltopic1" }), /originaltopic1/)
})

test("an over-budget or malformed handoff gets one repair, not another growing episode", async () => {
  for (const mode of ["malformed", "oversized"]) {
    const h = harness({ memory: { budget: 256 } })
    const original = h.ctx.session.generate
    h.ctx.session.generate = async (input) => {
      if (input.prompt.includes("The previous attempt")) return original(input)
      h.state.prompts.push(input.prompt)
      return { text: mode === "malformed" ? "not JSON" : JSON.stringify({ ...h.state.handoff, working: { ...h.state.handoff.working, state: ["very long ".repeat(2_000)] } }) }
    }
    const result = await compactRows(h, [user("u1", "important original"), running("c1")])
    assert.ok(Math.ceil(result.summary.length / 4) <= 256)
    assert.equal(h.state.prompts.length, 2)
    assert.equal(h.state.stateless.length, 0)
  }
})

test("unrepairable state overflow commits the shortest valid artifact visibly; a constraint's overflow is no author's — both commit whole, never truncating", async (t) => {
  t.mock.method(console, "warn", () => {})
  for (const field of ["state", "constraints"]) {
    const h = harness({ memory: { budget: 256 } })
    await h.controller.registerModels()
    h.state.handoff.working.constraints = ["Preserve the exact request."]
    const first = await compactRows(h, [user("u1", "first. Preserve the exact request."), running("c1")])
    const material = "essential long material ".repeat(1_000)
    h.state.handoff.working[field] = [material]
    h.state.rows = [completed("c1", first), user("u2", `original never discarded${field === "constraints" ? `\n${material}` : ""}`), running("c2")]
    const second = event()
    await h.controller.onCompaction(second)
    assert.ok(second.result?.summary.includes(material), "the whole state/constraint commits, never sliced to fit")
    const kept = (await h.store.getCheckpoint("c2")).working[field]
    // A standing rule is a record; the material is its text, pinned to the user's message.
    assert.ok(field === "constraints" ? kept.some((rule) => rule.rule === material) : kept.includes(material), "the durable record keeps it whole")
    assert.match(await h.store.getRow("u2"), /original never discarded/)
    // The state's overflow is the author's: the repair fails again and the full regeneration commits. The constraint's
    // is not — kept rules are counted apart — so the first attempt lands, and the user alone is told.
    if (field === "state") {
      assert.equal(h.state.prompts.length, 3, "first cut, failed repair, full regeneration")
      assert.match(h.state.warnings.at(-1).data.message, /accepted the shortest valid handoff/)
      assert.doesNotMatch(second.result.summary, /kept rules alone/, "a small rule block is no finding")
    } else {
      assert.equal(h.state.prompts.length, 2, "first cut, then one attempt: nothing of the author's is over")
      assert.match(second.result.summary, /\n\nLast cut: The kept rules alone are ~\d+ tokens, over the 256 ceiling, and ride whole: gather near-duplicates with replaces; retire only what the user withdrew, quoting their words\.$/,
        "the finding rides the next context; the cut lands")
      assert.match(h.state.warnings.at(-1).data.message, /Your kept rules alone are ~\d+ tokens, over the working state's 256-token ceiling; they ride every cut whole\. Withdraw the ones you no longer hold to retire them\./)
    }
    assert.deepEqual((await h.store.getCheckpoint("c1")).working.constraints, [stored("Preserve the exact request.")])
  }
})

test("a structured prior asks for only the changed fields; omitted fields carry forward and present fields replace", async () => {
  const h = harness()
  const first = await compactRows(h, [user("u1", "first task"), running("c1")])
  assert.ok(!h.state.prompts[0].includes('"previous":'), "the first cut has no structured prior")
  assert.match(h.state.prompts[0], /When Data\.previous is an object, working may hold only the changed fields/, "one prompt serves every cut")
  // Only a stateless compactor needs the prior state copied into its prompt.
  addCheap(h)
  await saveModel(h, { mode: "specific", model: cheap })
  h.state.queue = [{ archive: "Title: Patched episode\nSecond task completed.", working: { next: ["Run the release."] }, retiredConstraints: [] }]
  h.state.rows = [completed("c1", first), user("u2", "second task"), running("c2")]
  const second = event()
  await h.controller.onCompaction(second)
  assert.match(h.state.stateless.at(-1).prompt, /"previous":\{"objective":"Continue current work"/, "the second cut receives the prior state as data")
  assert.equal(h.state.stateless.length, 1, "a changed-fields handoff commits in one generation")
  const record = await h.store.getCheckpoint("c2")
  assert.deepEqual(record.working, { objective: "Continue current work", constraints: [], state: [], next: ["Run the release."], references: [] })
  assert.match(second.result.summary, /Run the release\./)
})

test("an invalid patch gets one full regeneration carrying its failure", async () => {
  const h = harness()
  const first = await compactRows(h, [user("u1", "first"), running("c1")])
  h.state.queue = [{ archive: "Title: Bad patch\nNo.", working: { objective: "" }, retiredConstraints: [] }]
  h.state.rows = [completed("c1", first), user("u2", "second"), running("c2")]
  const second = event()
  await h.controller.onCompaction(second)
  assert.equal(h.state.prompts.length, 3, "first cut, failed changed-fields handoff, full regeneration")
  assert.match(h.state.prompts.at(-1), /Produce a complete valid replacement, not a patch/, "the fallback asks for a full replacement")
  assert.match(h.state.prompts.at(-1), /The previous attempt failed:/, "the failure is not hidden from the retry")
  assert.equal((await h.store.getCheckpoint("c2")).working.objective, "Continue current work")
})

test("an over-budget patch merge falls back to full regeneration, which prunes it", async () => {
  const h = harness({ memory: { budget: 256 } })
  const first = await compactRows(h, [user("u1", "first"), running("c1")])
  h.state.queue = [{ archive: "Title: Swollen patch\nGrew the state.", working: { state: ["swollen ".repeat(200)] }, retiredConstraints: [] }]
  h.state.rows = [completed("c1", first), user("u2", "second"), running("c2")]
  const second = event()
  await h.controller.onCompaction(second)
  assert.equal(h.state.prompts.length, 3, "the patch is not a candidate; full regeneration commits instead")
  assert.deepEqual((await h.store.getCheckpoint("c2")).working.state, [])
  assert.ok(Math.ceil(second.result.summary.length / 4) <= 256)
})

// The fire-and-forget thermostat write lands after onCompaction returns; wait for it.
const awaitThermostat = async (h, cycles) => {
  for (let tick = 0; tick < 50; tick++) {
    const raw = h.storage.values.get("projects/test/thermostat")
    if (raw && Object.values(JSON.parse(raw)).some((entry) => entry.cycles >= cycles)) return JSON.parse(raw)
    await setImmediate()
  }
  return h.storage.values.has("projects/test/thermostat") ? JSON.parse(h.storage.values.get("projects/test/thermostat")) : undefined
}

test("the thermostat adapts the auto budget per model from committed-cut turn rates", async (t) => {
  t.mock.method(console, "warn", () => {})
  t.mock.method(console, "info", () => {})
  const h = harness()
  h.state.rows = [user("u0", "small warmup")]
  await h.controller.onContext(event()) // stamps the session's main model
  let previous
  for (let cut = 1; cut <= 5; cut++) {
    previous = await compactRows(h, cut === 1
      ? [user(`u${cut}`, "x".repeat(804)), assistant(`a${cut}`), running(`c${cut}`)]
      : [completed(`c${cut - 1}`, previous), user(`u${cut}`, "x".repeat(804)), assistant(`a${cut}`), running(`c${cut}`)])
  }
  assert.deepEqual(await awaitThermostat(h, 5), { "provider/model": { version: THERMOSTAT_VERSION, growth: 201, span: 1, cycles: 5, budget: 37_500 } },
    "five lean cycles: each cut steps the budget down to its floor")
  h.state.rows = [completed("c5", previous), user("big", "go"), ...Array.from({ length: 200 }, (_, at) => assistant(`step-${at}`, "y".repeat(800)))]
  const request = { ...event(), messages: projectHistory(h.state.rows).messages }
  await h.controller.onContext(request)
  await setImmediate()
  assert.equal(h.state.compact, 0, "the crossing arms the gate instead of compacting")
  assert.match(request.messages.at(-1)?.content?.[0]?.text ?? "", /safeguard 37500/, "the notice prints the adapted safeguard")
})

test("an explicit options.budget wins absolutely over the learned budget", async (t) => {
  t.mock.method(console, "warn", () => {})
  const h = harness({ idle: false, budget: 40 })
  h.state.rows = [user("u0", "small warmup")]
  await h.controller.onContext(event())
  const first = await compactRows(h, [user("u1", "task"), assistant("a1"), running("c1")])
  await h.controller.recall("s", { id: "catalog" })
  await compactRows(h, [completed("c1", first), user("u2", "task"), assistant("a2"), running("c2")])
  assert.deepEqual(await awaitThermostat(h, 2), { "provider/model": { version: THERMOSTAT_VERSION, growth: 1, span: 1, cycles: 2, budget: 37_500 } },
    "evidence still accumulates, even while the explicit budget triggers")
  h.state.rows = [user("u", "x".repeat(800))]
  const request = { ...event(), messages: projectHistory(h.state.rows).messages }
  await h.controller.onContext(request)
  await setImmediate()
  assert.match(request.messages.at(-1)?.content?.[0]?.text ?? "", /budget 40[^0]/, "the explicit budget triggers, never the learned one")
})

test("each committed cut folds its own turn rate, and subagent sessions never feed the loop", async (t) => {
  t.mock.method(console, "warn", () => {})
  const h = harness()
  h.state.rows = [user("u0", "small warmup")]
  await h.controller.onContext(event())
  await h.controller.recall("s", { id: "catalog" })
  const first = await compactRows(h, [user("u1", "task"), assistant("a1", "d".repeat(1_600)), running("c1")])
  await h.controller.recall("s", { id: "catalog" })
  await h.controller.recall("s", { id: "catalog" })
  const second = await compactRows(h, [completed("c1", first), user("u2", "task"), assistant("a2", "d".repeat(3_200)), running("c2")])
  await compactRows(h, [completed("c2", second), user("u3", "task"), assistant("a3", "d".repeat(2_000)), running("c3")])
  const rates = (await awaitThermostat(h, 3))["provider/model"]
  assert.deepEqual(rates, { version: THERMOSTAT_VERSION, growth: 551, span: 1, cycles: 3, budget: 37_500 },
    "each cycle folds its own rate: recalls between cuts never enter the law")
  const sub = harness()
  sub.state.info = { model, time: { busy: 1 }, parentID: "parent-session" }
  sub.state.rows = [user("u0", "small warmup")]
  await sub.controller.onContext(event())
  await sub.controller.recall("s", { id: "E1" })
  await compactRows(sub, [user("u1", "task"), assistant("a1"), running("c1")])
  await setImmediate()
  assert.equal(sub.storage.values.get("projects/test/thermostat"), undefined, "a subagent's cycles are never folded")
})

test("an unknown window disables the thermostat alongside the auto budget", async (t) => {
  t.mock.method(console, "warn", () => {})
  const h = harness()
  h.state.models = [{ ...model, enabled: true, capabilities: { input: ["text"], output: ["text"] }, variants: [], limit: {} }]
  h.state.rows = [user("u0", "small warmup")]
  await h.controller.onContext(event())
  await h.controller.recall("s", { id: "E1" })
  const result = await compactRows(h, [user("u1", "task"), running("c1")])
  assert.ok(result, "the cut itself is unaffected")
  await setImmediate()
  assert.equal(h.storage.values.get("projects/test/thermostat"), undefined, "nothing is learned without physics to clamp against")
})

test("thermostat storage failures never block a cut or the default budget", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {})
  const h = harness()
  h.storage.fail = (key) => key === "projects/test/thermostat"
  h.state.rows = [user("u0", "small warmup")]
  await h.controller.onContext(event())
  await h.controller.recall("s", { id: "E1" })
  const result = await compactRows(h, [user("u1", "task"), assistant("a1"), running("c1")])
  assert.ok(result, "the handoff commits regardless")
  assert.ok((await h.store.getCheckpoint("c1")).working, "the checkpoint persists")
  await setImmediate()
  assert.ok(warnings.mock.calls.some((call) => String(call.arguments[0]).includes("thermostat cycle for provider/model")), "the failure is reported")
  h.state.rows = [assistant("a", "x".repeat(260_000))]
  const request = { ...event(), messages: projectHistory(h.state.rows).messages }
  await h.controller.onContext(request)
  await setImmediate()
  assert.match(request.messages.at(-1)?.content?.[0]?.text ?? "", /safeguard 50000/, "the gate falls back to the small window's default")
})

test("a rate spike holds the round's cut automatically while physics still fits", async (t) => {
  t.mock.method(console, "warn", () => {})
  const h = harness({ budget: 40_000 })
  h.state.rows = [user("u0", "small warmup")]
  await h.controller.onContext(event())
  const seed = await compactRows(h, [user("u1", "x".repeat(804)), assistant("a1"), running("c1")])
  await h.controller.onCompactionFinished("s")
  await setImmediate() // the fire-and-forget cycle close must land before the spike build reads it
  h.state.rows = [completed("c1", seed), user("u2", "q".repeat(200_000)), assistant("a2", "d".repeat(2_000))]
  const request = { ...event(), messages: projectHistory(h.state.rows).messages }
  await h.controller.onContext(request)
  await setImmediate()
  assert.equal(h.state.compact, 0, "the spike hold replaces the gate for this build")
  assert.equal(request.messages.length, projectHistory(h.state.rows).messages.length, "no gate notice is appended")
  assert.deepEqual(await h.store.getGateStats(), { gates: 0, silent: 0, continued: 0, repaid: 0, spikeHeld: 1, checkpoints: 0, capacity: 0 })
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await setImmediate()
  assert.equal(h.state.compact, 0, "every later build of the held round is held too")
  await h.controller.onIdle("s")
  await setImmediate()
  assert.equal((await h.store.getGateStats()).spikeHeld, 1, "the held round writes no deferred marker")
  h.state.info = { model }
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await setImmediate()
  assert.equal(h.state.compact, 1, "a crossing with no live round cuts silently")
})

test("deferred admission is guarded, does not loop after compaction, and retries rejection", async () => {
  const h = harness({ idle: 1 })
  h.state.rows = [user("u1", "one long enough conversation")]
  h.state.info = {}
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await Promise.all([h.controller.onIdle("s"), h.controller.onIdle("s"), h.controller.onIdle("s")])
  await setImmediate()
  assert.equal(h.state.compact, 0, "successful turns do not request a summary")
  await Promise.all([h.controller.onPrompt(prompt()), h.controller.onPrompt(prompt()), h.controller.onPrompt(prompt())])
  assert.equal(h.state.compact, 1)
  h.controller.onCompactionFinished("s")
  await resume(h)
  assert.equal(h.state.compact, 1)
  h.state.rows = [native("c1")]
  await resume(h)
  assert.equal(h.state.compact, 1)
  h.state.rows.push(user("u2", "new work after compaction"))
  h.state.failAdmission = true
  await resume(h)
  assert.equal(h.state.compact, 2)
  h.state.failAdmission = false
  await resume(h)
  assert.equal(h.state.compact, 3)
})

test("a success clears a stale guard only when no compaction row is running", async () => {
  const h = harness({ idle: 1 })
  const first = user("u1", "first turn")
  h.state.rows = [first]
  await resume(h)
  assert.equal(h.state.compact, 1)
  h.state.rows = [first, running("busy"), user("u2", "more work during compaction")]
  await resume(h)
  assert.equal(h.state.compact, 1)
  h.state.rows = [first, user("u2", "more work after compaction stopped")]
  await resume(h)
  assert.equal(h.state.compact, 2)
})

test("a guard times out after three minutes and permits a retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const h = harness({ idle: 1 })
  h.state.rows = [user("u1", "work while compaction admission is stuck")]
  await resume(h)
  assert.equal(h.state.compact, 1)
  t.mock.timers.tick(3 * 60_000)
  await resume(h)
  assert.equal(h.state.compact, 2)
})

test("the retry marker expires even if a success already cleared the guard", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const h = harness({ idle: 1 })
  h.state.rows = [user("u1", "unchanged work")]
  await resume(h)
  assert.equal(h.state.compact, 1)
  await resume(h)
  assert.equal(h.state.compact, 1, "a duplicate success must not queue another request")
  t.mock.timers.tick(3 * 60_000)
  await resume(h)
  assert.equal(h.state.compact, 2)
})

test("a failed compaction blocks new requests for three minutes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const h = harness({ idle: 1 })
  h.state.rows = [user("u1", "work before a failing compaction")]
  await resume(h)
  assert.equal(h.state.compact, 1)
  h.controller.onCompactionFinished("s", true)
  await resume(h)
  assert.equal(h.state.compact, 1, "no retry storm after a failure")
  t.mock.timers.tick(3 * 60_000)
  await resume(h)
  assert.equal(h.state.compact, 2)
})

test("soft compaction waits for another prompt and its marker survives a controller reload", async () => {
  const h = harness({ idle: 1 })
  h.state.rows = [user("u1", "completed work with enough growth")]
  await idle(h)
  assert.equal(h.state.compact, 0)
  assert.deepEqual(await h.store.getDeferredCompaction(), { checkpoint: null, after: "u1", tokens: 8, threshold: 1 })
  await setImmediate()
  assert.equal(h.state.compact, 0, "leaving the conversation alone costs no summary call")
  h.controller = createController(h.ctx)
  await h.controller.onPrompt(prompt())
  assert.equal(h.state.compact, 1, "resume works without the old in-memory view")
})

const generationData = (prompt) => JSON.parse(prompt.slice(prompt.indexOf("Compaction context (data):\n") + "Compaction context (data):\n".length))

test("the queued message that resumes a marked session biases the working state", async () => {
  const h = harness({ idle: 1 })
  h.state.rows = [user("u1", "finished debugging runtime.ts")]
  await idle(h)
  await h.controller.onPrompt({ ...prompt(), prompt: { text: "  Now port the same fix to the TUI bundle.  ", files: [] } })
  assert.equal(h.state.compact, 1, "the marker is admitted before the queued message")
  h.state.rows = [user("u1", "finished debugging runtime.ts"), running("c1")]
  await h.controller.onCompaction(event())
  assert.equal(h.state.prompts.length, 1)
  const data = generationData(h.state.prompts[0])
  assert.equal(data.queued, "Now port the same fix to the TUI bundle.")
  assert.ok(!("users" in data), "user quotes are resolved by the validator, not a repeated source directory")
})

test("a hint is omitted without message text and capped when huge", async () => {
  const empty = harness({ idle: 1 })
  empty.state.rows = [user("u1", "resumed without words")]
  await idle(empty)
  await empty.controller.onPrompt({ ...prompt(), prompt: { text: "   ", files: [] } })
  empty.state.rows = [user("u1", "resumed without words"), running("c1")]
  await empty.controller.onCompaction(event())
  assert.ok(!("queued" in generationData(empty.state.prompts[0])))

  const capped = harness({ idle: 1 })
  capped.state.rows = [user("u1", "work before a huge queued message")]
  await idle(capped)
  await capped.controller.onPrompt({ ...prompt(), prompt: { text: "x".repeat(5_000), files: [] } })
  capped.state.rows = [user("u1", "work before a huge queued message"), running("c1")]
  await capped.controller.onCompaction(event())
  assert.equal(generationData(capped.state.prompts[0]).queued.length, 2_000)
})

test("the hint is consumed once and never appears on compactions without a queued resume", async () => {
  const h = harness({ idle: 1 })
  h.state.rows = [user("u1", "work before resuming")]
  await idle(h)
  await h.controller.onPrompt({ ...prompt(), prompt: { text: "keep the trace comparison live", files: [] } })
  h.state.rows = [user("u1", "work before resuming"), running("c1")]
  const first = event()
  await h.controller.onCompaction(first)
  assert.ok(first.result)
  assert.equal(generationData(h.state.prompts.at(-1)).queued, "keep the trace comparison live")

  h.state.rows = [completed("c1", first.result), user("u2", "later work without a marker"), running("c2")]
  await h.controller.onCompaction(event())
  assert.ok(!("queued" in generationData(h.state.prompts.at(-1))), "the hint is read once; later compactions see none")
})

test("a hint that never reached a generation dies with its round", async () => {
  const h = harness({ idle: 1 })
  h.state.rows = [user("u1", "work before a lost compaction")]
  await idle(h)
  await h.controller.onPrompt({ ...prompt(), prompt: { text: "keep the state diagram facts", files: [] } })
  h.controller.onRoundEnded("s")
  h.state.rows = [user("u1", "work before a lost compaction"), running("c1")]
  await h.controller.onCompaction(event())
  assert.ok(!("queued" in generationData(h.state.prompts.at(-1))), "an expired hint cannot leak into a later compaction")
})

test("the queued hint survives the one repair attempt", async () => {
  const h = harness({ idle: 1 })
  h.state.rows = [user("u1", "work before a queued resume")]
  await idle(h)
  await h.controller.onPrompt({ ...prompt(), prompt: { text: "keep the trace alignment live", files: [] } })
  h.state.rows = [user("u1", "work before a queued resume"), running("c1")]
  const original = h.ctx.session.generate
  h.ctx.session.generate = async (input) => {
    if (input.prompt.includes("The previous attempt")) return original(input)
    h.state.prompts.push(input.prompt)
    return { text: "not JSON" }
  }
  const item = event()
  await h.controller.onCompaction(item)
  assert.ok(item.result)
  assert.equal(h.state.prompts.length, 2, "exactly one repair attempt")
  for (const attempt of h.state.prompts) {
    assert.equal(generationData(attempt).queued, "keep the trace alignment live", "the repair retry keeps the hint")
  }
})

const continuation = (id) => ({ id, type: "assistant", content: [
  { type: "tool", id: `${id}-call`, name: "read", state: { status: "completed", input: { path: "x" }, content: [{ type: "text", text: "r" }] } },
] })
const finish = (id) => ({ id, type: "assistant", content: [{ type: "text", text: "All done." }] })

test("a staged checkpoint waits for the model's next action: tool work applies it, a final reply defers it", async () => {
  const applies = harness({ idle: 1 })
  applies.state.rows = [user("u1", "work behind a staged checkpoint")]
  const staged = await publishCheckpoint(applies, {}, false)
  assert.match(staged.output, /^Prepared:/)
  assert.equal(applies.state.compact, 0, "nothing is admitted or generated before the model's next action")
  applies.state.rows.push(continuation("step-next"))
  await applies.controller.onContext({ ...event(), messages: projectHistory(applies.state.rows).messages })
  await setImmediate()
  assert.equal(applies.state.compact, 1, "tool work continues the round: the staged cut applies at its boundary")

  const defers = harness({ idle: 1 })
  defers.state.rows = [user("u1", "finished work behind a staged checkpoint")]
  await publishCheckpoint(defers, {}, false)
  defers.state.rows.push(finish("step-final"))
  await idle(defers)
  assert.equal(defers.state.compact, 0, "a final reply's round end applies nothing")
  const marker = await defers.store.getDeferredCompaction()
  assert.equal(marker.threshold, 0, "the staged cut is queued unconditionally")
  assert.equal(marker.after, "step-final")
  await defers.controller.onPrompt({ ...prompt(), prompt: { text: "Now start the next task", files: [] } })
  assert.equal(defers.state.compact, 1, "the cut lands at the next prompt")
  defers.state.rows.push(running("c1"))
  await compactRows(defers, defers.state.rows)
  assert.equal(generationData(defers.state.prompts.at(-1)).queued, "Now start the next task", "steered by the user's message")
})

test("a subagent's round end defers like any other: idle cuts nothing, a follow-up lands the cut", async () => {
  // A staged checkpoint: the report is already delivered, so nothing is cut while idle.
  const staged = harness({ idle: 1 })
  staged.state.info = { model, time: { busy: 1 }, parentID: "parent" }
  staged.state.rows = [user("u1", "a subagent's work behind a staged checkpoint")]
  await publishCheckpoint(staged, {}, false)
  staged.state.rows.push(finish("step-final"))
  await idle(staged)
  assert.equal(staged.state.compact, 0, "the report is delivered: a cut nobody reads is not made")
  assert.equal(staged.state.prompts.length, 0, "no generation while a subagent sits idle")
  assert.equal(staged.state.synthetic.length, 0, "a subagent reporting to its parent is never resumed")
  const marker = await staged.store.getDeferredCompaction()
  assert.equal(marker.threshold, 0, "the staged cut is queued unconditionally")
  assert.equal(marker.after, "step-final")
  await staged.controller.onPrompt({ ...prompt(), prompt: { text: "Now port it to the TUI", files: [] } })
  assert.equal(staged.state.compact, 1, "a follow-up to the same session lands the cut")
  staged.state.rows.push(running("c1"))
  await compactRows(staged, staged.state.rows)
  assert.equal(generationData(staged.state.prompts.at(-1)).queued, "Now port it to the TUI", "steered by the follow-up")

  // An open gate's crossing is repaid as the same marker, not into a cut nobody reads.
  const gate = harness({ budget: 40 })
  gate.state.info = { model, time: { busy: 1 }, parentID: "parent" }
  gate.state.rows = [user("u", "x".repeat(800))]
  await armGate(gate)
  gate.state.rows.push(finish("step-final"))
  // The notice's own reply is the report: no further step starts before the session goes idle.
  await gate.controller.onIdle("s")
  await setImmediate()
  assert.equal(gate.state.compact, 0, "the crossing waits for a follow-up")
  assert.equal((await gate.store.getGateStats()).repaid, 1)
  assert.equal((await gate.store.getDeferredCompaction()).after, "step-final")
  await gate.controller.onPrompt(prompt())
  assert.equal(gate.state.compact, 1, "the follow-up repays it")

  // Successful-turn growth is scheduled the same way.
  const grown = harness({ idle: 1 })
  grown.state.info = { model, time: { busy: 1 }, parentID: "parent" }
  grown.state.rows = [user("u1", "one long enough conversation")]
  await idle(grown)
  assert.equal(grown.state.compact, 0, "nothing is generated while a subagent sits idle")
  assert.equal(grown.state.prompts.length, 0)
  await grown.controller.onPrompt(prompt())
  assert.equal(grown.state.compact, 1, "a follow-up consumes the marker")

  // Without next-prompt machinery the staged cut still applies at once.
  const atonce = harness({ idle: false })
  atonce.state.info = { model, time: { busy: 1 }, parentID: "parent" }
  atonce.state.rows = [user("u1", "work behind a staged checkpoint")]
  await publishCheckpoint(atonce, {}, false)
  atonce.state.rows.push(finish("step-final"))
  await idle(atonce)
  assert.equal(atonce.state.compact, 1, "idle: false keeps applying at once")
})

test("the staged cut ends at the call: newer work rides live beside the summary", async () => {
  const h = harness()
  h.state.rows = [user("u1", "work before the staged boundary")]
  await publishCheckpoint(h, {}, false)
  h.state.rows.push(continuation("step-next"))
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await setImmediate()
  h.state.rows.push(running("c1"))
  const result = await compactRows(h, h.state.rows)
  assert.equal(result.metadata.keepID, "step-next", "the continuation rides live beside the summary")
  assert.deepEqual((await h.store.getCheckpoint("c1")).episode.rowIDs, ["u1", "assistant"], "the episode ends at the staged boundary, the call itself included")
})

test("a staged edit survives the hold: work after its boundary cannot invalidate it", async () => {
  const h = harness()
  h.state.rows = [user("u1", "work behind the main edit")]
  await publishCheckpoint(h, edit({ ...h.state.handoff.working, next: ["Verify the staged edit"] }), true)
  h.state.rows.push(continuation("step-next"))
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await setImmediate()
  h.state.rows.push(running("c1"))
  const result = await compactRows(h, h.state.rows)
  assert.ok(result)
  assert.equal(result.metadata.nextdcp.author, "main", "the edit was staged for its boundary; later work lives outside it")
})

test("a staged checkpoint on a failed or interrupted round applies at its boundary", async () => {
  const h = harness({ idle: 1 })
  h.state.rows = [user("u1", "work behind a staged checkpoint")]
  await publishCheckpoint(h, {}, false)
  await h.controller.onRoundEnded("s")
  await setImmediate()
  assert.equal(h.state.compact, 1, "interruptions continue the same work: the staged cut applies")
  h.state.rows.push(running("c1"))
  await compactRows(h, h.state.rows)
  assert.deepEqual((await h.store.getCheckpoint("c1")).episode.rowIDs, ["u1", "assistant"], "the cut lands at the staged boundary, the call itself included")
})

test("a staged edit survives a final reply: the deferred cut lands at the staged boundary with the edit", async () => {
  const h = harness({ idle: 1 })
  h.state.failGenerate = h.state.failStateless = true // any compactor generation would fail the cut
  h.state.rows = [user("u1", "work behind the main edit")]
  assert.match((await publishCheckpoint(h, edit({ ...h.state.handoff.working, next: ["Verify the staged edit"] }))).output, /Prepared:.*edit staged/)
  h.state.rows.push(finish("step-final"))
  await idle(h)
  assert.equal(h.state.compact, 0, "a final reply's round end applies nothing")
  await h.controller.onPrompt({ ...prompt(), prompt: { text: "Now start the next task", files: [] } })
  assert.equal(h.state.compact, 1, "the cut lands at the next prompt")
  h.state.rows.push(running("c1"))
  const result = await compactRows(h, h.state.rows)
  assert.equal(result.metadata.nextdcp.author, "main", "the staged edit is reused at the cut, not regenerated")
  assert.equal(result.metadata.keepID, "step-final", "the final reply and the new message ride live beside the summary")
  assert.deepEqual((await h.store.getCheckpoint("c1")).episode.rowIDs, ["u1", "assistant"], "the episode still ends at the staged boundary")
  assert.deepEqual((await h.store.getCheckpoint("c1")).working.next, ["Verify the staged edit"])
})

/** A step of a kept tail whose call output is a needle: an archived row loses a completed
 *  call's output to its call original, so the needle tells the archive from the context. */
const tailStep = (id, output = "tail-call-output-needle") => ({ id, type: "assistant", content: [
  { type: "tool", id: `${id}-call`, name: "read", state: { status: "completed", input: { path: "x" }, content: [{ type: "text", text: output }] } },
] })

test("a staged cut archives its kept tail raw, records it on its pending, and the next episode opens with it", async () => {
  const h = harness()
  const shortRule = "Please keep the code review short."
  const source = `${shortRule} Keep it simple, KISS.`
  h.state.rows = [user("u1", "work before the staged boundary")]
  await publishCheckpoint(h, {}, false)
  h.state.rows.push(tailStep("step-next"), user("u2", source), running("c1"))
  const first = await compactRows(h, h.state.rows)
  assert.equal(first.metadata.keepID, "step-next")
  assert.deepEqual((await h.store.getCheckpoint("c1")).episode.rowIDs, ["u1", "assistant"], "the staged episode still ends at its boundary")
  assert.deepEqual((await h.store.getPending("c1")).kept, ["step-next", "u2"], "the tail riding live beside the summary is recorded, in order")
  assert.equal(JSON.parse(await h.store.getRow("u2")).text, source, "archived raw at the cut: the last moment the tail is in hand")
  assert.equal((await h.store.getCall("step-next-call")).result.value, "tail-call-output-needle", "a completed call's output homes in its call original, as for any archived row")
  // The host folds the tail into the cut row's recent text and stops listing it as rows.
  h.state.rows = [completed("c1", first)]
  assert.match(await h.controller.recall("s", { id: "step-next-call" }), /tail-call-output-needle/, "before the next cut a tail call's output is fetchable by call id")
  // A plain user row renders empty by id, as anywhere: its words home in an episode's
  // conversation, and no episode owns the tail until the next cut. The words ride live
  // in the context meanwhile: the documented window, closed by the next cut.
  assert.doesNotMatch(await h.controller.recall("s", { query: "code review short" }), /code review short/, "the window: the tail's dialogue is searchable once the next cut owns it")
  const staged = await h.controller.recall("s", { id: "E1" })
  assert.match(staged, /work before the staged boundary/)
  assert.doesNotMatch(staged, /code review short|tail-call-output-needle/, "not the staged episode it rode beside")

  h.state.rows.push(assistant("step-later", "later work"), running("c2"))
  h.state.queue = [{ ...h.state.handoff, working: { ...h.state.handoff.working, constraints: ["keep code review short"] } }]
  const second = await compactRows(h, h.state.rows)
  const next = await h.store.getCheckpoint("c2")
  assert.equal(next.parent, "c1")
  assert.deepEqual(next.episode.rowIDs, ["step-next", "u2", "step-later"], "the next episode opens with the parent's kept tail")
  assert.equal(next.episode.gap, undefined, "a tail archived at the cut is no gap")
  assert.deepEqual(next.users, [{ id: "u2", text: source }], "and proves the tail's user sources")
  assert.deepEqual(next.working.constraints, [stored(shortRule, "u2")], "a rule quoted from the tail is located like any other")
  h.state.rows = [completed("c2", second)]
  const episode = await h.controller.recall("s", { id: "E2" })
  assert.match(episode, /code review short/, "the tail's dialogue is the next episode's")
  assert.match(episode, /recall id=step-next-call/, "its call renders by reference, as any archived call")
  assert.match(await h.controller.recall("s", { id: "step-next-call" }), /tail-call-output-needle/, "and the original is fetched by call id")
  assert.match(await h.controller.recall("s", { query: "code review short" }), /recall id=E2 page 1/, "search finds it there")
  assert.doesNotMatch(await h.controller.recall("s", { id: "E1" }), /code review short/)
})

test("a rule quoted from the kept tail is provable while the tail rides beside the staged summary", async () => {
  const h = harness({ idle: false, budget: false })
  const shortRule = "Please keep the code review short."
  const source = `${shortRule} Keep it simple, KISS.`
  h.state.rows = [user("u1", "work before the staged boundary")]
  await publishCheckpoint(h, {}, false)
  h.state.rows.push(tailStep("step-next"), user("u2", source), running("c1"))
  const first = await compactRows(h, h.state.rows)
  assert.deepEqual((await h.store.getCheckpoint("c1")).users.map((item) => item.id), ["u1", "u2"],
    "a staged cut records the sources riding beside its summary: its window stays provable")
  h.state.rows = [completed("c1", first)]
  const { output } = await publishCheckpoint(h, edit({ constraints: ["keep code review short"] }))
  assert.match(output, /edit staged — Merged state: 0 state, 1 next, 1 kept rules \(admitted: "Please keep the code review short\."\), ~\d+ tokens; kept rules ~\d+, counted apart; archive note ~\d+, counted apart\./,
    "the tail's message still proves its rule")
  const second = await compactRows(h, [...h.state.rows, running("c2")])
  assert.equal(second.metadata.nextdcp.author, "main", "the staged edit is reused at the cut")
  assert.deepEqual((await h.store.getCheckpoint("c2")).working.constraints, [stored(shortRule, "u2")], "pinned to its message")
  assert.deepEqual((await h.store.getCheckpoint("c2")).episode.rowIDs, ["step-next", "u2", "assistant"], "the tail opens this episode; the publication row closes it")
})

test("a host that keeps returning the tail beside the cut row counts each row once, the context copy winning", async () => {
  const h = harness()
  h.state.rows = [user("u1", "work before the staged boundary")]
  await publishCheckpoint(h, {}, false)
  h.state.rows.push(tailStep("step-next"), running("c1"))
  const first = await compactRows(h, h.state.rows)
  // The tail returns after the compaction row, reworded since the cut.
  h.state.rows = [completed("c1", first), assistant("step-next", "contextcopyneedle"), assistant("step-later", "later work"), running("c2")]
  const second = await compactRows(h, h.state.rows)
  assert.ok(second)
  assert.deepEqual((await h.store.getCheckpoint("c2")).episode.rowIDs, ["step-next", "step-later"], "once each, in order")
  h.state.rows = [completed("c2", second)]
  const episode = await h.controller.recall("s", { id: "E2" })
  assert.match(episode, /contextcopyneedle/, "the context copy wins over the archived one by id")
  assert.doesNotMatch(episode, /tail-call-output-needle/, "the copy no longer held the call")
})

test("a stateless compactor reads the next cycle's kept tail with its call outputs, never as gaps", async () => {
  const h = harness()
  h.state.rows = [user("u1", "work before the staged boundary")]
  await publishCheckpoint(h, {}, false)
  h.state.rows.push(tailStep("step-next"), user("u2", "Continue the task."), running("c1"))
  const first = await compactRows(h, h.state.rows)
  addCheap(h)
  await saveModel(h, { mode: "specific", model: cheap })
  const second = await compactRows(h, [completed("c1", first), assistant("step-later", "later work"), running("c2")])
  assert.equal(second.metadata.nextdcp.author, "compactor")
  const prompt = h.state.stateless.at(-1).prompt
  assert.match(prompt, /Continue the task\./, "the tail opens the transcript the compactor reads")
  assert.match(prompt, /tail-call-output-needle/, "the tail's completed call renders its archived original")
  assert.doesNotMatch(prompt, /Tool output unavailable/, "no gap is declared for an output that is in hand")
  assert.doesNotMatch(prompt, /work before the staged boundary/, "the staged episode itself stays its own")
})

test("a kept tail is searchable while it rides beside the staged summary, and is no reverted branch", async () => {
  const h = harness()
  h.state.rows = [user("u1", "work before the staged boundary")]
  await publishCheckpoint(h, {}, false)
  h.state.rows.push(tailStep("step-next"), running("c1"))
  const first = await compactRows(h, h.state.rows)
  h.state.rows = [completed("c1", first)]
  const found = await h.controller.recall("s", { query: "tail-call-output-needle" })
  assert.match(found, /tail-call-output-needle/)
  assert.doesNotMatch(found, /outside the active episode chain/, "the tail opens the next episode: it is no evidence of a reverted branch")
})

test("a lost pending is no lost tail: the record names the kept rows, and no later episode inherits a gap", async () => {
  const h = harness()
  h.state.rows = [user("u1", "work before the staged boundary")]
  await publishCheckpoint(h, {}, false)
  h.state.rows.push(tailStep("step-next"), user("u2", "said beside the staged summary"), running("c1"))
  const first = await compactRows(h, h.state.rows)
  assert.deepEqual((await h.store.getCheckpoint("c1")).kept, ["step-next", "u2"], "the record names the tail its pending does")
  h.state.rows = [completed("c1", first)]
  h.storage.values.delete("sessions/s/pending/c1")
  assert.doesNotMatch(await h.controller.recall("s", { query: "tail-call-output-needle" }), /outside the active episode chain/,
    "search reads the tail from the record too")
  const second = await compactRows(h, [completed("c1", first), user("u3", "the next episode"), running("c2")])
  assert.ok(second)
  const next = await h.store.getCheckpoint("c2")
  assert.deepEqual(next.episode.rowIDs, ["step-next", "u2", "u3"], "the tail still opens the next episode from the archive")
  assert.equal(next.episode.gap, undefined, "no misfired gap: the parent's row names a tail its record holds")
  assert.deepEqual(next.users, [{ id: "u2", text: "said beside the staged summary" }, { id: "u3", text: "the next episode" }], "and proves the tail's source")
})

test("a recorded kept row that is missing from the archive stays in the next episode's rows and declares its gap", async () => {
  const h = harness()
  h.state.rows = [user("u1", "work before the staged boundary")]
  await publishCheckpoint(h, {}, false)
  h.state.rows.push(tailStep("step-next"), user("u2", "the tail's user wording"), running("c1"))
  const first = await compactRows(h, h.state.rows)
  h.storage.values.delete("sessions/s/rows/u2")
  const second = await compactRows(h, [completed("c1", first), user("u3", "the next episode"), running("c2")])
  assert.ok(second)
  const next = await h.store.getCheckpoint("c2")
  assert.deepEqual(next.episode.rowIDs, ["step-next", "u2", "u3"], "the id stays: recall says what is missing rather than silently shrinking the episode")
  assert.equal(next.episode.gap, true, "a tail row held nowhere is the gap it is")
  assert.deepEqual(next.users, [{ id: "u3", text: "the next episode" }], "an unreadable source proves nothing")
  h.state.rows = [completed("c2", second)]
  assert.match(await h.controller.recall("s", { id: "E2" }), /Unavailable archived row/)
})

test("a staged cut from before kept tails were recorded declares its unarchived tail as the next episode's gap; a plain older cut needs nothing", async () => {
  const h = harness()
  h.state.rows = [user("u1", "work before the staged boundary")]
  await publishCheckpoint(h, {}, false)
  h.state.rows.push(tailStep("step-next"), user("u2", "said beside the staged summary"), running("c1"))
  const first = await compactRows(h, h.state.rows)
  // As 0.35.2 left it: neither pending nor record names a tail, and the tail was never archived.
  const { kept, ...older } = await h.store.getPending("c1")
  assert.deepEqual(kept, ["step-next", "u2"])
  h.storage.values.set("sessions/s/pending/c1", JSON.stringify(older))
  const { kept: recorded, ...olderRecord } = await h.store.getCheckpoint("c1")
  assert.deepEqual(recorded, ["step-next", "u2"])
  h.storage.values.set("sessions/s/checkpoints/c1", JSON.stringify(olderRecord))
  for (const key of ["sessions/s/rows/step-next", "sessions/s/rows/u2", "sessions/s/calls/step-next-call"]) h.storage.values.delete(key)
  const second = await compactRows(h, [completed("c1", first), user("u3", "the next episode"), running("c2")])
  assert.ok(second)
  const next = await h.store.getCheckpoint("c2")
  assert.deepEqual(next.episode.rowIDs, ["u3"], "nothing can bring the lost tail back")
  assert.equal(next.episode.gap, true, "and the episode says so")
  assert.doesNotMatch(await h.controller.recall("s", { id: "E1" }), /said beside the staged summary/)

  // A plain cut of an older build kept no tail: its next cycle is simply the rows after its compaction row.
  const plain = harness()
  const seed = await compactRows(plain, [user("u1", "an older build's episode"), running("c1")])
  assert.equal((await plain.store.getPending("c1")).kept, undefined)
  await compactRows(plain, [completed("c1", seed), user("u2", "the next episode"), running("c2")])
  assert.deepEqual((await plain.store.getCheckpoint("c2")).episode.rowIDs, ["u2"])
  assert.equal((await plain.store.getCheckpoint("c2")).episode.gap, undefined)
})

test("a cut that falls back to native keeps the staged tails: its own archived and recorded, its parent's opening the adopted episode", async () => {
  const h = harness()
  h.state.rows = [user("u1", "work before the staged boundary")]
  await publishCheckpoint(h, {}, false)
  h.state.failGenerate = h.state.failStateless = true
  h.state.rows.push(tailStep("step-next"), user("u2", "the tail's user wording"), running("c1"))
  const staged = event()
  await h.controller.onCompaction(staged)
  assert.equal(staged.result, undefined, "every generation failed: the cut is the host's")
  h.state.failGenerate = h.state.failStateless = false
  assert.deepEqual((await h.store.getPending("c1")).kept, ["step-next", "u2"], "archived and recorded before any generation was attempted")
  assert.ok(await h.store.getRow("u2"))
  const cut = await compactRows(h, [native("c1"), user("u3", "the next episode"), running("c2")])
  assert.ok(cut)
  assert.deepEqual((await h.store.getCheckpoint("c1")).episode.rowIDs, ["u1", "assistant"], "the adopted staged episode still ends at its boundary")
  assert.deepEqual((await h.store.getCheckpoint("c2")).episode.rowIDs, ["step-next", "u2", "u3"], "the next episode opens with the tail")
  h.state.rows = [completed("c2", cut)]
  assert.match(await h.controller.recall("s", { id: "E2" }), /the tail's user wording/)

  const k = harness()
  k.state.rows = [user("u1", "work before the staged boundary")]
  await publishCheckpoint(k, {}, false)
  k.state.rows.push(tailStep("step-next"), user("u2", "the tail's user wording"), running("c1"))
  const first = await compactRows(k, k.state.rows)
  k.state.failGenerate = k.state.failStateless = true
  const failed = event()
  k.state.rows = [completed("c1", first), user("u3", "the next episode"), running("c2")]
  await k.controller.onCompaction(failed)
  assert.equal(failed.result, undefined)
  k.state.failGenerate = k.state.failStateless = false
  k.state.rows = [completed("c1", first), native("c2"), user("u4", "later work"), running("c3")]
  assert.ok(await compactRows(k, k.state.rows))
  assert.deepEqual((await k.store.getCheckpoint("c2")).episode.rowIDs, ["step-next", "u2", "u3"], "an adopted native record names the whole cycle, as a handoff would have")
  assert.deepEqual((await k.store.getCheckpoint("c2")).users.map((source) => source.id), ["u2", "u3"], "and proves its user sources")
  assert.match(await k.controller.recall("s", { id: "E2" }), /the tail's user wording/)
  assert.deepEqual((await k.store.getCheckpoint("c3")).episode.rowIDs, ["u4"])
})

test("the staged cut's own cycle excludes its kept tail; the next cycle counts it once", async (t) => {
  t.mock.method(console, "warn", () => {})
  t.mock.method(console, "info", () => {})
  const shape = (thermostat) => (({ cycles, span }) => ({ cycles, span }))(thermostat["provider/model"])
  const h = harness()
  h.state.rows = [user("u1", "work before the staged boundary")]
  await publishCheckpoint(h, {}, true)
  h.state.rows.push(tailStep("step-next"), user("u2", "said beside the staged summary"), running("c1"))
  const first = await compactRows(h, h.state.rows)
  assert.deepEqual(shape(await awaitThermostat(h, 1)), { cycles: 1, span: 1 }, "one assistant turn: the staged cut's cycle ends at its boundary")
  await compactRows(h, [completed("c1", first), user("u3", "the next episode"), running("c2")])
  assert.deepEqual(shape(await awaitThermostat(h, 2)), { cycles: 2, span: 1 }, "the tail's turn belongs to the next cycle, counted once")
})

test("a hold whose boundary left this cycle never blocks a fresh call", async () => {
  // A revert rewound the transcript past the call; the next round is other work.
  const reverted = harness({ idle: false, budget: false })
  reverted.state.rows = [user("u1", "work")]
  await publishCheckpoint(reverted, {}, false)
  reverted.state.rows = [user("u1", "work")]
  reverted.state.info = { model, time: { busy: 2 } }
  assert.match(await reverted.controller.checkpointNow({}, toolContext), /^Prepared:/)
  // A cut that bypassed the hook already covered the boundary.
  const covered = harness({ idle: false, budget: false })
  covered.state.rows = [user("u1", "work")]
  await publishCheckpoint(covered, {}, false)
  covered.state.rows.push(native("c1", "a cut that bypassed the hook"))
  assert.match(await covered.controller.checkpointNow({}, toolContext), /^Prepared:/)
  // Within the call's own round the publication row may not be visible yet: the staging stands.
  const same = harness({ idle: false, budget: false })
  same.state.rows = [user("u1", "work")]
  await same.controller.checkpointNow({}, toolContext)
  assert.match(await same.controller.checkpointNow({}, toolContext), /^Already pending: a staged checkpoint is waiting for your next action\./)
})

const idleHook = (h, background = []) => h.controller.onIdleHook({ sessionID: "s", background })
const callAt = (n) => ({ ...toolContext, messageID: `assistant-${n}`, id: `checkpoint-${n}` })
const withNext = (h, next) => edit({ ...h.state.handoff.working, next })
const saying = (text, id = "step-final") => ({ id, type: "assistant", content: [{ type: "text", text }] })

test("the idle backstop continues, once per staged boundary, a round that stopped right after a staged checkpoint", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work that the staged state means to continue")]
  assert.match((await publishCheckpoint(h, withNext(h, ["Run the tests"]), true, callAt(1))).output, /edit staged/)
  await idleHook(h)
  assert.equal(h.state.synthetic.length, 0, "the call's own tool part is work, not a stop")
  h.state.rows.push(finish("step-final"))
  await idleHook(h)
  assert.deepEqual(h.state.synthetic, [{ sessionID: "s", text: RESUME_NOTICE, metadata: { source: "nextdcp" } }],
    "one synthetic notice, attributed to nextdcp — never a user's words")
  await idleHook(h)
  assert.equal(h.state.synthetic.length, 1, "a staged boundary is continued once")
  // The notice's turn runs on in the same execution: its tool work lands the staged cut at the staged boundary.
  h.state.rows.push(continuation("step-next"))
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await setImmediate()
  assert.equal(h.state.compact, 1, "the continuation applies the staged cut")
  h.state.rows.push(running("c1"))
  const cut = await compactRows(h, h.state.rows)
  assert.equal(cut.metadata.nextdcp.author, "main", "the staged edit is the cut's working state, as authored")
  assert.deepEqual((await h.store.getCheckpoint("c1")).working.next, ["Run the tests"])
  assert.deepEqual((await h.store.getCheckpoint("c1")).episode.rowIDs, ["u1", "assistant-1"], "the episode ends at the staged boundary")
  await idleHook(h)
  assert.equal(h.state.synthetic.length, 1, "a landed cut leaves nothing to continue")
})

test("the idle backstop also continues a round that stopped on open lanes with no next step: the next lane waits to be opened", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work that the staged state means to continue")]
  const waiting = edit({ ...h.state.handoff.working, next: [], lanes: [{ lane: "Design", status: "done", evidence: "6bca214" }, { lane: "Build", status: "pending", doneWhen: "tests green" }] })
  assert.match((await publishCheckpoint(h, waiting, true, callAt(1))).output, /State at the cut: no lane is active while 1 lane remains open\./)
  h.state.rows.push(finish("step-final"))
  await idleHook(h)
  assert.equal(h.state.synthetic.length, 1, "open lanes and no next step: the turn is continued, the next lane to be opened")
  await idleHook(h)
  assert.equal(h.state.synthetic.length, 1, "a staged boundary is continued once, lanes or steps")
})

test("a final reply is still a stop beside reasoning that asks, or the client's idle row", async () => {
  const said = (text) => ({ id: "step-final", type: "assistant", content: [{ type: "text", text }] })
  for (const last of [
    [{ ...said("All done."), content: [{ type: "reasoning", text: "What should come next?" }, ...said("All done.").content] }],
    [said("All done."), { id: "idle-1", type: "idle" }],
  ]) {
    const h = harness({ idle: false, budget: false })
    h.state.rows = [user("u1", "work")]
    await publishCheckpoint(h, withNext(h, ["Run the tests"]), true, callAt(1))
    h.state.rows.push(...last)
    await idleHook(h)
    assert.equal(h.state.synthetic.length, 1, "only the reply's own text can ask the user, and only rows count")
  }
})

test("a stop that may be deliberate is left alone: no staged next steps, a question, new input, tool work, other rows, background work or a subagent's report", async () => {
  const staged = async (h, input = withNext(h, ["Run the tests"])) => {
    h.state.rows = [user("u1", "work")]
    return publishCheckpoint(h, input, true, callAt(1))
  }
  const silent = async (name, prepare, background) => {
    const h = harness({ idle: false, budget: false })
    await prepare(h)
    await idleHook(h, background)
    assert.equal(h.state.synthetic.length, 0, name)
  }
  const stoppedWith = (last) => async (h) => { await staged(h); h.state.rows.push(last) }
  await silent("nothing is staged", async (h) => { h.state.rows = [user("u1", "work"), finish("step-final")] })
  await silent("the compactor was to write the state, so no next steps are staged", async (h) => {
    h.state.rows = [user("u1", "work")]
    await publishCheckpoint(h, {}, true, callAt(1))
    h.state.rows.push(finish("step-final"))
  })
  await silent("the staged state lists no next step", async (h) => { await staged(h, withNext(h, [])); h.state.rows.push(finish("step-final")) })
  // 0.31.0: open lanes with no next step are continued like next steps, under the same guards.
  const waiting = (h) => edit({ ...h.state.handoff.working, next: [], lanes: [{ lane: "Build", status: "pending", doneWhen: "tests green" }] })
  await silent("every lane is done and no next step is listed", async (h) => {
    await staged(h, edit({ ...h.state.handoff.working, next: [], lanes: [{ lane: "Design", status: "done", evidence: "6bca214" }] }))
    h.state.rows.push(finish("step-final"))
  })
  await silent("open lanes wait, but the final reply asks the user", async (h) => { await staged(h, waiting(h)); h.state.rows.push(saying("Which lane first?")) })
  await silent("open lanes wait, but a subagent reports to its parent", async (h) => {
    h.state.info = { model, time: { busy: 1 }, parentID: "ses_parent" }
    await staged(h, waiting(h))
    h.state.rows.push(saying("Reported."))
  })
  await silent("the final reply asks the user", stoppedWith(saying("Is the tag pushed?")))
  await silent("a fullwidth question mark asks too", stoppedWith(saying("标签推了吗\uFF1F")))
  await silent("the final step asked through a form", stoppedWith(questionRow([["Keep going."]])))
  await silent("a tool call came after the checkpoint", stoppedWith(continuation("step-next")))
  await silent("the final reply carries a part that is neither text nor reasoning", stoppedWith({ id: "step-final", type: "assistant", content: [{ type: "tool" }, "done"] }))
  await silent("a user message came between the call and the stop", async (h) => {
    const { row } = await staged(h)
    h.state.rows = [user("u1", "work"), row, user("u2", "Hold on: one more thing."), finish("step-final")]
  })
  await silent("the last row is no assistant reply", stoppedWith({ id: "step-shell", type: "shell", command: "npm test" }))
  await silent("background work still runs", stoppedWith(saying("All done.")), [{ id: "shell-1", command: "npm test" }])
  await silent("a subagent reports to its parent", async (h) => {
    h.state.info = { model, time: { busy: 1 }, parentID: "ses_parent" }
    await stoppedWith(saying("Reported."))(h)
  })
  await silent("the boundary left the transcript", async (h) => { await staged(h); h.state.rows = [user("u1", "work"), finish("step-final")] })
  // The read yields a snapshot of the transcript: a hold replaced meanwhile by a later call of the round — staged afresh, with or
  // without a validated edit — is not the hold that stopped. Its answer is asserted outside the hook, whose own catch would
  // hide a failure inside the read.
  let restaged = ""
  await silent("the hold was re-staged while the transcript was read", async (h) => {
    await stoppedWith(finish("step-final"))(h)
    const read = h.ctx.session.context
    let once = true
    h.ctx.session.context = async (...args) => {
      const rows = (await read(...args)).slice()
      if (once) {
        once = false
        const input = withNext(h, ["Run the linter"])
        h.state.rows.push(publication(input, callAt(2)))
        restaged = await h.controller.checkpointNow(input, callAt(2))
      }
      return rows
    }
  })
  assert.match(restaged, /^Prepared: the compact state is staged at this step boundary\. Re-staged over the earlier call/, "the earlier call was really re-staged while the transcript was read")
})

test("at most two notices an execution: a landed cut does not start the count afresh, an ended execution does", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  const stageAndStop = async (n) => {
    assert.match((await publishCheckpoint(h, withNext(h, [`Run step ${n}`]), true, callAt(n))).output, /edit staged/)
    h.state.rows.push(finish(`final-${n}`))
    await idleHook(h)
  }
  /** The turn's tool work lands the staged cut — or an execution's end already asked for it — and the host's compaction completes. */
  const landed = async (n, continued = true) => {
    if (continued) {
      h.state.rows.push(continuation(`next-${n}`))
      await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
    }
    await setImmediate()
    assert.equal(h.state.compact, n, "one compaction asked per landed cut")
    h.state.rows.push(running(`c${n}`))
    const cut = await compactRows(h, h.state.rows)
    h.state.rows[h.state.rows.length - 1] = completed(`c${n}`, cut)
    await h.controller.onCompactionFinished("s")
    assert.deepEqual((await h.store.getCheckpoint(`c${n}`)).working.next, [`Run step ${n}`], "each landed cut keeps its own staged edit")
  }
  await stageAndStop(1)
  assert.equal(h.state.synthetic.length, 1, "the first stop is continued")
  await landed(1)
  await stageAndStop(2)
  assert.equal(h.state.synthetic.length, 2, "and the second, later in the same execution")
  await landed(2)
  await stageAndStop(3)
  assert.equal(h.state.synthetic.length, 2, "a third stop in one execution is left to the user")
  // The execution completes: its staged cut applies at the staged boundary, and the next execution counts afresh.
  await h.controller.onIdle("s")
  await landed(3, false)
  await stageAndStop(4)
  assert.equal(h.state.synthetic.length, 3, "a new execution after a completed one")
  await landed(4)
  await stageAndStop(5)
  assert.equal(h.state.synthetic.length, 4, "two again")
  await landed(5)
  await stageAndStop(6)
  assert.equal(h.state.synthetic.length, 4, "the limit holds")
  await h.controller.onRoundEnded("s")
  await landed(6, false)
  await stageAndStop(7)
  assert.equal(h.state.synthetic.length, 5, "a new execution after one that failed or was interrupted")
})

test("a notice the host refuses is reported without the debug flag and retried at the next idle; the hook itself does not fail", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {})
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  await publishCheckpoint(h, withNext(h, ["Run the tests"]), true, callAt(1))
  h.state.rows.push(finish("step-final"))
  let attempts = 0
  h.ctx.session.synthetic = async () => { attempts++; throw new Error("synthetic message refused") }
  await idleHook(h)
  assert.equal(attempts, 1)
  assert.ok(warnings.mock.calls.some((call) => String(call.arguments[0]).includes("idle hook: the continuation notice was not delivered") && String(call.arguments[0]).includes("synthetic message refused")), "what is undone, what follows and why are reported")
  await idleHook(h)
  assert.equal(attempts, 2, "an undelivered notice resumed nothing: the boundary is not spent")
})

test("a failed step that leaves work undone is reported without the debug flag, naming what is undone and what follows; a deleted session's cancelled work is not", async (t) => {
  const unreadable = (h) => { h.ctx.session.context = async () => { throw new Error("context unreadable") } }
  const unwritable = (h) => { h.storage.fail = (key) => key.endsWith("/deferred-compaction") }
  const grown = (options) => { const h = harness(options); h.state.rows = [user("u1", "completed work with enough growth")]; return h }
  // What the harness reported while run: the warnings, as one text.
  const reported = async (run) => {
    const warnings = t.mock.method(console, "warn", () => {})
    try {
      await run()
      return warnings.mock.calls.map((call) => String(call.arguments[0])).join("\n")
    } finally { warnings.mock.restore() }
  }
  await t.test("round end: a staged cut whose read failed stays staged, and the next round end applies it", async () => {
    const h = harness({ idle: 1 })
    h.state.rows = [user("u1", "work behind a staged checkpoint")]
    await publishCheckpoint(h, {}, false)
    const read = h.ctx.session.context
    unreadable(h)
    assert.match(await reported(() => h.controller.onRoundEnded("s")), /round end: a staged checkpoint was not applied; it stays staged for the next tool call or round end \(session s\): context unreadable/)
    assert.equal(h.state.compact, 0)
    h.ctx.session.context = read
    await h.controller.onRoundEnded("s")
    await setImmediate()
    assert.equal(h.state.compact, 1, "the hold survived the failed read")
  })
  await t.test("round end: an open gate's crossing whose immediate repay was refused is said with its reason", async () => {
    const h = harness({ idle: false, budget: 40 })
    h.state.rows = [user("u", "x".repeat(800))]
    await armGate(h)
    h.state.failAdmission = true
    assert.match(await reported(async () => { await h.controller.onRoundEnded("s"); await setImmediate() }),
      /an open gate's crossing was not repaid; the next build re-measures the conversation \(session s\): Compaction admission failed; no checkpoint was confirmed\./)
  })
  await t.test("round end: a gate's failed read repays the crossing at once, so nothing is left undone to report", async () => {
    const h = harness({ idle: 1, budget: 40 })
    h.state.rows = [user("u", "x".repeat(800))]
    await armGate(h)
    unreadable(h)
    assert.equal(await reported(async () => { await h.controller.onRoundEnded("s"); await setImmediate() }), "")
    assert.equal(h.state.compact, 1, "the crossing is repaid by an immediate request")
  })
  await t.test("round end: an open gate's crossing whose marker could not be written is said", async () => {
    const h = harness({ idle: 1, budget: 40 })
    h.state.rows = [user("u", "x".repeat(800))]
    await armGate(h)
    unwritable(h)
    assert.match(await reported(() => h.controller.onRoundEnded("s")),
      /round end: an open gate's crossing was not queued for the next prompt; the next build re-measures the conversation \(session s\): injected storage failure/)
    assert.equal(await h.store.getDeferredCompaction(), undefined)
  })
  await t.test("idle: a session that could not be read is said", async () => {
    const h = harness()
    h.state.rows = [user("u1", "work")]
    await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
    unreadable(h)
    assert.match(await reported(() => h.controller.onIdle("s")),
      /idle: the session could not be read; an open gate or a staged cut waits for the next build, tool call or round end \(session s\): context unreadable/)
  })
  await t.test("idle: an open gate's crossing whose marker could not be written is said", async () => {
    const h = harness({ idle: 1, budget: 40 })
    h.state.rows = [user("u", "x".repeat(800))]
    await armGate(h)
    unwritable(h)
    assert.match(await reported(() => h.controller.onIdle("s")),
      /idle: an open gate's crossing was not queued for the next prompt; the next build re-measures the conversation \(session s\): injected storage failure/)
  })
  await t.test("idle: a staged cut whose marker could not be written stays staged, and the next round end applies it", async () => {
    const h = harness({ idle: 1 })
    h.state.rows = [user("u1", "finished work behind a staged checkpoint")]
    await publishCheckpoint(h, {}, false)
    h.state.rows.push(finish("step-final"))
    unwritable(h)
    assert.match(await reported(() => idle(h)),
      /idle: a staged checkpoint was not queued for the next prompt; it stays staged for the next tool call or round end \(session s\): injected storage failure/)
    assert.equal(h.state.compact, 0)
    h.storage.fail = () => false
    await h.controller.onRoundEnded("s")
    await setImmediate()
    assert.equal(h.state.compact, 1, "the hold survived the failed write")
  })
  await t.test("idle: an idle-threshold marker that could not be saved is said; the next prompt is admitted without a cut", async () => {
    const h = grown({ idle: 1 })
    unwritable(h)
    assert.match(await reported(() => idle(h)),
      /idle: the idle-threshold marker was not saved; the next prompt is admitted without a cut and the next build re-measures \(session s\): injected storage failure/)
    await h.controller.onPrompt(prompt())
    assert.equal(h.state.compact, 0)
  })
  await t.test("prompt: a deferred compaction that was not resumed is said with its reason", async () => {
    const refused = grown({ idle: 1 })
    await idle(refused)
    refused.state.failAdmission = true
    assert.match(await reported(async () => { await refused.controller.onPrompt(prompt()); await setImmediate() }),
      /prompt: the deferred compaction was not resumed; the prompt is admitted unchanged and the next build re-measures \(session s\): Compaction admission failed; no checkpoint was confirmed\./)
    const cooling = grown({ idle: 1 })
    await idle(cooling)
    cooling.controller.onCompactionFinished("s", true)
    assert.match(await reported(async () => { await cooling.controller.onPrompt(prompt()); await setImmediate() }),
      /prompt: the deferred compaction was not resumed; .*cooling down; retry after three minutes\./)
    assert.equal(cooling.state.compact, 0)
  })
  await t.test("a deleted session's cancelled read is not a failure to report", async () => {
    const h = harness()
    h.state.rows = [user("u1", "work")]
    await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
    h.ctx.session.context = (input, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))))
    assert.equal(await reported(async () => {
      const idling = h.controller.onIdle("s")
      await setImmediate()
      await h.controller.onDeleted("s")
      await idling
    }), "", "deletion cancelled the read on purpose")
  })
  await t.test("the idle backstop: two hooks of one stop deliver one notice", async () => {
    const h = harness({ idle: false, budget: false })
    h.state.rows = [user("u1", "work that the staged state means to continue")]
    await publishCheckpoint(h, withNext(h, ["Run the tests"]), true, callAt(1))
    h.state.rows.push(finish("step-final"))
    await Promise.all([idleHook(h), idleHook(h)])
    assert.equal(h.state.synthetic.length, 1, "a hook that resumed the boundary meanwhile is not resumed again")
  })
})

test("a failed compaction keeps the hint for its next attempt; committing consumes it", async (t) => {
  t.mock.method(console, "warn", () => {})
  const h = harness({ idle: 1 })
  h.state.rows = [user("u1", "work before a queued resume")]
  await idle(h)
  await h.controller.onPrompt({ ...prompt(), prompt: { text: "port the fix to the TUI bundle", files: [] } })
  h.state.rows = [user("u1", "work before a queued resume"), running("c1")]
  h.state.failGenerate = true
  const failed = event()
  await h.controller.onCompaction(failed)
  assert.equal(failed.result, undefined, "the failed attempt commits nothing")
  h.state.failGenerate = false
  const retry = event()
  await h.controller.onCompaction(retry)
  assert.ok(retry.result)
  assert.equal(generationData(h.state.prompts.at(-1)).queued, "port the fix to the TUI bundle", "a retried compaction keeps the hint")

  h.state.rows = [completed("c1", retry.result), user("u2", "later work without a marker"), running("c2")]
  await h.controller.onCompaction(event())
  assert.ok(!("queued" in generationData(h.state.prompts.at(-1))), "committing consumed the hint")
})

test("final retained output can cross the soft threshold; reasoning counts as durable growth", async () => {
  const h = harness({ idle: 100, budget: 1_000_000 })
  h.state.rows = [user("u1", "x".repeat(320))]
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  h.state.rows.push({ id: "final", type: "assistant", content: [
    { type: "reasoning", text: "r".repeat(40) }, { type: "text", text: "a".repeat(80) },
  ] }, { id: "idle", type: "idle", outcome: "succeeded" })
  await h.controller.onIdle("s")
  assert.deepEqual(await h.store.getDeferredCompaction(), { checkpoint: null, after: "idle", tokens: 110, threshold: 100 })
  await h.controller.onIdle("s")
  assert.equal((await h.store.getDeferredCompaction()).tokens, 110)
  assert.equal(h.state.compact, 0, "the final answer must not start a summary while idle")
  await h.controller.onPrompt(prompt())
  assert.equal(h.state.compact, 1)
})

test("completion growth adds only unseen output, including an updated retry row", async () => {
  const h = harness({ idle: 100, budget: 1_000_000 })
  h.state.rows = [user("u1", "x".repeat(280)), { id: "retry", type: "assistant", content: [{ type: "text", text: "a".repeat(80) }] }]
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await h.controller.onIdle("s")
  assert.equal(await h.store.getDeferredCompaction(), undefined, "90 visible tokens must not be double counted")
  h.state.rows[1] = { id: "retry", type: "assistant", content: [{ type: "text", text: "a".repeat(160) }] }
  await h.controller.onIdle("s")
  assert.equal((await h.store.getDeferredCompaction()).tokens, 110)
})

test("a stale completion view cannot mark a reverted or newly admitted boundary", async () => {
  for (const changed of [[user("other", "different branch")], [user("u1", "x".repeat(320)), user("new", "unmeasured prompt")]]) {
    const h = harness({ idle: 100, budget: 1_000_000 })
    h.state.rows = [user("u1", "x".repeat(320))]
    await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
    h.state.rows = [...changed, { id: "final", type: "assistant", content: [{ type: "text", text: "a".repeat(200) }] }]
    await h.controller.onIdle("s")
    assert.equal(await h.store.getDeferredCompaction(), undefined)
  }
})

test("concurrent prompt hooks await one admission without changing the new prompt", async () => {
  const h = harness({ idle: 1 })
  h.state.rows = [user("u1", "completed work")]
  await idle(h)
  let admit, returned = 0
  h.ctx.session.compact = async () => { h.state.compact++; await new Promise((resolve) => { admit = resolve }) }
  const next = prompt(), original = structuredClone(next)
  const hooks = Array.from({ length: 3 }, () => h.controller.onPrompt(next).then(() => { returned++ }))
  await setImmediate()
  assert.equal(h.state.compact, 1)
  assert.equal(returned, 0, "the user message must not race ahead of compaction admission")
  admit()
  await Promise.all(hooks)
  assert.deepEqual(next, original)
})

test("deferred markers never compact a different boundary, staged revert, child, or running compaction", async () => {
  const h = harness({ idle: 1 })
  const original = [user("u1", "completed work")]
  h.state.rows = original
  await idle(h)
  for (const [info, rows] of [
    [{}, []], [{}, [user("u2", "different branch")]], [{}, [...original, user("u2", "new work")]],
    [{}, [native("new-checkpoint"), ...original]], [{}, [running("busy"), ...original]],
    [{ revert: { messageID: "u1" } }, original],
  ]) {
    h.state.info = info
    h.state.rows = rows
    await h.controller.onPrompt(prompt())
    assert.equal(h.state.compact, 0)
  }
  h.state.rows = original
  h.state.info = {}
  await h.controller.onPrompt(prompt())
  assert.equal(h.state.compact, 1)
})

test("disabled or below-threshold soft compaction does not generate on resume", async () => {
  for (const idleOption of [false, 100]) {
    const h = harness({ idle: idleOption })
    h.state.rows = [user("u1", "short")]
    await idle(h)
    await h.controller.onPrompt(prompt())
    assert.equal(h.state.compact, 0)
    assert.equal(await h.store.getDeferredCompaction(), undefined)
  }
})

test("missing, corrupt or unwritable deferred state never blocks a user prompt", async () => {
  const h = harness({ idle: 1 })
  h.state.rows = [user("u1", "completed work")]
  h.storage.fail = (key) => key.endsWith("/deferred-compaction")
  await idle(h)
  const next = prompt(), original = structuredClone(next)
  await h.controller.onPrompt(next)
  assert.equal(h.state.compact, 0)
  h.storage.values.set("sessions/s/deferred-compaction", "{not-json")
  await h.controller.onPrompt(next)
  assert.equal(h.state.compact, 0)
  assert.deepEqual(next, original)
})

test("a plugin checkpoint without a stored record is adopted as a native episode", async () => {
  const h = harness()
  const orphan = completed("c1", { summary: "## Episode E7 — Forked work\nkept facts", metadata: { nextdcp: { version: 1 } } })
  const result = await compactRows(h, [orphan, user("u2", "work after the fork"), running("c2")])
  assert.match(result.summary, /Current working state/)
  assert.doesNotMatch(h.state.prompts[0], /kept facts/, "inline generation does not duplicate its native checkpoint")
  assert.match(projectHistory(h.state.rows).messages[0].content[0].text, /kept facts/)
  assert.match((await h.store.getCheckpoint("c1")).episode.summary, /kept facts/)
  assert.match(result.summary, /Older episodes and exact evidence/)
})

test("the budget gate arms at the crossing and pays it at the next build", async () => {
  const h = harness({ idle: false, budget: 40 })
  h.state.rows = [user("u", "x".repeat(800))]
  await armGate(h)
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await setImmediate()
  assert.equal(h.state.compact, 1, "the next build closes the gate and compacts")
})

test("the actual cut, not the gate, generates a handoff covering every later suffix", async () => {
  const h = harness({ idle: false, budget: 40 })
  // Seed one cut so the gate window has a structured prior working state to patch.
  const seed = await compactRows(h, [user("u1", "seed work"), running("c1")])
  assert.equal(h.state.prompts.length, 1, "the seed generated inline")
  addCheap(h)
  await saveModel(h, { mode: "specific", model: cheap })
  await h.controller.onCompactionFinished("s")
  h.state.rows = [completed("c1", seed), user("u", "x".repeat(800))]
  await armGate(h)
  assert.equal(h.state.stateless.length, 0, "opening a gate never generates speculatively")
  h.state.rows.push(assistant("suffix", "NEW_FINDING_AFTER_GATE"), user("new-constraint", "NEW_USER_CONSTRAINT_AFTER_GATE"))
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await setImmediate()
  assert.equal(h.state.compact, 1, "the next build closes the gate")
  h.state.rows = [...h.state.rows, running("c2")]
  const item = event()
  await h.controller.onCompaction(item)
  assert.ok(item.result, "the actual cut commits its own handoff")
  assert.equal(h.state.prompts.length, 1, "the commit added no inline generation")
  assert.equal(h.state.stateless.length, 1, "only the actual cut generates")
  assert.match(h.state.stateless[0].prompt, /NEW_FINDING_AFTER_GATE/)
  assert.match(h.state.stateless[0].prompt, /NEW_USER_CONSTRAINT_AFTER_GATE/)
  const episode = (await h.store.getCheckpoint("c2")).episode
  assert.equal(episode.id, "E2", "the episode id is allocated at the cut")
  assert.deepEqual(episode.rowIDs, ["u", "suffix", "new-constraint"], "coverage matches the supplied transcript")
  await setImmediate()
  assert.deepEqual(await h.store.getGateStats(), { gates: 1, silent: 0, continued: 1, repaid: 0, spikeHeld: 0, checkpoints: 0, capacity: 0 })
})

test("concurrent/repeated hooks for one cut reuse one durable checkpoint", async () => {
  const h = harness({ idle: false, budget: 40 })
  const seed = await compactRows(h, [user("u1", "seed work"), running("c1")])
  h.controller.onCompactionFinished("s")
  h.state.rows = [completed("c1", seed), user("u", "x".repeat(800))]
  await armGate(h)
  assert.equal(h.state.stateless.length, 0, "the gate makes no model request")
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await setImmediate()
  assert.equal(h.state.compact, 1)
  h.state.rows = [...h.state.rows, running("c2")]
  const item = event(), repeated = event()
  await Promise.all([h.controller.onCompaction(item), h.controller.onCompaction(repeated)])
  assert.ok(item.result, "the close still produces a handoff")
  assert.deepEqual(repeated.result, item.result)
  assert.equal(h.state.prompts.length, 2, "the seed plus one actual-cut generation")
  const reloaded = event()
  await createController(h.ctx).onCompaction(reloaded)
  assert.deepEqual(reloaded.result, item.result, "the durable checkpoint also survives reload")
  assert.equal(h.state.prompts.length, 2)
  await setImmediate()
  assert.deepEqual(await h.store.getGateStats(), { gates: 1, silent: 0, continued: 1, repaid: 0, spikeHeld: 0, checkpoints: 0, capacity: 0 })
})

test("an open gate admits checkpoint_now normally, including a direct working-state edit", async () => {
  for (const direct of [false, true]) {
    const h = harness({ idle: false, budget: 40 })
    const seed = await compactRows(h, [user("u1", "seed work"), running("c1")])
    await h.controller.onCompactionFinished("s")
    h.state.rows = [completed("c1", seed), user("u", "x".repeat(800))]
    await armGate(h)
    const { output } = await publishCheckpoint(h, direct ? edit({ ...h.state.handoff.working, next: ["Verify the new direct checkpoint"] }) : {}, false)
    assert.match(output, /Prepared:/, "a gate is not an already admitted cut")
    assert.equal(h.state.compact, 0, "staging holds the cut for the model's next action")
    await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
    await setImmediate()
    assert.equal(h.state.compact, 0, "the consumed gate cannot request a second cut")
    const result = await compactRows(h, [...h.state.rows, running("c2")])
    assert.equal(h.state.stateless.length, 0)
    assert.equal(h.state.prompts.length, direct ? 1 : 2, "only an empty call asks the compactor to generate")
    assert.equal(result.metadata.nextdcp.author, direct ? "main" : "compactor")
    if (direct) assert.deepEqual((await h.store.getCheckpoint("c2")).working.next, ["Verify the new direct checkpoint"])
    await setImmediate()
    assert.equal((await h.store.getGateStats()).checkpoints, 1)
  }
})

test("notice: system restores the legacy system-part placement without a tail message", async () => {
  const legacy = harness({ idle: false, budget: 40, notice: "system" })
  legacy.state.rows = [user("u", "x".repeat(800))]
  const request = { ...event(), messages: projectHistory(legacy.state.rows).messages }
  await legacy.controller.onContext(request)
  await setImmediate()
  assert.equal(legacy.state.compact, 0, "the crossing still arms instead of compacting")
  assert.equal(request.messages.length, projectHistory(legacy.state.rows).messages.length, "the fallback appends no message")
  assert.match(request.system.at(-1)?.text ?? "", /Compaction budget gate/)
})

test("gate outcomes are counted per session, and telemetry failures never gate a trigger", async () => {
  const zeros = { gates: 0, silent: 0, continued: 0, repaid: 0, spikeHeld: 0, checkpoints: 0, capacity: 0 }
  const h = harness({ idle: false, budget: 40 })
  h.state.rows = [user("u", "x".repeat(800))]
  await armGate(h)
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await setImmediate()
  assert.deepEqual(await h.store.getGateStats(), { ...zeros, gates: 1, continued: 1 })
  // A failed round repays its consumed crossing.
  const repaid = harness({ idle: false, budget: 40 })
  repaid.state.rows = [user("u", "x".repeat(800))]
  await armGate(repaid)
  repaid.controller.onRoundEnded("s")
  await setImmediate()
  assert.deepEqual(await repaid.store.getGateStats(), { ...zeros, gates: 1, repaid: 1 })
  // Without a round stamp the crossing cannot arm and compacts silently.
  const silent = harness({ idle: false, budget: 40 })
  silent.state.rows = [user("u", "x".repeat(800))]
  silent.state.info = { model }
  await silent.controller.onContext({ ...event(), messages: projectHistory(silent.state.rows).messages })
  await setImmediate()
  assert.equal(silent.state.compact, 1)
  assert.deepEqual(await silent.store.getGateStats(), { ...zeros, silent: 1 })
  // A broken stats write is reported and swallowed; the silent trigger still fires.
  const broken = harness({ idle: false, budget: 40 })
  broken.state.rows = [user("u", "x".repeat(800))]
  broken.state.info = { model }
  broken.storage.fail = (key) => key.includes("gate-stats")
  await broken.controller.onContext({ ...event(), messages: projectHistory(broken.state.rows).messages })
  await setImmediate()
  assert.equal(broken.state.compact, 1, "the silent trigger fires despite the stats failure")
})

test("successive main edits update the latest canonical state in the same round without generation", async () => {
  const h = harness({ idle: false, budget: false })
  const seed = await compactRows(h, [user("u1", "work so far"), running("c0")])
  await h.controller.onCompactionFinished("s")
  h.state.rows = [completed("c0", seed), user("u2", "continue")]
  h.state.failGenerate = h.state.failStateless = true
  const first = edit({ state: ["First verified main-model update"], next: ["First next action"] })
  assert.match((await publishCheckpoint(h, first)).output, /Prepared:.*Validated working-state edit staged/)
  assert.equal(await h.store.getCheckpoint("c1"), undefined, "admission is not a committed handoff")
  const result = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(result.metadata.nextdcp.author, "main")
  const saved = await h.store.getCheckpoint("c1")
  assert.equal(saved.author, "main")
  assert.deepEqual(saved.working, { ...h.state.handoff.working, ...first.working })
  assert.equal(saved.episode.summary, first.archive)
  assert.deepEqual(saved.episode.rowIDs, ["u2", "assistant"])
  assert.match(await h.store.getRow("assistant"), /checkpoint_now/, "the edit publication is archived like any other original")
  assert.match(result.summary, /Conclusions of the last cut \(E2\):\nCurrent work and exact next action\./, "the main model's own conclusions ride into the next context")
  await h.controller.onCompactionFinished("s")
  h.state.rows = [completed("c1", result)]
  const second = edit({ next: ["Second next action"] })
  assert.match((await publishCheckpoint(h, second, true, { ...toolContext, messageID: "assistant-2", id: "checkpoint-2" })).output, /Prepared:/)
  const next = await compactRows(h, [...h.state.rows, running("c2")])
  assert.deepEqual((await h.store.getCheckpoint("c2")).working, { ...saved.working, next: ["Second next action"] }, "the base includes the first main edit, not just the last compactor output")
  assert.equal(h.state.compact, 0, "both checkpoints applied through their staged cuts, not host admissions")
  assert.equal(h.state.prompts.length, 1, "only the original seed generated")
  assert.equal(h.state.stateless.length, 0)
  const repeated = event(), reloaded = event()
  await h.controller.onCompaction(repeated)
  await createController(h.ctx).onCompaction(reloaded)
  assert.deepEqual(repeated.result, next)
  assert.deepEqual(reloaded.result, next, "durable main authorship and rendering survive reload")
  assert.equal(h.state.prompts.length, 1)
  await setImmediate()
  assert.equal((await h.store.getGateStats()).checkpoints, 2)
})

test("checkpoint_now registers approval-free beside recall, and model-facing copy names no product", async () => {
  const h = harness({ idle: false, budget: 40 })
  const cleanup = await setup(h.ctx)
  try {
    const tool = h.state.tools.get("checkpoint_now")
    assert.equal(tool.description, CHECKPOINT_NOW_DESCRIPTION)
    assert.deepEqual(tool.options, { codemode: false })
    assert.equal(tool.input.required, undefined)
    assert.equal(tool.input.additionalProperties, undefined, "0.47.0: open, so a stray key reaches the refusal that names it")
    assert.deepEqual(tool.input, CHECKPOINT_INPUT)
    assert.deepEqual(Object.keys(tool.input.properties), ["archive", "working", "retire"])
    assert.equal(h.state.tools.get("recall").input.additionalProperties, undefined, "recall's schema is open too: a stray key reaches the refusal that names it")
    assert.equal(h.state.permissions.length, 0, "registration prompts no permission")
    for (const text of [CHECKPOINT_NOW_DESCRIPTION, RECALL_DESCRIPTION, budgetGateNotice(12_345, 60_000, 200_000), budgetGateNotice(12_345, 60_000)])
      assert.ok(!text.includes("NextDCP"), "model-facing copy names no product")
    assert.doesNotMatch(RECALL_DESCRIPTION, /Compaction budget|checkpoint_now/, "recall does not repeat the checkpoint tool's scheduling instructions")
    assert.match(budgetGateNotice(12_345, 60_000, 200_000), /~6% of the 200000-token window/)
    assert.ok(!/-token window/.test(budgetGateNotice(12_345, 60_000)), "the window clause is omitted when unknown")
  } finally { cleanup() }
})

test("failed checkpoint admission is explicit, retryable, and cannot leak an unadmitted edit", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work so far")]
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  h.state.failAdmission = true
  const staged = (await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "UNADMITTED_EDIT_MUST_NOT_COMMIT" }), false)).output
  assert.match(staged, /^Prepared:/)
  assert.doesNotMatch(staged, /conversation is archived|Checkpointing now/)
  assert.equal(h.state.compact, 0, "staging admits nothing; the failure surfaces at the apply")
  h.state.rows.push(continuation("step-next"))
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await setImmediate()
  assert.equal(h.state.compact, 1)
  assert.equal((await h.store.getGateStats()).checkpoints, 0, "a staged cut that never landed is not counted")
  assert.match(await h.storage.get("sessions/s/model/warning"), /staged checkpoint could not be applied/, "the refused apply is explicit")
  h.state.failAdmission = false
  const retry = await h.controller.checkpointNow({}, toolContext)
  assert.match(retry, /Prepared:.*Not yet committed/, "a refused apply permits re-staging")
  h.state.rows.push(running("c1"))
  const cut = event()
  await h.controller.onCompaction(cut)
  assert.equal(cut.result.metadata.nextdcp.author, "compactor")
  assert.doesNotMatch(cut.result.summary, /UNADMITTED_EDIT_MUST_NOT_COMMIT/)
  assert.ok(!("queued" in generationData(h.state.prompts.at(-1))), "a refused edit is not attached as a later relevance signal")
  await setImmediate()
  assert.equal((await h.store.getGateStats()).checkpoints, 1, "only the checkpoint that actually landed is counted")
})

test("concurrent checkpoint calls share one staging; a rejected apply is explicit and retryable", async () => {
  for (const fail of [false, true]) {
    const h = harness({ idle: false, budget: false }), entered = deferred(), release = deferred()
    h.state.rows = [user("u1", "work so far")]
    h.ctx.session.compact = async () => {
      h.state.compact++
      entered.resolve()
      await release.promise
      if (fail) throw new Error("SECRET host rejection")
    }
    const first = h.controller.checkpointNow({}, toolContext)
    const second = h.controller.checkpointNow({}, toolContext)
    const outputs = await Promise.all([first, second])
    assert.match(outputs[0], /Prepared:/)
    assert.match(outputs[1], /^Already pending: a staged checkpoint is waiting for your next action./)
    assert.ok(outputs.every((text) => !text.includes("SECRET")))
    assert.equal(h.state.compact, 0, "staging admits nothing")
    // The host records the assistant message that carried the call; the model's next
    // tool steps apply the staged cut once, and concurrent peeks share its admission.
    const boundary = publication({}, toolContext)
    boundary.content[0].state = { status: "completed", input: {}, content: [{ type: "text", text: outputs[0] }] }
    h.state.rows.push(boundary, continuation("step-a"), continuation("step-b"))
    await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
    await entered.promise
    await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
    await setImmediate()
    assert.equal(h.state.compact, 1, "the shared admission never double-cuts")
    release.resolve()
    await setImmediate()
    if (fail) {
      assert.match(await h.storage.get("sessions/s/model/warning"), /staged checkpoint could not be applied/, "rejection is explicit, never silent")
      assert.match(await h.controller.checkpointNow({}, toolContext), /^Prepared:/, "a rejected apply permits re-staging")
    } else assert.equal(await h.storage.get("sessions/s/model/warning"), undefined, "a clean apply warns nothing")
    assert.ok(!(await h.storage.get("sessions/s/model/warning") ?? "").includes("SECRET"), "host errors never leak verbatim")
  }
})

test("checkpoint guard, cooldown, and duplicate-boundary refusal are distinct and never claim completion", async () => {
  const pending = harness({ idle: 1, budget: false })
  pending.state.rows = [user("u1", "work before an admitted idle request")]
  await resume(pending)
  assert.match(await pending.controller.checkpointNow({}, toolContext), /^Already pending:.*guarded as pending; completion is not confirmed/)
  assert.equal(pending.state.compact, 1)
  await pending.controller.onIdle("s") // Clears a stale guard without erasing the duplicate-attempt marker.
  assert.match(await pending.controller.checkpointNow({}, toolContext), /^Not admitted: A recent request covered this same boundary/)
  assert.equal(pending.state.compact, 1)
  await pending.controller.onCompactionFinished("s", true)
  assert.match(await pending.controller.checkpointNow({}, toolContext), /^Not admitted: A failed cut is cooling down/)
  assert.equal(pending.state.compact, 1)
})

test("an edit past the memory ceiling is refused with its repair and stages nothing", async () => {
  const h = harness({ idle: false, budget: false, memory: { budget: 100 } })
  h.state.rows = [user("u1", "work")]
  const input = { archive: `Title: Large edit\n${"coldnote ".repeat(600)}`, working: { ...h.state.handoff.working, state: [`${"😀".repeat(2_100)}${"verified state ".repeat(3_000)}END`] } }
  const { output } = await publishCheckpoint(h, input)
  assert.match(output, /^Not admitted: the merged state is ~\d+ tokens, above the 100 ceiling by ~\d+, and the archive note ~\d+, above it on its own by ~\d+: cut at least ~\d+, more rather than less; heaviest: state ~\d+ \(1 item\), next ~\d+ \(1 step\); move reference detail \(tables, payloads, geometry\) into a file and keep its path, and the archive note to its 150-word target, then re-send the changed fields and the archive alone, both shorter — the fields you leave out carry from this edit, so send a field, shorter or empty, to shrink the state — or send \{\} for compactor generation\. Nothing was truncated or requested\.$/,
    "each document's overshoot, then the state's heaviest sections by weight — at a twentieth of the ceiling even one step is heavy; the overshoot outweighs any one of them, so no field lands alone and the levers stay the plain re-send; the note stands apart from them with its one lever")
  const [, by, noteBy, cut] = output.match(/ceiling by ~(\d+), and the archive note ~\d+, above it on its own by ~(\d+): cut at least ~(\d+)/)
  assert.equal(cut, by, "the cut asked is the overshoot")
  assert.ok(!output.includes("coldnote") && !output.includes("verified state"), "the refusal names sizes, never the payload")
  assert.equal(await h.storage.get("sessions/s/model/warning"), undefined, "the refusal is the tool result, never a warning")
  assert.match(await h.controller.checkpointNow({}, toolContext), /^Prepared:/, "nothing was staged by a refused edit")
  assert.ok(!JSON.stringify(CHECKPOINT_INPUT).includes("maxLength"), "no arbitrary edit-string cap is advertised")
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /Admission is not completion/)
})

test("an edit whose archive note alone is over the ceiling is refused with its one lever, the state said to fit, and keeps what its step allows: a kept base takes the archive's retry, a staged edit stands, a step that cannot carry a cut keeps nothing", async () => {
  const wide = `Title: Wide conclusions\n${"conclusion ".repeat(900)}`
  const sending = (h) => ({ archive: wide, working: { ...h.state.handoff.working, objective: "Ship the note" } })
  /** The refusal's head, its numbers checked against each other: the overshoot is the note's own. */
  const head = (output) => {
    const [, note, over, size] = output.match(/^Not admitted: the archive note is ~(\d+) tokens, above the 2000 ceiling on its own by ~(\d+) — the working state fits \(~(\d+) tokens\): (.*)$/) ?? []
    assert.ok(note, `the note's own refusal: ${output}`)
    assert.equal(Number(over), Number(note) - 2000, "the overshoot is the note's, on its own")
    assert.ok(Number(note) > 2000 && Number(size) < 1500, "the note alone is over; the state is small")
    return `Not admitted: the archive note is ~${note} tokens, above the 2000 ceiling on its own by ~${over} — the working state fits (~${size} tokens): ${NOTE_LEVER}`
  }
  // Base kept: the retry sends the archive alone, to its landing — the state's rule, on its own overshoot — and the rest carries.
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "Ship the note.")]
  const refused = await publishCheckpoint(h, sending(h))
  const head_ = head(refused.output)
  const [, at, now] = refused.output.slice(head_.length).match(/^, then send the archive alone at ~(\d+) tokens or less \(now ~(\d+)\), leaving the other fields out — they carry from this edit: \{"archive":"Title: <name>\\n…"\} — or send \{\} for compactor generation\. Nothing was truncated or requested\.$/) ?? []
  const note = Number(/~(\d+) tokens/.exec(head_)[1])
  assert.ok(at, `the archive's retry over the kept base: ${refused.output}`)
  assert.equal(now, String(note), "the note as the refusal's head named it")
  assert.equal(Number(at), Math.floor((note - ((note - 2000) + Math.max(200, (note - 2000) / 2))) / 10) * 10,
    "the landing: the state's rule on the note's own overshoot — it and half of it again or 200, whichever is larger, out, to tens")
  assert.equal(h.state.prompts.length + h.state.stateless.length, 0, "a refusal generates nothing")
  const retry = await publishCheckpoint(h, { archive: "Title: Narrowed conclusions\nConclusions stay short." }, true, callAt(2))
  assert.match(retry.output, /^Prepared: the compact state is staged at this step boundary\. Built over the refused edit of this round: .*edit staged — Merged state: .*; archive note ~\d+, counted apart\. Continue with/,
    "the archive alone is the retry; the rest carries from the refused edit")
  await compactRows(h, [...h.state.rows, running("c1")])
  const saved = await h.store.getCheckpoint("c1")
  assert.equal(saved.episode.summary, "Title: Narrowed conclusions\nConclusions stay short.", "the retry's archive is the cut's")
  assert.equal(saved.working.objective, "Ship the note", "the refused edit's working is what the retry built on")

  // Over a staged edit it stands and its cut lands anyway: no retry is offered over it.
  const staged = harness({ idle: false, budget: false })
  staged.state.rows = [user("u1", "work")]
  assert.match((await publishCheckpoint(staged, edit({ ...staged.state.handoff.working, objective: "FIRST_STANDS" }))).output, /edit staged/)
  const overStaged = await publishCheckpoint(staged, sending(staged), true, callAt(2))
  assert.equal(overStaged.output, `${head(overStaged.output)}. The earlier staged edit stands and its cut lands at your next step. Nothing was truncated or requested.`)
  const cut = await compactRows(staged, [...staged.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "main")
  assert.match(cut.summary, /FIRST_STANDS/, "the first staging's cut applies, not the refused re-stage")

  // A step that cannot carry a cut keeps no base: nothing carries, and the refusal says both.
  const bare = harness({ idle: false, budget: false })
  bare.state.rows = [user("u1", "work")]
  const bash = [{ type: "tool", id: "sh", name: "bash", state: { status: "completed", input: { command: "ls" } } }]
  const none = await publishCheckpoint(bare, sending(bare), true, toolContext, bash)
  assert.equal(none.output, `${head(none.output)}: the bash beside it is not a file edit or write; send the checkpoint again as the only call of a step. Nothing carries from this edit: send it whole and shorter. Nothing was truncated or requested.`)
  assert.match((await publishCheckpoint(bare, { working: { objective: "Ship the note" } }, true, callAt(2))).output, /^Not admitted: an authored edit needs archive conclusions/,
    "no base: the next call stands on the committed state")
})

test("an edit over in both documents is refused once — the note riding the state's clause, with the one call repairing both — and is judged before any spill: a state that would have spilled writes nothing", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "Ship both.")]
  await spillHome(async (home) => {
    const input = { archive: `Title: Wide conclusions\n${"conclusion ".repeat(900)}`, working: { ...h.state.handoff.working, objective: "Ship both", state: [spillItem(1990), spillItem(1500)] } }
    const { output } = await publishCheckpoint(h, input)
    const [, size, by, note, noteBy, asked, state, at, now, archiveAt, archiveNow] = output.match(/^Not admitted: the merged state is ~(\d+) tokens, above the 2000 ceiling by ~(\d+), and the archive note ~(\d+), above it on its own by ~(\d+): cut at least ~(\d+), more rather than less; heaviest: state ~(\d+) \(2 items\); move reference detail \(tables, payloads, geometry\) into a file and keep its path, and the archive note to its 150-word target, then send state and the archive alone — state at ~(\d+) tokens or less \(now ~(\d+)\), the archive at ~(\d+) tokens or less \(now ~(\d+)\) — leaving the other fields out — they carry from this edit: \{"working":\{"state":\[…\]\},"archive":"Title: <name>\\n…"\} — or send \{\} for compactor generation\. Nothing was truncated or requested\.$/) ?? []
    assert.ok(size, `one refusal for both documents, with the one call: ${output}`)
    assert.equal(asked, by, "the cut asked is the state's overshoot")
    assert.equal(Number(by), Number(size) - 2000)
    assert.equal(Number(noteBy), Number(note) - 2000, "the note's own overshoot, beside the state's")
    assert.equal(now, state, "the field's size as the line above weighed it")
    assert.equal(archiveNow, note, "and the note's")
    assert.equal(Number(at), Math.floor((Number(state) - Number(by) - Math.max(200, Number(by) / 2)) / 10) * 10, "the field's landing: the state's rule")
    assert.equal(Number(archiveAt), Math.floor((Number(note) - (Number(noteBy) + Math.max(200, Number(noteBy) / 2))) / 10) * 10, "the archive's landing: the same rule on its own overshoot")
    assert.doesNotMatch(output, /Spilled/, "no batch was written, so none is named")
    await assert.rejects(stat(join(home, "opencode", "nextdcp", "spill", "s.md")), "the note is judged first: an edit refused for it writes no batch, though its state would have spilled")
    assert.equal(h.state.prompts.length + h.state.stateless.length, 0, "a refusal generates nothing")
  })
})

test("a large merged state under the ceiling commits unchanged without regeneration; its result states the size alone, and the cut's note carries the zone line", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  // 200 emoji beside 420 × 16 characters render to ~1.7k estimated tokens: past three quarters of the 2k ceiling, under it.
  const input = { archive: "Title: Large edit\nConclusions stay short.", working: { ...h.state.handoff.working, state: [`${"😀".repeat(200)}${"verified state ".repeat(420)}END`] } }
  const { output } = await publishCheckpoint(h, input)
  assert.match(output, new RegExp(`Prepared:.*edit staged — Merged state: 1 state, 1 next, 0 kept rules \\(none new\\), ~1\\d{3} tokens, ~\\d+ under the 2000 ceiling; archive note ~\\d+, counted apart\\. Continue with`), "in the zone the result names the distance, as a fact")
  assert.doesNotMatch(output, /target/, "a result states a size; what to shed is said where the next edit's author reads it")
  const result = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(result.metadata.nextdcp.author, "main")
  assert.deepEqual((await h.store.getCheckpoint("c1")).working, input.working)
  assert.equal((await h.store.getCheckpoint("c1")).episode.summary, input.archive.trim())
  assert.match(result.summary, /END/)
  assert.match(result.summary, /Conclusions of the last cut \(E1\):\nConclusions stay short\./)
  // Past three quarters of the ceiling the next context reads the distance and where the weight sits —
  // for a main-authored cut too: a result lives one or two requests, and its digest was cut away before
  // fourteen of sixteen near misses.
  assert.match(result.summary, /\n\nLast cut: The working state is ~1[5-9]\d{2} tokens, ~\d+ under the 2000 ceiling, the archive note ~\d+ counted apart; heaviest: state ~\d+ \(1 item\)\.$/)
  assert.equal(h.state.prompts.length + h.state.stateless.length, 0)
  assert.equal(await h.storage.get("sessions/s/model/warning"), undefined, "size is a fact, never a warning")
  // A cut re-entered while its row still runs re-renders the same bytes from the record alone.
  const rerendered = event()
  await h.controller.onCompaction(rerendered)
  assert.equal(rerendered.result.summary, result.summary, "the stored summary is reproduced from durable records, findings included")
  assert.deepEqual(rerendered.result.metadata, result.metadata)
  await h.controller.onCompactionFinished("s")
  // A tiny patch is measured together with its carried-forward state.
  h.state.rows = [completed("c1", result)]
  const second = await publishCheckpoint(h, edit({ next: ["Measure the whole merged state"] }), true, { ...toolContext, messageID: "second", id: "second-cut" })
  assert.match(second.output, /~1\d{3} tokens(?:, ~\d+ under the 2000 ceiling)?; archive note ~\d+, counted apart\. Continue with/, "a tiny patch is measured together with its carried-forward state")
  await compactRows(h, [...h.state.rows, running("c2")])
  assert.deepEqual((await h.store.getCheckpoint("c2")).working.state, input.working.state)
  assert.equal(h.state.prompts.length + h.state.stateless.length, 0)
})

test("a state in the zone carries its distance and heaviest sections into the next context; the archive note rides apart, its weight named and its own distance past three quarters", async () => {
  const cut = async (archive, repeat = 200) => {
    const h = harness()
    h.state.handoff.archive = archive
    h.state.handoff.working.state = [`${"verified state ".repeat(repeat)}END`]
    const result = await compactRows(h, [user("u1", "work"), running("c1")])
    assert.equal(result.metadata.nextdcp.author, "compactor")
    return { h, result }
  }
  const lean = await cut(harness().state.handoff.archive)
  assert.doesNotMatch(lean.result.summary, /Last cut:/, "the state alone is below the zone")
  // A note is its own document under the ceiling: 300 × 11 characters of conclusions beside the small
  // state are neither its weight nor its distance, and move it into no zone. The main model saw no tool
  // result for a compactor's state — the note's weight reaches it through the zone line, once the state is in the zone.
  const apart = await cut(`Title: Wider conclusions\n${"conclusion ".repeat(300)}`)
  assert.doesNotMatch(apart.result.summary, /Last cut:/, "a wide note moves no small state into the zone")
  // 420 × 15 characters render to ~1.6k tokens: past three quarters of the 2k ceiling, under it.
  const { h, result } = await cut(harness().state.handoff.archive, 420)
  assert.match(result.summary, /\n\nLast cut: The working state is ~1[5-9]\d{2} tokens, ~\d+ under the 2000 ceiling, the archive note ~\d+ counted apart; heaviest: state ~\d+ \(1 item\)\.$/,
    "the note's weight rides apart from the state's distance, never among its heavy sections")
  const rerendered = event()
  await h.controller.onCompaction(rerendered)
  assert.equal(rerendered.result.summary, result.summary, "the zone line is re-rendered from the record alone")
  const [, size, under] = result.summary.match(/The working state is ~(\d+) tokens, ~(\d+) under the 2000 ceiling/)
  assert.equal(Number(size) + Number(under), 2000, "the distance is to the ceiling")
  // The note's own distance, past three quarters of the same ceiling, is named beside the state's — apart.
  const both = await cut(`Title: Wider conclusions\n${"conclusion ".repeat(600)}`, 420)
  assert.match(both.result.summary, /\n\nLast cut: The working state is ~1[5-9]\d{2} tokens, ~\d+ under the 2000 ceiling, the archive note ~1[5-9]\d{2} counted apart, ~\d+ under the 2000 ceiling; heaviest: state ~\d+ \(1 item\)\.$/)
})

test("a state in the zone with heavy rules weighs the author's sections alone: the note names the rules' weight apart, and never them as a lever", async () => {
  const rules = Array.from({ length: 12 }, (_, at) => `Release step ${at + 1} stays in the checklist, with the reason it exists and the name of its owner.`)
  const h = harness()
  // Twelve rules render ~270 tokens beside the state and the note, each counted apart — so the state
  // alone fills the zone: 420 × 15 characters render to ~1.6k tokens, past three quarters of the 2k ceiling.
  h.state.handoff.working.constraints = rules.map((rule) => ({ rule, quote: rule }))
  h.state.handoff.working.state = [`${"verified state ".repeat(420)}END`]
  h.state.handoff.archive = `Title: Wider conclusions\n${"conclusion ".repeat(50)}`
  h.state.rows = [user("u1", rules.join(" ")), running("c1")]
  const result = await compactRows(h, h.state.rows)
  assert.match(result.summary, /\n\nLast cut: The working state is ~1[5-9]\d{2} tokens, ~\d+ under the 2000 ceiling, the kept rules ~\d+ counted apart, the archive note ~\d+ counted apart; heaviest: state ~\d+ \(1 item\)\.$/,
    "the note names the author's heavy sections by weight and the rules' weight apart; the rules are no lever to aim and give their place to a section the author can move")
  assert.doesNotMatch(result.summary, /rules ~\d+ \(|retire only|replaces|kept whole|riding whole/, "the note rides every cut of a long session: no constant lever there")
  assert.match(result.summary, /Release step 12/, "the rules themselves ride whole")
})

test("malformed edits are refused before admission, and a first seed needs the objective or {}", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  for (const [input, problem] of [
    [{ keep: "obsolete API" }, /unknown keep; expect archive, working, retire/],
    // A first seed's missing objective carries its repair for the author, who reads a refusal once.
    [edit({ next: ["Partial without a base"] }), /working\.objective is required because no prior working state can supply it: add working\.objective to this edit and send it again — the user's goal in one sentence; or send \{\} for compactor generation; your archive and working kept for this round: send \{"working":\{"objective":"…"\}\} alone\.$/],
    [edit({ ...h.state.handoff.working, state: "not a list" }), /state must be a string list/],
    [{ ...edit(h.state.handoff.working), retire: "no" }, /retire must be an array/],
  ]) {
    const output = await h.controller.checkpointNow(input, toolContext)
    assert.match(output, /^Not admitted: /, JSON.stringify(input))
    assert.match(output, problem)
    assert.equal(h.state.compact, 0)
  }
  assert.match(await h.controller.checkpointNow({}, toolContext), /Prepared:.*compactor will generate/)
  assert.equal((await compactRows(h, [...h.state.rows, running("c1")])).metadata.nextdcp.author, "compactor")
  // A withdrawal the edit cannot prove is one dropped entry, never a failed edit.
  const other = harness({ idle: false, budget: false })
  other.state.rows = [user("u1", "work")]
  const loose = { ...edit(other.state.handoff.working), retir: [{ constraint: "Never standing.", quote: "some user words" }, { constraint: "Also never standing.", quote: "some user words" }] }
  assert.match((await publishCheckpoint(other, loose)).output,
    /^Prepared:.*edit staged — Merged state: 0 state, 1 next, 0 kept rules \(none new\), ~\d+ tokens; archive note ~\d+, counted apart\. Keys read as their fields: retir as retire\. Dropped from the edit: retirement "Never standing\." \(not a current standing rule\); retirement "Also never standing\." \(not a current standing rule\)\./)
})

test("a first seed may carry only the objective; an untitled note is named and an unknown reference dropped; a note-less edit is refused by name", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  const seeded = await publishCheckpoint(h, { archive: "Missing title", working: { objective: "Continue current work", references: [{ id: "E999", why: "not available" }] } })
  assert.match(seeded.output, /Prepared:.*edit staged — Merged state: 0 state, 0 next, 0 kept rules \(none new\), ~\d+ tokens\. Dropped from the edit: reference "E999" \(not an archived episode id\)\./, "only the unknown reference is dropped, and it is named; a note that is a title alone rides with no conclusions, so it is not named")
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "main")
  const saved = await h.store.getCheckpoint("c1")
  assert.equal(saved.episode.summary, "Title: Missing title", "an untitled note takes its opening line as the title")
  assert.deepEqual(saved.working, { objective: "Continue current work", constraints: [], state: [], next: [], references: [] })
  // An edit without a note carries no conclusions: refused by name, nothing staged, then re-sent with them.
  await h.controller.onCompactionFinished("s")
  h.state.rows = [completed("c1", cut)]
  const noteless = await publishCheckpoint(h, { working: { next: ["Verify the release"] } }, true, { ...toolContext, messageID: "second", id: "second-cut" })
  assert.match(noteless.output, /^Not admitted: an authored edit needs archive conclusions: 'Title: <name>' first line, then target 150 words on what you concluded and why, what you ruled out, what is still unsure; your working is kept for this round: send \{"archive":"…"\} alone; \{\} asks the compactor to generate instead\.$/)
  const resent = await publishCheckpoint(h, { archive: "Title: Release verified\nTests pass; the tag is not pushed yet.", working: { next: ["Verify the release"] } }, true, { ...toolContext, messageID: "third", id: "third-cut" })
  assert.match(resent.output, /^Prepared:.*Validated working-state edit staged — Merged state: 0 state, 1 next, 0 kept rules \(none new\), ~\d+ tokens; archive note ~\d+, counted apart\. Continue with/, "the re-send stages over nothing: the refusal left no earlier staging")
  await compactRows(h, [...h.state.rows, running("c2")])
  const next = await h.store.getCheckpoint("c2")
  assert.equal(next.episode.summary, "Title: Release verified\nTests pass; the tag is not pushed yet.", "the cut carries the re-sent conclusions")
  assert.equal(next.author, "main")
  assert.equal(h.state.prompts.length + h.state.stateless.length, 0)
})

/** A round over a committed state, for the calls a kept working run through: the kept sentence's
 *  repair — the archive alone — needs a state to carry the objective from. Each call gets its own publication. */
const asideHarness = async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [completed("c0", await compactRows(h, [user("u1", "seed work"), running("c0")])), user("u2", "work")]
  return h
}
const NOTE = "Title: Design settled\nThe reviews settled the design, so the faster path was ruled out; the release date is still unsure."
const NEEDS_CONCLUSIONS = "an authored edit needs archive conclusions: 'Title: <name>' first line, then target 150 words on what you concluded and why, what you ruled out, what is still unsure"
const KEPT = (fields = "working is") => new RegExp(`^Not admitted: ${NEEDS_CONCLUSIONS}; your ${fields} kept for this round: send \\{"archive":"…"\\} alone; \\{\\} asks the compactor to generate instead\\.$`)
const STAGED_OVER = "Prepared: the compact state is staged at this step boundary."
const VALIDATED = "Validated working-state edit staged — "
/** A composed result: what carried from the kept edit — a plural takes "carry" — then the digest. */
const COMPOSED = (carried) => `${STAGED_OVER} Composed with the edit kept from the earlier call of this round: ${carried}. ${VALIDATED}`
const CONTINUE = " Continue with your next tool call: the cut lands there and newer work stays live."
const UNCOMMITTED = " Not yet committed; archived evidence becomes recallable after the cut."
const GONE = (reason) => ` Nothing carries from the edit kept at the refused call earlier: ${reason}; send it again with your next edit.`
/** `{}` over a kept edit: nothing carries from the keep, and the result says so. */
const DROPPED = " The edit kept at the refused call earlier was not used: {} asks the compactor to generate, and nothing carries from it."

test("a working kept at an archive-less refusal composes into the round's next archive-only call, and the cut carries it", async () => {
  for (const [input, opening] of [
    [{ archive: NOTE }, COMPOSED("the state and the lanes carry from it")],
    // A blank working is no working of the call's own.
    [{ archive: NOTE, working: {} }, COMPOSED("the state and the lanes carry from it")],
  ]) {
    const h = await asideHarness(), working = { lanes: [{ lane: "Design", status: "done", evidence: "reviews settled" }], state: ["Fact: the cut carries the kept edit."] }
    assert.match((await publishCheckpoint(h, { working })).output, KEPT(), JSON.stringify(input))
    const { output } = await publishCheckpoint(h, input, true, callAt(2))
    assert.match(output, new RegExp(`^${opening}Merged state: 1 state, 1 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\.[^!]*? Lanes: 1 \\(1 done\\)\\.`), JSON.stringify(input))
    assert.doesNotMatch(output, /The earlier staged edit stands|Re-staged/, "a kept working lends no archive, so nothing was staged before this call")
    const cut = await compactRows(h, [...h.state.rows, running("c1")])
    await h.controller.onCompactionFinished("s")
    const saved = await h.store.getCheckpoint("c1")
    assert.equal(saved.author, "main")
    assert.deepEqual(saved.working.state, working.state, "the cut carries the working the refused call sent")
    assert.deepEqual(saved.working.lanes, working.lanes, "a done lane keeps its evidence")
  }
})

test("the kept working is kept again by a composed call refused for a title-only archive, and composes into the next", async () => {
  const h = await asideHarness()
  await publishCheckpoint(h, { working: { next: ["Verify the release"] } })
  assert.match((await publishCheckpoint(h, { archive: "Title: x" }, true, callAt(2))).output, KEPT())
  assert.match((await publishCheckpoint(h, { archive: NOTE }, true, callAt(3))).output,
    new RegExp(`^${COMPOSED("next carries from it")}Merged state: 0 state, 1 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\.`))
})

test("an archive nested under working is lifted to the root before anything composes: the digest and the cut's note say the read, on a fresh call and a composed one; a root archive beside it, or a value that is no note, keeps the named refusal", async () => {
  const READ = "Keys read as their fields: working\\.archive as archive\\."
  {
    // A fresh call: the note under working is the edit's own archive, and the working it left is the edit's working.
    const h = harness({ idle: false, budget: false })
    h.state.rows = [user("u1", "work")]
    const staged = await publishCheckpoint(h, { working: { archive: NOTE, objective: "Continue current work", next: ["Verify the release"] } })
    assert.match(staged.output, new RegExp(`edit staged — Merged state: 0 state, 1 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\. ${READ} Continue with`),
      "the note is read as the root's, and the key leaves working: nothing else is said of it")
    const cut = await compactRows(h, [...h.state.rows, running("c1")])
    assert.equal(cut.metadata.nextdcp.author, "main", "the cut lands")
    const saved = await h.store.getCheckpoint("c1")
    assert.equal(saved.episode.summary, NOTE, "the lifted note is the episode's")
    assert.deepEqual(saved.working, { objective: "Continue current work", constraints: [], state: [], next: ["Verify the release"], references: [] }, "no archive rides under working")
    assert.match(cut.summary, new RegExp(`\\n\\nLast cut: ${READ}$`), "the cut's note says the read to the next context, whose author sends the key at the root")
  }
  {
    // A working kept at an archive-less refusal, then the retry with its note under working: lifted as the first
    // call was, so the emptied working composes with the kept one.
    const h = await asideHarness()
    assert.match((await publishCheckpoint(h, { working: { next: ["Verify the release"] } })).output, KEPT())
    assert.match((await publishCheckpoint(h, { working: { archive: NOTE } }, true, callAt(2))).output,
      new RegExp(`^${COMPOSED("next carries from it")}Merged state: 0 state, 1 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\. ${READ} Continue with`))
  }
  {
    // The root's own note stands and a nested key that says something is refused by name; a value that is
    // no note lifts nothing, and is refused the same. A blank one is a stray key that says nothing (0.59.0): dropped and named.
    const h = harness({ idle: false, budget: false })
    h.state.rows = [user("u1", "work")]
    const cases = [
      ...[NOTE, 5, "Title: Only a title"].map((value) => [`"${value}" beside a root archive`, { archive: NOTE, working: { archive: value, next: ["Verify the release"] } }]),
      ["a number with no root archive", { working: { archive: 5, objective: "Continue current work", next: ["Verify the release"] } }],
    ]
    for (const [at, [nested, input]] of cases.entries()) {
      assert.match((await publishCheckpoint(h, input, true, callAt(at + 3))).output,
        /^Not admitted: Invalid checkpoint edit schema: archive is a root key: send it beside working, not under it/, nested)
    }
    const blank = await publishCheckpoint(h, { archive: NOTE, working: { archive: " ", objective: "Continue current work", next: ["Verify the release"] } }, true, callAt(7))
    assert.match(blank.output, /^Prepared:.*edit staged — Merged state: 0 state, 1 next, 0 kept rules \(none new\), ~\d+ tokens; archive note ~\d+, counted apart\. Dropped from the edit: key "working\.archive" \(blank: says nothing, and was not read as a field\)\. Continue with/,
      "the root's note stands; the blank nested key costs no round")
  }
})

test("a call's own working and the kept one compose field by field — a said field stands, an omitted one carries and is named; {} over a keep names what it set aside", async () => {
  for (const [input, answer] of [
    // The call's own next stands; its omitted state carries from the kept edit.
    [{ archive: NOTE, working: { next: ["Verify the release"] } }, `${COMPOSED("the state carries from it").slice(STAGED_OVER.length + 1)}Merged state: 1 state, 1 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\.`],
    // A said state replaces the kept one whole: nothing carries, so nothing is said.
    [{ archive: NOTE, working: { state: ["Fact: the call's own."] } }, `${VALIDATED}Merged state: 1 state, 1 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\.`],
    // `{}` composes nothing, and names the keep it set aside.
    [{}, `The compactor will generate the working state at the staged boundary\\.${CONTINUE}${DROPPED}`],
  ]) {
    const h = await asideHarness()
    await publishCheckpoint(h, { working: { state: ["Fact: the kept edit."] } })
    const { output } = await publishCheckpoint(h, input, true, callAt(2))
    assert.match(output, new RegExp(`^${STAGED_OVER} ${answer}`), JSON.stringify(input))
    const later = await publishCheckpoint(h, { archive: NOTE }, true, callAt(3))
    assert.match(later.output, new RegExp(`^${STAGED_OVER} (?:Re-staged over the earlier call of this round: this call's boundary(?: and edit)? replaces? it\\. )?${VALIDATED}Merged state: \\d state, 1 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\.`),
      "the staged state's next step carries into the later call, as any omission does")
    assert.doesNotMatch(later.output, /Composed with|kept from the refused call|kept from the earlier call/, `${JSON.stringify(input)}: the keep is spent by the call that reached it`)
  }
})

test("a kept retire composes the same way, an `[]` carrying it too; a call's own retire replaces the kept one, composing only when a working was kept", async () => {
  const never = (rule) => ({ constraint: rule, quote: "some user words" })
  const one = never("Never standing."), two = never("Also never standing.")
  const dropNote = (rules) => ` Dropped from the edit: ${rules.map((rule) => `retirement "${rule.constraint}" \\(not a current standing rule\\)`).join("; ")}\\.`
  const h = await asideHarness()
  assert.match((await publishCheckpoint(h, { retire: [one] })).output, KEPT("retire is"))
  assert.match((await publishCheckpoint(h, { retire: [one], working: { state: ["Fact: the kept edit."] } }, true, callAt(2))).output, KEPT("working and retire are"), "the later call replaces the kept set whole")
  assert.match((await publishCheckpoint(h, { archive: NOTE }, true, callAt(3))).output,
    new RegExp(`^${COMPOSED("the state and the retirements carry from it")}Merged state: 1 state, 1 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\.${dropNote([one])}`))
  const own = await asideHarness()
  await publishCheckpoint(own, { working: { state: ["Fact: the kept edit."] }, retire: [one] })
  assert.match((await publishCheckpoint(own, { archive: NOTE, retire: [two] }, true, callAt(2))).output,
    new RegExp(`^${COMPOSED("the state carries from it")}Merged state: 1 state, 1 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\.${dropNote([two])}`), "the working kept composes; the retire is the call's own")
  const silent = await asideHarness()
  await publishCheckpoint(silent, { retire: [one] })
  assert.match((await publishCheckpoint(silent, { archive: NOTE, retire: [two] }, true, callAt(2))).output,
    new RegExp(`^${STAGED_OVER} ${VALIDATED}Merged state: 0 state, 1 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\.${dropNote([two])}`), "nothing of the kept set survives an own retire: composed nothing, said nothing")
  // An empty retire carries the kept set, and the result says so.
  const empty = await asideHarness()
  await publishCheckpoint(empty, { retire: [one] })
  assert.match((await publishCheckpoint(empty, { archive: NOTE, retire: [] }, true, callAt(2))).output,
    new RegExp(`^${COMPOSED("the retirements carry from it")}Merged state: 0 state, 1 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\.${dropNote([one])}`), "the kept retirements carry under an empty retire")
})

/** A first seed: no checkpoint stands, so an edit's own objective is the only source of one. */
const firstSeed = () => { const h = harness({ idle: false, budget: false }); h.state.rows = [user("u1", "work")]; return h }
/** The refusal a first seed without an objective meets, with the edit it keeps: `kept` names its parts. */
const NO_OBJECTIVE = (kept) => new RegExp(`^Not admitted: Invalid checkpoint edit schema: working\\.objective is required because no prior working state can supply it: add working\\.objective to this edit and send it again — the user's goal in one sentence; or send \\{\\} for compactor generation; your ${kept} kept for this round: send \\{"working":\\{"objective":"…"\\}\\} alone\\.$`)
const bash = () => [{ type: "tool", id: "sh", name: "bash", state: { status: "completed", input: { command: "ls" } } }]

test("a first seed refused for want of an objective keeps its whole edit — archive, state, next and lanes: the objective alone composes the retry, which names what carries, and the cut carries all of it", async () => {
  const working = { state: ["Fact: the seed's own."], next: ["Verify the release"], lanes: [{ lane: "Design", status: "active", doneWhen: "the reviews settle" }] }
  const h = firstSeed()
  assert.match((await publishCheckpoint(h, { archive: NOTE, working }, true, callAt(1))).output, NO_OBJECTIVE("archive and working"))
  const retried = await publishCheckpoint(h, { working: { objective: "Continue current work" } }, true, callAt(2))
  assert.match(retried.output, new RegExp(`^${COMPOSED("the archive, the state, next and the lanes carry from it")}Merged state: 1 state, 1 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\. Lanes: 1 \\(1 active\\)\\.`),
    "one field sent: every other carried from the refused call, each named")
  await compactRows(h, [...h.state.rows, running("c1")])
  await h.controller.onCompactionFinished("s")
  const saved = await h.store.getCheckpoint("c1")
  assert.equal(saved.author, "main")
  assert.equal(saved.episode.summary, NOTE, "the archive the refused call wrote is the cut's, though the retry sent none")
  assert.deepEqual(saved.working, { objective: "Continue current work", constraints: [], state: working.state, next: working.next, references: [], lanes: working.lanes })
  // The kept archive's age counts from the call that wrote it: the base the composed edit becomes lends it at that age.
  const aged = firstSeed()
  await publishCheckpoint(aged, { archive: NOTE, working }, true, callAt(1))
  assert.match((await publishCheckpoint(aged, { working: { objective: "Continue current work" } }, true, callAt(2), bash())).output,
    new RegExp(`^${STAGED_OVER} Composed with the edit kept from the earlier call of this round: the archive, the state, next and the lanes carry from it\\. Edit not staged: the bash beside it is not a file edit or write\\. The compactor will generate from the staged boundary\\. Your edit is kept for this round:.*compactor generating\\.`),
    "the composed edit is kept as the round's base, the archive it carried in it")
  assert.match((await publishCheckpoint(aged, { working: { state: ["Fact: kept through the base."] } }, true, callAt(3))).output,
    new RegExp(`^${STAGED_OVER} Re-staged over the earlier call of this round: this call's boundary and edit replace it\\. Built over the refused edit of this round: the archive \\(written 2 steps ago\\), the objective, next and the lanes carry from it\\. ${VALIDATED}Merged state: 1 state, 1 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\.`),
    "the archive's age counts from the refused call that wrote it, not from the retry that carried it")
})

test("over a kept working an empty list carries the kept one — `[]` and its JSON text alike, the text said read; a kept reply language carries when absent and clears when sent blank; an archive kept alone composes", async () => {
  for (const [state, read] of [[[], ""], ["[]", " Lists read from text: state \\(0\\)."]]) {
    const h = await asideHarness()
    await publishCheckpoint(h, { working: { state: ["Fact: the kept edit."] } })
    const { output } = await publishCheckpoint(h, { archive: NOTE, working: { state } }, true, callAt(2))
    assert.match(output, new RegExp(`^${COMPOSED("the state carries from it")}Merged state: 1 state, 1 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\.${read} Continue with`), JSON.stringify(state))
    await compactRows(h, [...h.state.rows, running("c1")])
    assert.deepEqual((await h.store.getCheckpoint("c1")).working.state, ["Fact: the kept edit."], `${JSON.stringify(state)}: the cut carries the kept state`)
  }
  for (const [sent, carried, stored] of [[{}, "the reply language and the state carry from it", "fr"], [{ replyLanguage: "" }, "the state carries from it", undefined]]) {
    const h = await asideHarness()
    await publishCheckpoint(h, { working: { replyLanguage: "fr", state: ["Fact: the kept edit."] } })
    const { output } = await publishCheckpoint(h, { archive: NOTE, working: sent }, true, callAt(2))
    assert.match(output, new RegExp(`^${COMPOSED(carried)}Merged state: 1 state, 1 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\.`), JSON.stringify(sent))
    await compactRows(h, [...h.state.rows, running("c1")])
    assert.equal((await h.store.getCheckpoint("c1")).working.replyLanguage, stored, JSON.stringify(sent))
  }
  // A blank working keeps the archive alone; the retry costs the objective, and composes that archive.
  const h = firstSeed()
  assert.match((await publishCheckpoint(h, { archive: NOTE, working: {} }, true, callAt(1))).output, NO_OBJECTIVE("archive"))
  assert.match((await publishCheckpoint(h, { working: { objective: "Continue current work" } }, true, callAt(2))).output,
    new RegExp(`^${COMPOSED("the archive carries from it")}Merged state: 0 state, 0 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\.`))
})

test("a composed edit refused on its content says the kept edit went with it; nothing composes after", async () => {
  const h = await asideHarness()
  await publishCheckpoint(h, { working: { objective: "调查并修复对话层污染问题" } })
  const refused = await publishCheckpoint(h, { archive: NOTE }, true, callAt(2))
  assert.equal(refused.output,
    `Not admitted: ${LANGUAGE_FAILURE} (not in English: objective). Nothing of this edit was kept: send it whole again. The edit kept from the earlier call went with this one: send it again, the archive and working together.`)
  assert.match((await publishCheckpoint(h, { archive: NOTE }, true, callAt(3))).output,
    new RegExp(`^${STAGED_OVER} ${VALIDATED}Merged state: 0 state, 1 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\.`), "the kept working went with the refused call: the next stages over nothing")
})

test("a composed edit whose step cannot carry a cut is kept as the round's base, the kept working in it: a retry in part stages over it", async () => {
  const h = await asideHarness()
  await publishCheckpoint(h, { working: { objective: "Composed first." } })
  const bash = [{ type: "tool", id: "sh", name: "bash", state: { status: "completed", input: { command: "ls" } } }]
  const kept = await publishCheckpoint(h, { archive: NOTE }, true, callAt(2), bash)
  assert.match(kept.output, /^Prepared:.*Composed with the edit kept from the earlier call of this round: the objective carries from it\. Edit not staged: the bash beside it is not a file edit or write\. The compactor will generate from the staged boundary\. Your edit is kept for this round:.*compactor generating\./,
    "the composed edit is the base: the kept working went nowhere, and nothing says it went")
  const retry = await publishCheckpoint(h, { working: { state: ["Fact: kept through the base."] } }, true, callAt(3))
  assert.match(retry.output, /^Prepared:.*Built over the refused edit of this round: the archive, the objective and next carry from it\. Validated working-state edit staged — Merged state: 1 state, 1 next, 0 kept rules \(none new\), ~\d+ tokens; archive note ~\d+, counted apart\. Objective reworded — was: "Continue current work"\. Continue with/,
    "the archive, the kept objective and the committed next carry from the base to a state-only retry")
  await compactRows(h, [...h.state.rows, running("c1")])
  assert.deepEqual((await h.store.getCheckpoint("c1")).working, { objective: "Composed first.", constraints: [], state: ["Fact: kept through the base."], next: ["Continue the task"], references: [] })
})

test("a kept working outlived by its round, or by a cut, is named where a call would have composed it — on both returns", async () => {
  for (const [outlived, reason, input, said] of [
    [async (h) => { await h.controller.onRoundEnded("s"); h.state.info = { model, time: { busy: 2 } } }, "its round ended", { archive: NOTE },
      `${STAGED_OVER} ${VALIDATED}Merged state: 0 state, 1 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\.${CONTINUE}`],
    [async (h) => { const cut = await compactRows(h, [...h.state.rows, running("c1")]); await h.controller.onCompactionFinished("s"); h.state.rows = [completed("c1", cut)] },
      "another checkpoint stands since a cut landed", { archive: "Title: x" },
      `Not admitted: ${NEEDS_CONCLUSIONS}; re-send with archive, or send \\{\\} for compactor generation\\. Nothing of this edit was kept: send it whole again\\.`],
  ]) {
    const h = await asideHarness()
    await publishCheckpoint(h, { working: { next: ["Verify the release"] } })
    await outlived(h)
    const { output } = await publishCheckpoint(h, input, true, callAt(2))
    // Said where `dead` tells of a base: after the tail, before the closing sentence.
    assert.match(output, new RegExp(`^${said}${GONE(reason)}${input.archive === NOTE ? UNCOMMITTED : ""}$`), reason)
    assert.match((await publishCheckpoint(h, { archive: NOTE }, true, callAt(3))).output,
      new RegExp(`^${STAGED_OVER} (?:Re-staged over the earlier call of this round: this call's boundary and edit replace it\\. )?${VALIDATED}Merged state: 0 state, 1 next, 0 kept rules \\(none new\\), ~\\d+ tokens; archive note ~\\d+, counted apart\\.`),
      "named once: the outlived set is dropped, and the working was never staged")
  }
})

test("a prompt mid-round keeps a size-refused base for its retry; the idle hook clears it before it reads, so a failed read leaves no base behind", async () => {
  // A prompt only resumes a deferred compaction: the base lives on to the round's end.
  const prompted = harness({ idle: 1, budget: false })
  prompted.state.rows = [user("u1", "Ship Issue 2.")]
  assert.match((await publishCheckpoint(prompted, oversized())).output, /^Not admitted: the merged state/)
  await prompted.controller.onPrompt(prompt())
  await setImmediate()
  assert.equal(prompted.state.compact, 0, "the prompt resumed nothing: no cut was asked for")
  assert.match((await publishCheckpoint(prompted, shrunk(), true, callAt(2))).output,
    /^Prepared:.*Built over the refused edit of this round: the archive and the objective carry from it\. Validated working-state edit staged/,
    "the prompt cleared no base: the retry still carries from the refused edit")
  // The round's end clears the base first, whatever its read does next.
  const idled = harness({ idle: false, budget: false })
  idled.state.rows = [user("u1", "Ship Issue 2.")]
  assert.match((await publishCheckpoint(idled, oversized())).output, /^Not admitted: the merged state/)
  const read = idled.ctx.session.context
  let reads = 0
  idled.ctx.session.context = async () => { reads++; throw new Error("context unreadable") }
  await idled.controller.onIdle("s")
  assert.ok(reads > 0, "the idle hook went on to read the session")
  idled.ctx.session.context = read
  assert.match((await publishCheckpoint(idled, shrunk(), false, callAt(2))).output, KEPT(),
    "the base is gone before the read: the retry stands as any first edit, kept for this round, and nothing says a base was lost")
})

test("a refusal for want of conclusions alone keeps nothing blank: the repair names the two ways on", async () => {
  for (const input of [{ archive: "Title: x" }, { archive: "Title: x", working: {} }]) {
    const h = await asideHarness()
    assert.equal((await publishCheckpoint(h, input)).output,
      `Not admitted: ${NEEDS_CONCLUSIONS}; re-send with archive, or send {} for compactor generation. Nothing of this edit was kept: send it whole again.`, JSON.stringify(input))
  }
})

test("the digest names the rules an edit admitted, or that it sent none; rules sent and dropped say neither", async () => {
  const rule = "Use go modules for every service."
  for (const [working, rules, apart] of [
    [undefined, "0 kept rules (none new)", ""],
    [{}, "0 kept rules (none new)", ""],
    [{ constraints: [{ rule: "Make sure", quote: "not the user's words" }] }, "0 kept rules", ""],
    [{ addRules: [{ rule, quote: rule }] }, `1 kept rules (admitted: "${rule}")`, "; kept rules ~\\d+, counted apart"],
  ]) {
    const h = await asideHarness()
    h.state.rows[1] = user("u1", rule)
    const { output } = await publishCheckpoint(h, { archive: NOTE, ...(working ? { working } : {}) })
    assert.match(output, new RegExp(`^${STAGED_OVER} ${VALIDATED}Merged state: 0 state, 1 next, ${rules.replace(/[.()"]/g, "\\$&")}, ~\\d+ tokens${apart}; archive note ~\\d+, counted apart\\.`), JSON.stringify(working))
  }
})

test("direct edits preserve standing constraints and retire only quotes from the new user span", async () => {
  const h = harness({ idle: false, budget: false })
  const quote = "You may stop preserving the exact request."
  h.state.handoff.working.constraints = ["Preserve the exact request."]
  const seed = await compactRows(h, [user("old", `Preserve the exact request. ${quote}`), running("c0")])
  await h.controller.onCompactionFinished("s")
  h.state.rows = [completed("c0", seed)]
  const input = { ...edit({ constraints: [] }), retire: [{ constraint: "Preserve the exact request.", quote }] }
  // A quote only an earlier cut archived proves no new withdrawal: the rule stands, and the dropped retirement is named.
  assert.match((await publishCheckpoint(h, input)).output,
    /^Prepared:.*edit staged — Merged state: 0 state, 1 next, 1 kept rules \(none new\), ~\d+ tokens; kept rules ~\d+, counted apart; archive note ~\d+, counted apart\. Dropped from the edit: retirement "Preserve the exact request\." \(quote not found in a user message of this cut\)\./)
  h.state.rows.push(user("new-user", quote))
  assert.match((await publishCheckpoint(h, input, true, { ...toolContext, messageID: "assistant-2", id: "checkpoint-2" })).output,
    /Re-staged over the earlier call.*edit staged — Merged state: 0 state, 1 next, 0 kept rules \(none new\), ~\d+ tokens; archive note ~\d+, counted apart\. Continue with/)
  await compactRows(h, [...h.state.rows, running("c1")])
  const saved = await h.store.getCheckpoint("c1")
  assert.deepEqual(saved.working.constraints, [])
  assert.deepEqual(saved.retiredConstraints, [{ constraint: "Preserve the exact request.", quote, messageID: "new-user" }])
  assert.equal(saved.author, "main")
  assert.equal(h.state.prompts.length, 1)
})

test("an authored note at twice the 150-word target is told its word count and staged as sent; nothing is refused or asked", async () => {
  // The target is said as one; from twice on, the count is a fact in the result and
  // the line asks for nothing: a re-stage spent a step to save cached reader tokens
  // (55% of the calls re-staged, DESIGN.md). The count is of the body past the Title
  // line — the text the next context shows.
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  const title = "Title: A title of seven words here now"
  const lean = { archive: `${title}\n${"word ".repeat(299).trim()}`, working: { objective: "Continue current work" } }
  assert.doesNotMatch((await publishCheckpoint(h, lean)).output, /Archive note:/, "one word under the line carries no count")
  const wide = { archive: `${title}\n${"word ".repeat(300).trim()}`, working: {} }
  const { output } = await publishCheckpoint(h, wide, true, { ...toolContext, messageID: "second", id: "second-cut" })
  assert.match(output, /^Prepared: the compact state is staged at this step boundary\. Re-staged over the earlier call of this round: this call's boundary and edit replace it\. Validated working-state edit staged — Merged state: 0 state, 0 next, 0 kept rules \(none new\), ~\d+ tokens; archive note ~\d+, counted apart\. Archive note: 300 words, at least twice the 150-word target — kept as sent, and the next context shows it whole\. Continue with your next tool call/)
  assert.doesNotMatch(output, /re-send|cut it/, "the line is a fact: nothing names a re-send")
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal((await h.store.getCheckpoint("c1")).episode.summary, wide.archive, "the note is kept whole — a count, never a cut")
  assert.equal(cut.metadata.nextdcp.author, "main")
})

test("new or changed evidence at the actual cut regenerates instead of committing a stale main edit", async () => {
  // Changes inside the staged span or to the publication itself invalidate the edit;
  // work after the staged boundary rides live beside the summary instead (the hold
  // design: later work cannot invalidate a staged authoring). A queued user message
  // is such later work: it lands after the boundary and rides live too.
  for (const change of ["user", "tool-result", "queued-user", "changed-result", "parallel", "base", "publication-error"]) {
    const h = harness({ idle: false, budget: false })
    const read = { id: "read", type: "assistant", content: [{ type: "tool", id: "read-1", name: "read", state: {
      status: "completed", input: { path: "test.ts", time: 1, tokens: 2 }, content: [{ type: "text", text: "Earlier evidence" }],
    } }] }
    h.state.rows = [user("u1", "work"), read]
    const { row, output } = await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "STALE_MAIN_EDIT" }))
    assert.match(output, /Prepared:.*edit staged/, change)
    if (change === "user") h.state.rows.push(user("late-user", "LATE_USER_CONSTRAINT"))
    if (change === "tool-result") h.state.rows.push(assistant("late-result", "LATE_TOOL_FINDING"))
    if (change === "changed-result") read.content[0].state.content[0].text = "CHANGED_TOOL_FINDING"
    if (change === "parallel") row.content.push({ type: "tool", id: "parallel", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: "PARALLEL_FINDING" }] } })
    if (change === "base") h.state.rows.unshift(native("unexpected-base", "Changed checkpoint"))
    if (change === "publication-error") row.content[0].state = { ...row.content[0].state, status: "error", error: { type: "interrupted", message: "stopped" } }
    if (change === "queued-user") await h.controller.onPrompt(prompt())
    const result = await compactRows(h, [...h.state.rows, running("c1")])
    const rides = change === "user" || change === "tool-result" || change === "queued-user"
    if (rides) {
      assert.equal(result.metadata.nextdcp.author, "main", `${change}: the staged edit survives; later work rides live`)
      assert.equal(h.state.prompts.length, 0, change)
      if (change === "user") assert.equal(result.metadata.keepID, "late-user", "the late user row rides live beside the summary")
    } else {
      assert.equal(result.metadata.nextdcp.author, "compactor", change)
      assert.equal(h.state.prompts.length, 1, change)
      assert.doesNotMatch(result.summary, /STALE_MAIN_EDIT/, change)
      assert.match(await h.storage.get("sessions/s/model/warning"), /compactor will regenerate from the actual cut/, change)
    }
    if (change === "changed-result") assert.equal((await h.store.getCall("read-1")).result.value, "CHANGED_TOOL_FINDING", "the archive holds the evidence as it stood at the cut")
  }
})

test("stale, parallel or missing authoring evidence at admission selects explicit compactor regeneration", async () => {
  for (const kind of ["changed", "parallel", "missing"]) {
    const h = harness({ idle: false, budget: false })
    h.state.rows = [user("u1", "work")]
    if (kind !== "missing") await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
    if (kind === "changed") h.state.rows.push(user("late-user", "New input before admission"))
    const input = edit(h.state.handoff.working), row = publication(input)
    if (kind === "parallel") row.content.push({ type: "tool", id: "read-parallel", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: "NEW_RESULT" }] } })
    h.state.rows.push(row)
    const output = await h.controller.checkpointNow(input, toolContext)
    assert.match(output, /Prepared:.*Edit not staged:.*compactor will generate/, kind)
    row.content[0].state = { status: "completed", input, content: [{ type: "text", text: output }] }
    const result = await compactRows(h, [...h.state.rows, running("c1")])
    assert.equal(result.metadata.nextdcp.author, "compactor", kind)
    assert.equal(h.state.prompts.length, 1, kind)
  }
})

const STAGED_CUT = "sessions/s/staged-cut"
const stagedRecord = (h) => h.store.getStagedCut()
const reload = async (h) => { await h.controller.dispose(); h.controller = createController(h.ctx) }
const nextBuild = async (h) => {
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await setImmediate()
}

test("a reload loses no staged cut: the next instance restores it and lands it at its boundary, with its edit", async () => {
  // The model continued with tool work: the first build of the new instance applies the restored staging.
  const h = harness({ idle: 1 })
  h.state.rows = [user("u1", "work behind the main edit")]
  assert.match((await publishCheckpoint(h, withNext(h, ["Verify the staged edit"]))).output, /edit staged/)
  assert.equal((await stagedRecord(h)).boundary, "assistant", "the staging is recorded as it stands")
  await reload(h)
  h.state.rows.push(continuation("step-next"))
  await nextBuild(h)
  assert.equal(h.state.compact, 1, "one request: the restored staging applies at its boundary, once")
  h.state.rows.push(running("c1"))
  const result = await compactRows(h, h.state.rows)
  assert.equal(result.metadata.nextdcp.author, "main", "the edit crossed the reload")
  assert.deepEqual((await h.store.getCheckpoint("c1")).episode.rowIDs, ["u1", "assistant"], "the episode ends at the staged boundary")
  assert.deepEqual((await h.store.getCheckpoint("c1")).working.next, ["Verify the staged edit"])
  assert.equal(await stagedRecord(h), undefined, "consumed at the cut, record and all")

  // A round that ended meanwhile: a fresh instance's round end applies it, reading the session itself.
  const ended = harness({ idle: 1 })
  ended.state.rows = [user("u1", "work behind the main edit")]
  await publishCheckpoint(ended, withNext(ended, ["Verify the staged edit"]))
  await reload(ended)
  await ended.controller.onRoundEnded("s")
  await setImmediate()
  assert.equal(ended.state.compact, 1, "a failed or interrupted round applies the restored staging")
  ended.state.rows.push(running("c1"))
  const cut = await compactRows(ended, ended.state.rows)
  assert.equal(cut.metadata.nextdcp.author, "main")
  assert.deepEqual((await ended.store.getCheckpoint("c1")).episode.rowIDs, ["u1", "assistant"])
})

test("the status of a reloaded session shows the staging its record restored", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work so far")]
  assert.match((await publishCheckpoint(h, {}, false)).output, /^Prepared:/)
  await reload(h)
  assert.equal((await h.controller.memoryStatus("s")).compaction, "pending", "the status shows the cut a reload kept")
})

test("a restored staging is judged where it lands: a cut since, or its round over, removes the record and restores nothing", async () => {
  // A cut completed before the reload — a native one here — covers the boundary.
  const covered = harness({ idle: 1 })
  covered.state.rows = [user("u1", "work")]
  await publishCheckpoint(covered, withNext(covered, ["Verify the staged edit"]))
  covered.state.rows.push(native("c1", "a cut that bypassed the hook"))
  await reload(covered)
  await nextBuild(covered)
  assert.equal(covered.state.compact, 0, "the first build requests nothing of a covered boundary")
  assert.equal(await stagedRecord(covered), undefined, "and removes its record")
  assert.match(await covered.controller.checkpointNow({}, callAt(2)), /^Prepared:/, "a fresh call stages over the landed cut")
  assert.equal((await stagedRecord(covered)).checkpoint, "c1")

  // The round ended and the boundary is gone with it: another round's work.
  const over = harness({ idle: 1 })
  over.state.rows = [user("u1", "work")]
  await publishCheckpoint(over, {})
  await reload(over)
  over.state.rows = [user("u1", "work")]
  over.state.info = { model, time: { busy: 2 } }
  await over.controller.onRoundEnded("s")
  await setImmediate()
  assert.equal(over.state.compact, 0, "nothing is restored of a round that is over")
  assert.equal(await stagedRecord(over), undefined)

  // Within its own round the publication row may simply not be visible yet: the staging stands.
  const same = harness({ idle: 1 })
  same.state.rows = [user("u1", "work")]
  await publishCheckpoint(same, {})
  await reload(same)
  same.state.rows = [user("u1", "work")]
  await nextBuild(same)
  assert.match(await same.controller.checkpointNow({}, toolContext), /^Already pending: a staged checkpoint is waiting for your next action\./)
  assert.ok(await stagedRecord(same))
})

test("the idle backstop resumes a restored staging once — a notice sent before the reload included; a subagent never", async () => {
  const h = harness({ idle: 1 })
  h.state.rows = [user("u1", "work that the staged state means to continue")]
  assert.match((await publishCheckpoint(h, withNext(h, ["Run the tests"]), true, callAt(1))).output, /edit staged/)
  await reload(h)
  h.state.rows.push(finish("step-final"))
  await idleHook(h)
  await setImmediate()
  assert.deepEqual(h.state.synthetic, [{ sessionID: "s", text: RESUME_NOTICE, metadata: { source: "nextdcp" } }],
    "a fresh instance resumes the round it finds stopped, the session's owner read at the restore")
  assert.equal((await stagedRecord(h)).resumed, true, "continued once, in the record too")
  await reload(h)
  await idleHook(h)
  assert.equal(h.state.synthetic.length, 1, "a second reload sends no second notice")
  await idle(h)
  const marker = await h.store.getDeferredCompaction()
  assert.equal(marker.threshold, 0, "the restored staging is queued unconditionally")
  assert.equal(marker.after, "step-final")
  await h.controller.onPrompt({ ...prompt(), prompt: { text: "Now start the next task", files: [] } })
  assert.equal(h.state.compact, 1, "the cut lands at the next prompt")
  h.state.rows.push(running("c1"))
  const result = await compactRows(h, h.state.rows)
  assert.equal(result.metadata.nextdcp.author, "main", "with the edit as staged")
  assert.deepEqual((await h.store.getCheckpoint("c1")).working.next, ["Run the tests"])

  const sub = harness({ idle: 1 })
  sub.state.info = { model, time: { busy: 1 }, parentID: "parent" }
  sub.state.rows = [user("u1", "work that the staged state means to continue")]
  await publishCheckpoint(sub, withNext(sub, ["Run the tests"]), true, callAt(1))
  await reload(sub)
  sub.state.rows.push(finish("step-final"))
  await idleHook(sub)
  assert.equal(sub.state.synthetic.length, 0, "a subagent reporting to its parent is never resumed, restored or not")
})

test("every clear of a staging removes its record with it, a re-stage replaces it, and only an unload's refusal keeps it", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {})
  /** The record's removals, as the storage sees them. */
  const removals = (h) => {
    const removed = [], remove = h.storage.remove.bind(h.storage)
    h.storage.remove = (key) => { if (key === STAGED_CUT) removed.push(key); return remove(key) }
    return removed
  }
  // Outlived where a call finds it: a native cut landed mid-round since the staging.
  const stale = harness({ idle: false, budget: false }), removed = removals(stale)
  stale.state.rows = [user("u1", "work")]
  await publishCheckpoint(stale, {}, false)
  stale.state.rows.push(native("c1", "a cut that bypassed the hook"))
  assert.match(await stale.controller.checkpointNow({}, callAt(2)), /^Prepared:/)
  assert.equal(removed.length, 1, "the outlived record is removed before the new staging is written")
  assert.equal((await stagedRecord(stale)).boundary, "assistant-2")

  // Nothing to cut: a round that closed without new durable work.
  const empty = harness({ idle: 1 }), gone = removals(empty)
  empty.state.rows = [user("u1", "")]
  await publishCheckpoint(empty, {}, false)
  assert.ok(await stagedRecord(empty))
  empty.state.rows = [user("u1", "")]
  await empty.controller.onIdle("s")
  await setImmediate()
  assert.equal(gone.length, 1, "a staging with nothing to cut is cleared, record and all")
  assert.equal(await stagedRecord(empty), undefined)

  // A later call of the same round replaces it.
  const again = harness({ idle: 1 })
  again.state.rows = [user("u1", "work")]
  assert.match((await publishCheckpoint(again, withNext(again, ["First"]), true, callAt(1))).output, /edit staged/)
  assert.match((await publishCheckpoint(again, withNext(again, ["Second"]), true, callAt(2))).output, /^Prepared:.*Re-staged over the earlier call of this round.*edit staged/)
  assert.equal((await stagedRecord(again)).boundary, "assistant-2", "the record names the boundary that stands")
  again.state.rows.push(continuation("step-next"))
  await nextBuild(again)
  assert.equal(again.state.compact, 1)
  again.state.rows.push(running("c1"))
  await compactRows(again, again.state.rows)
  assert.deepEqual((await again.store.getCheckpoint("c1")).episode.rowIDs, ["u1", "assistant-1", "assistant-2"], "the episode ends at the boundary that stands")
  assert.deepEqual((await again.store.getCheckpoint("c1")).working.next, ["Second"])

  // A refused apply spends the staging.
  const refused = harness({ idle: false, budget: false }), spent = removals(refused)
  refused.state.rows = [user("u1", "work so far")]
  await publishCheckpoint(refused, {}, false)
  refused.state.failAdmission = true
  refused.state.rows.push(continuation("step-next"))
  await nextBuild(refused)
  assert.equal(spent.length, 1, "a refused apply is explicit: the record goes with the hold")
  assert.equal(await stagedRecord(refused), undefined)

  // The one refusal that keeps it: an instance unloading mid-apply hands the staging to the next.
  const unloading = harness({ idle: false, budget: false }), kept = removals(unloading)
  unloading.state.rows = [user("u1", "work so far")]
  await publishCheckpoint(unloading, {}, false)
  const compact = unloading.ctx.session.compact
  unloading.ctx.session.compact = (_input, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }))
  unloading.state.rows.push(continuation("step-next"))
  await unloading.controller.onContext({ ...event(), messages: projectHistory(unloading.state.rows).messages })
  await unloading.controller.dispose()
  await setImmediate()
  assert.equal(kept.length, 0, "an unloading instance removes nothing")
  assert.ok(await stagedRecord(unloading), "the record outlives the instance that could not apply it")
  assert.ok(warnings.mock.calls.some((call) => String(call.arguments[0]).includes("once nextdcp has reloaded; do not stage it again")),
    "the model is told the cut lands after the reload, and not to stage it again")
  unloading.ctx.session.compact = compact
  unloading.controller = createController(unloading.ctx)
  await nextBuild(unloading)
  assert.equal(unloading.state.compact, 1, "the next instance applies it at its first build")
})

test("a record that is not a staging is dropped once and the build proceeds; the record is read once per instance, and a failed read is read again", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {})
  const readsOf = (h) => h.storage.reads.filter((key) => key === STAGED_CUT).length
  const malformed = harness({ idle: 1, budget: false })
  malformed.storage.values.set(STAGED_CUT, "not json")
  malformed.state.rows = [user("u1", "work")]
  await nextBuild(malformed)
  await malformed.controller.onRoundEnded("s")
  await malformed.controller.onIdle("s")
  await malformed.controller.onPrompt(prompt())
  assert.ok((await malformed.controller.memoryStatus("s")).request, "the build ran as if no record existed")
  const reads = readsOf(malformed)
  assert.equal(warnings.mock.calls.filter((call) => String(call.arguments[0]).includes("a malformed staged cut's record was removed")).length, 1, "said once, whatever hook finds the record next")
  assert.equal(await stagedRecord(malformed), undefined, "removed and forgotten")
  assert.equal(malformed.storage.values.has(STAGED_CUT), false)
  assert.equal(reads, 1, "read once")
  await malformed.controller.onCompactionFinished("s")
  malformed.state.rows.push(continuation("step-next")) // New work: the build's own request still covers the growth it measured.
  assert.match(await malformed.controller.checkpointNow({}, toolContext), /^Prepared:/, "and a call stages as usual")
  assert.ok(await stagedRecord(malformed), "its record replacing the malformed one")

  // Read once per session per instance, whatever hook asks.
  const once = harness({ idle: 1 })
  once.state.rows = [user("u1", "work")]
  await publishCheckpoint(once, {}, false)
  await reload(once)
  const before = readsOf(once)
  await nextBuild(once)
  await once.controller.onIdle("s")
  await once.controller.onPrompt(prompt())
  await setImmediate()
  await once.controller.memoryStatus("s")
  assert.equal(readsOf(once) - before, 1, "the new instance reads the record once")

  // A read that fails is no verdict: the next hook reads the record again.
  const retry = harness({ idle: 1 })
  retry.state.rows = [user("u1", "work behind the main edit")]
  await publishCheckpoint(retry, withNext(retry, ["Verify the staged edit"]))
  await reload(retry)
  const get = retry.storage.get.bind(retry.storage)
  let attempts = 0
  retry.storage.get = async (key) => {
    if (key !== STAGED_CUT) return get(key)
    if (++attempts === 1) throw new Error("disk unavailable")
    return get(key)
  }
  await retry.controller.onRoundEnded("s")
  await setImmediate()
  assert.equal(retry.state.compact, 0, "nothing was restored of a record that could not be read")
  assert.ok(warnings.mock.calls.some((call) => String(call.arguments[0]).includes("a staged cut's record could not be read; nothing was restored and the next hook reads it again")))
  await retry.controller.onRoundEnded("s")
  await setImmediate()
  assert.equal(retry.state.compact, 1, "the next hook reads it again and applies the staging")
  assert.equal(attempts, 2)
})

test("a record that cannot be written stages nothing: the session is left as the call found it, and an earlier staging stands", async (t) => {
  t.mock.method(console, "warn", () => {})
  const unsavable = (h) => { h.storage.fail = (key) => key === STAGED_CUT }
  // Over nothing: no hold, and a later call stages as a first one would.
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work so far")]
  unsavable(h)
  const input = edit({ ...h.state.handoff.working, objective: "UNSAVED_EDIT" })
  assert.equal((await publishCheckpoint(h, input, true, callAt(1))).output, "Failed: the staged cut could not be saved, so this call staged nothing; call checkpoint_now again.")
  assert.equal(await stagedRecord(h), undefined)
  h.state.rows.push(continuation("step-next"))
  await nextBuild(h)
  assert.equal(h.state.compact, 0, "no hold leaked: the continuation applies nothing")
  h.storage.fail = () => false
  assert.match((await publishCheckpoint(h, input, true, callAt(2))).output, /^Prepared:.*edit staged/, "the retry stages, as a first call would")
  assert.ok(await stagedRecord(h))

  // The gate open at the entry is still open: nothing of the call answered it.
  const gate = harness({ budget: 40 })
  gate.state.rows = [user("u", "x".repeat(800))]
  await armGate(gate)
  unsavable(gate)
  assert.match(await gate.controller.checkpointNow({}, toolContext), /^Failed: the staged cut could not be saved/)
  assert.equal(await gate.store.getDeferredCompaction(), undefined, "the call wrote no marker of its own")
  await gate.controller.onIdle("s")
  await setImmediate()
  assert.equal((await gate.store.getGateStats()).repaid, 1, "the gate's crossing is repaid as if no call had answered it")

  // A base refused earlier this round is not spent by a call that staged nothing.
  const base = harness({ idle: false, budget: false })
  base.state.rows = [user("u1", "Ship Issue 2.")]
  assert.match((await publishCheckpoint(base, oversized())).output, /^Not admitted: the merged state/)
  unsavable(base)
  assert.match((await publishCheckpoint(base, shrunk(), true, callAt(2))).output, /^Failed: the staged cut could not be saved/)
  base.storage.fail = () => false
  assert.match((await publishCheckpoint(base, shrunk(), true, callAt(3))).output, /^Prepared:.*Built over the refused edit of this round: the archive \(written \d+ steps? ago\) and the objective carry from it/,
    "the refused base survived the failed call")

  // An earlier staging stands, record and all.
  const earlier = harness({ idle: 1 })
  earlier.state.rows = [user("u1", "work")]
  assert.match((await publishCheckpoint(earlier, withNext(earlier, ["First"]), true, callAt(1))).output, /edit staged/)
  const record = await stagedRecord(earlier)
  unsavable(earlier)
  const second = await publishCheckpoint(earlier, withNext(earlier, ["Second"]), true, callAt(2))
  assert.match(second.output, /^Failed: the staged cut could not be saved, so this call staged nothing; call checkpoint_now again\. The earlier staged edit stands and its cut lands at your next step\./)
  assert.deepEqual(await stagedRecord(earlier), record, "the earlier record is untouched")
  earlier.storage.fail = () => false
  earlier.state.rows.push(continuation("step-next"))
  await nextBuild(earlier)
  assert.equal(earlier.state.compact, 1)
  earlier.state.rows.push(running("c1"))
  await compactRows(earlier, earlier.state.rows)
  assert.deepEqual((await earlier.store.getCheckpoint("c1")).episode.rowIDs, ["u1", "assistant-1"], "the earlier staging's cut lands at its own boundary")
  assert.deepEqual((await earlier.store.getCheckpoint("c1")).working.next, ["First"])
})

test("a fork's child restores nothing: the staged cut is its parent's alone", async () => {
  const h = harness()
  const first = await compactRows(h, [user("u1", "parent original"), running("c1")])
  const checkpoint = completed("c1", first)
  h.state.rows = [checkpoint, user("u2", "work behind the staged edit")]
  assert.match((await publishCheckpoint(h, withNext(h, ["Verify the staged edit"]), true, callAt(1))).output, /edit staged/)
  assert.ok(await stagedRecord(h))
  // The host lists the parent's messages in the child; the archive import copies rows and calls, never the staging.
  const child = [...h.state.rows, continuation("step-next")].map((row) => row.id === checkpoint.id ? { ...row, id: "copied-c1" } : row)
  const context = h.ctx.session.context
  h.ctx.session.context = async ({ sessionID }) => sessionID === "child" ? child : context({ sessionID })
  h.ctx.session.get = async ({ sessionID }) => owned(sessionID === "child" ? { fork: { sessionID: "s", boundary: { type: "through", messageID: "c1" } } } : h.state.info)
  await h.controller.onFork("child")
  assert.equal(await createStore(h.storage, "child").getStagedCut(), undefined, "the import copies no staging")
  assert.equal((await createStore(h.storage, "child").getCheckpoint("copied-c1")).episode.id, "E1", "the cut itself is inherited")
  await h.controller.onContext({ ...event("child"), messages: projectHistory(child).messages })
  await setImmediate()
  assert.equal(h.state.compact, 0, "the child's continuation applies nothing: the parent's staging is not its own")
  h.state.rows.push(continuation("step-next"))
  await nextBuild(h)
  assert.equal(h.state.compact, 1, "while the parent's own continuation lands it")
})

test("a concurrent duplicate cannot overwrite the proposal that owns admission", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  const input = edit({ ...h.state.handoff.working, objective: "FIRST_EDIT_OWNS_ADMISSION" }), row = publication(input)
  h.state.rows.push(row)
  const first = h.controller.checkpointNow(input, toolContext)
  const second = h.controller.checkpointNow(edit({ ...h.state.handoff.working, objective: "DUPLICATE_MUST_NOT_OVERWRITE" }), toolContext)
  const outputs = await Promise.all([first, second])
  assert.match(outputs[0], /Prepared:.*edit staged/)
  assert.match(outputs[1], /^Already pending: a staged checkpoint is waiting for your next action./)
  row.content[0].state = { status: "completed", input, content: [{ type: "text", text: outputs[0] }] }
  const result = await compactRows(h, [...h.state.rows, running("c1")])
  assert.match(result.summary, /FIRST_EDIT_OWNS_ADMISSION/)
  assert.doesNotMatch(result.summary, /DUPLICATE_MUST_NOT_OVERWRITE/)
  assert.equal(h.state.prompts.length, 0)
  assert.equal(h.state.compact, 0)
})

test("unreadable context, inactive rounds and staged reverts admit no checkpoint", async () => {
  const h = harness()
  h.ctx.session.context = async () => { throw new Error("context unavailable") }
  assert.match(await h.controller.checkpointNow({}, toolContext), /^Failed:.*no checkpoint was requested/)
  h.ctx.session.context = async () => []
  for (const info of [{ time: {} }, { time: { busy: 1 }, revert: { messageID: "u1" } }]) {
    h.state.info = info
    assert.match(await h.controller.checkpointNow({}, toolContext), /^Not admitted:/)
  }
  assert.equal(h.state.compact, 0)
})

test("memory status is strictly read-only, including first use of an unadopted native checkpoint", async () => {
  const h = harness()
  const checkpoint = { ...native("c1", "state".repeat(80)), metadata: { recent: "native tail ".repeat(300) }, time: { created: 1_000 } }
  h.state.rows = [checkpoint, user("u2", "new durable text"), { ...assistant("a2", "answer"), content: [
    { type: "text", text: "answer" }, { type: "reasoning", text: "ephemeral".repeat(100) },
  ] }]
  const before = structuredClone(h.storage.values), writes = h.storage.writes.length
  const status = await h.controller.memoryStatus("s")
  assert.equal(status.checkpoint.id, "c1")
  assert.equal(status.checkpoint.native, true)
  assert.equal(status.summary.chars, checkpoint.summary.length)
  assert.equal(status.summary.tokens, tokens(checkpoint.summary))
  assert.equal(status.recent.tokens, tokens(checkpoint.metadata.recent))
  assert.equal(status.growth.tokens, durableTokens(h.state.rows.slice(1)))
  assert.equal(status.growth.rows, 2)
  assert.equal(status.retained, status.summary.tokens + status.recent.tokens + status.growth.tokens)
  assert.equal(status.budgetScope, "retained")
  assert.equal(status.budget, 50_000)
  assert.deepEqual(status.budgetBounds, { floor: 37_500, start: 50_000, ceiling: 75_000 })
  assert.equal(status.request, undefined, "status does not synthesize a request or invent overhead")
  assert.equal(status.lastCut.action, "completed")
  assert.match(status.lastCut.reason, /trigger unavailable/)
  assert.equal(status.decision, undefined)
  assert.equal(h.storage.writes.length, writes, "no owner save, archive adoption, marker, telemetry or thermostat update")
  assert.deepEqual(h.storage.values, before)
  assert.equal(h.state.compact + h.state.prompts.length + h.state.stateless.length, 0)
})

test("memory separates current durable growth, the last hook projection, and raw provider usage", async () => {
  const h = harness({ idle: false, budget: false })
  const billed = (id, input, text) => ({ ...assistant(id, text), model,
    tokens: { input, output: 37, reasoning: 11, cache: { read: 40, write: 20 } } })
  h.state.rows = [billed("a1", 640, "x".repeat(1_200)), billed("a2", 1_000, ""), user("u1", "new work")]
  const request = { ...event(), system: [{ type: "text", text: "system".repeat(100) }],
    tools: { read: { description: "definition", input: { type: "object" } } },
    messages: projectHistory(h.state.rows).messages, options: { maxTokens: 512 } }
  await h.controller.onContext(request)
  await setImmediate()
  const writes = h.storage.writes.length, status = await h.controller.memoryStatus("s")
  assert.equal(status.scale, usageScale(h.state.rows))
  assert.equal(status.scale, 1.2)
  assert.equal(status.request.total, requestTokens(request) * status.scale)
  assert.ok(Math.abs(status.request.messages + status.request.system + status.request.tools - status.request.total) < 1e-8)
  assert.equal(status.request.outputReserve, 512)
  assert.equal(status.request.ceiling, 100_000 - 512 - 1_024)
  assert.equal(status.budgetMode, "disabled")
  assert.equal(status.budgetScope, "growth")
  assert.equal(status.budget, undefined, "Infinity is never exposed as a JSON number")
  assert.deepEqual(status.usage, { messageID: "a2", input: 1_000, output: 37, reasoning: 11, cacheRead: 40, cacheWrite: 20 })
  assert.deepEqual(status.usage, latestProviderUsage(h.state.rows), "provider counters are not multiplied by the calibration scale")
  h.state.rows.push(assistant("later", "later retained output"))
  const later = await h.controller.memoryStatus("s")
  assert.ok(later.growth.tokens > status.growth.tokens)
  assert.deepEqual(later.request, status.request, "a read never rebuilds or silently refreshes the last hook projection")
  assert.equal(h.storage.writes.length, writes)
})

test("memory accounts for the gate notice without consuming the gate or queuing a cut", async () => {
  for (const notice of ["tail", "system"]) {
    const h = harness({ idle: false, budget: 40, notice })
    h.state.rows = [user("u1", "x".repeat(800))]
    const request = { ...event(), messages: projectHistory(h.state.rows).messages }
    await h.controller.onContext(request)
    await setImmediate()
    const writes = h.storage.writes.length
    const status = await h.controller.memoryStatus("s")
    assert.equal(status.request.total, requestTokens(request), notice)
    assert.equal(status.decision.action, "gate-open")
    assert.equal(status.budgetMode, "explicit")
    assert.equal(status.budgetScope, "growth")
    assert.equal(status.budgetBounds, undefined)
    assert.equal(status.budget, 40)
    assert.equal(h.state.compact, 0)
    await h.controller.memoryStatus("s")
    assert.equal(h.storage.writes.length, writes)
    assert.equal(h.state.compact, 0)
  }
})

test("memory reports cut completion separately from admission and a prepared handoff", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work so far")]
  assert.match((await publishCheckpoint(h, {}, false)).output, /^Prepared:/)
  let status = await h.controller.memoryStatus("s")
  assert.equal(status.compaction, "pending", "a staged cut is pending: it lands with the model's next action")
  assert.equal(status.lastCut, undefined, "an admitted inbox item is not a completed cut")
  h.state.rows.push(running("c1"))
  const cut = event()
  await h.controller.onCompaction(cut)
  status = await h.controller.memoryStatus("s")
  assert.equal(status.compaction, "running")
  assert.equal(status.lastCut, undefined, "a saved handoff is not host completion either")
  h.state.rows = [completed("c1", cut.result)]
  await h.controller.onCompactionFinished("s")
  status = await h.controller.memoryStatus("s")
  assert.deepEqual(status.checkpoint, { id: "c1", episode: "E1", native: false, author: "compactor" })
  assert.equal(status.lastCut.action, "completed")
  assert.equal(status.lastCut.id, "c1")
  assert.match(status.lastCut.reason, /staged checkpoint applied at its call-time boundary/)
  assert.equal(status.compaction, "idle")
  assert.equal(status.growth.tokens, 0)
})

test("memory exposes unknown bounds honestly and does not persist observations across reload", async () => {
  const h = harness({ idle: false })
  h.state.models[0].limit = {}
  h.state.rows = [user("u1", "work")]
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  let status = await h.controller.memoryStatus("s")
  assert.equal(status.budgetMode, "unknown")
  assert.equal(status.budget, undefined)
  assert.equal(status.request.ceiling, undefined)
  assert.equal(status.request.window, undefined)
  assert.match(status.decision.reason, /window is unknown/)
  h.state.rows = [native("cp", "old native state")]
  h.controller = createController(h.ctx)
  status = await h.controller.memoryStatus("s")
  assert.equal(status.request, undefined)
  assert.equal(status.decision, undefined)
  assert.equal(status.lastCut.id, "cp")
  assert.match(status.lastCut.reason, /trigger unavailable/)
  await h.controller.dispose()
  await assert.rejects(h.controller.memoryStatus("s"), /archive is closed/)
})

test("an unload's refusal names the unload where a deleted session's names its closed archive", async () => {
  const h = harness()
  await h.controller.dispose()
  assert.equal(await h.controller.checkpointNow({}, toolContext), "Not admitted: nextdcp is unloading — nothing was staged; call again once it has reloaded.")
  assert.match(await h.controller.recall("s", { id: "E1" }), /^Recall unavailable: nextdcp is unloading — call again once it has reloaded\.$/)
  const deleted = harness()
  await deleted.controller.onDeleted("s")
  assert.equal(await deleted.controller.checkpointNow({}, toolContext), "Not admitted: session archive is closed.")
  assert.match(await deleted.controller.recall("s", { id: "E1" }), /^Recall unavailable: session archive is closed\.$/)
})

test("memory RPC is read-only and the installed model-visible surface remains two tools", async () => {
  const h = harness(), controller = await install(h.ctx)
  assert.deepEqual([...h.state.rpcs.keys()], ["nextdcp.model", "nextdcp.memory", "nextdcp.method"])
  assert.deepEqual([...h.state.tools.keys()], ["recall", "checkpoint_now"])
  assert.deepEqual(Object.keys(memoryRpc.methods), ["get"])
  const writes = h.storage.writes.length
  assert.equal((await h.state.rpcs.get("nextdcp.memory").get({ sessionID: "s" })).sessionID, "s")
  assert.equal(h.storage.writes.length, writes)
  await controller.onDeleted("s")
  await assert.rejects(h.state.rpcs.get("nextdcp.memory").get({ sessionID: "s" }), /archive is closed/)
})

test("a new conversation gets the work method once: the entry at its first prompt hook, the judgment at its first build", async () => {
  const h = harness({ method: true }), request = { ...event(), messages: [] }
  await h.controller.onPrompt(prompt())
  assert.deepEqual(h.state.entries, [{ sessionID: "s", key: "nextdcp.method", value: METHOD_PROMPT }])
  await h.controller.onContext(request)
  assert.deepEqual(request.messages, [{ role: "user", content: [{ type: "text", text: METHOD_NOTICE }] }],
    "a request-scoped tail message, as every notice: never a system part")
  await h.controller.onContext(request)
  assert.equal(request.messages.length, 1, "consumed by that first build, whatever came of it")
  await h.controller.onPrompt(prompt())
  assert.equal(h.state.entries.length, 1, "judged once per plugin lifetime: the entry is not written again")
  // After a reload the entry ends the judgment after one read, and no notice is owed: the
  // conversation is no new one.
  await h.controller.dispose()
  h.controller = createController(h.ctx)
  try {
    await h.controller.onPrompt(prompt())
    assert.equal(h.state.entries.length, 1)
    await h.controller.onContext(request)
    assert.equal(request.messages.length, 1, "never after a reload")
  } finally { await h.controller.dispose() }
})

test("a subagent session, an existing conversation and the option off get no method and no notice", async () => {
  for (const [name, { options, info, rows }] of [
    ["subagent", { options: { method: true }, info: owned({ parentID: "p" }) }],
    ["existing conversation", { options: { method: true }, rows: [user("u1", "work")] }],
    ["option off", { options: { method: false } }],
  ]) {
    const h = harness(options)
    if (rows) h.state.rows = rows
    if (info) h.state.info = info
    const request = { ...event(), messages: projectHistory(rows ?? []).messages }
    await h.controller.onPrompt(prompt())
    await h.controller.onContext(request)
    await h.controller.onContext(request)
    assert.deepEqual(h.state.entries, [], name)
    assert.equal(request.messages.length, projectHistory(rows ?? []).messages.length, `${name}: no notice rides any build`)
  }
})

test("a session whose entry cannot be read or written admits its prompt, says it once, and runs without the method", async (t) => {
  const warnings = []
  t.mock.method(console, "warn", (text) => warnings.push(text))
  for (const failing of ["list", "put"]) {
    const h = harness({ method: true }), request = { ...event(), messages: [] }
    h.state.failEntry = true
    if (failing === "put") h.ctx.session.instructions.entry.list = async () => []
    await h.controller.onPrompt(prompt())
    await h.controller.onPrompt(prompt())
    assert.equal(warnings.length, 1, `${failing}: one warning whatever the debug flag, the second prompt judged already`)
    assert.match(warnings[0], /^\[nextdcp\] prompt: the work method was not armed; the prompt is admitted unchanged and the conversation runs without it \(\/method turns it on\) \(session s\): entry (unavailable|write failed)$/)
    warnings.length = 0
    assert.deepEqual(h.state.entries, [], `${failing}: nothing was written`)
    await h.controller.onContext(request)
    assert.deepEqual(request.messages, [], `${failing}: no notice without the entry`)
  }
})

test("/method's server half runs inside the installed surface: a toggle puts or removes the entry and owes no notice", async () => {
  const h = harness(), controller = await install(h.ctx)
  const call = { error: (code, message, data) => ({ code, message, data }) }
  const { toggle } = h.state.rpcs.get("nextdcp.method")
  h.state.rows = [user("u1", "work")]
  await controller.onPrompt(prompt())
  assert.deepEqual(h.state.entries, [], "the option off leaves the conversation as it is")
  const request = { ...event(), messages: projectHistory(h.state.rows).messages }, before = request.messages.length
  assert.deepEqual(await toggle({ sessionID: "s" }, call), { enabled: true })
  assert.deepEqual(h.state.entries, [{ sessionID: "s", key: "nextdcp.method", value: METHOD_PROMPT }])
  await controller.onContext(request)
  assert.equal(request.messages.length, before, "a toggle marks nothing fresh: the first-step notice belongs to a conversation that starts with the method")
  assert.deepEqual(await toggle({ sessionID: "s" }, call), { enabled: false })
  assert.deepEqual(h.state.entries, [])
  h.state.info = owned({ parentID: "p" })
  assert.deepEqual(await toggle({ sessionID: "s" }, call), { code: "subagent", data: null,
    message: "The work method guides a conversation with a user; a subagent session has none." })
  await controller.dispose()
})

test("a consumed crossing never re-arms while guarded or cooling down", async () => {
  const h = harness({ idle: false, budget: 40 })
  h.state.rows = [user("u", "x".repeat(800))]
  await armGate(h)
  const build = async (note) => {
    const request = { ...event(), messages: projectHistory(h.state.rows).messages }
    await h.controller.onContext(request)
    await setImmediate()
    assert.equal(h.state.compact, 1, note)
    const text = [...request.system.map((part) => part.text ?? ""), ...request.messages.flatMap((message) => (message.content ?? []).map((part) => part.text ?? ""))].join("\n")
    assert.ok(!/Compaction budget gate/.test(text), note)
  }
  await build("the next build pays the consumed crossing")
  await build("the admission guard blocks a re-arm")
  h.controller.onCompactionFinished("s", true)
  await build("a failing compaction cools the trigger down")
})

test("budget: false disables the mid-round trigger entirely", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "x".repeat(360_000))]
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await setImmediate()
  assert.equal(h.state.compact, 0, "an explicit false disables the budget trigger entirely")
})

test("provider-reported usage calibrates estimates that face model window limits", async () => {
  const billed = (id, input, cache = { read: 0, write: 0 }) => ({ id, type: "assistant", model,
    tokens: { input, output: 1, reasoning: 0, cache }, content: [{ type: "text", text: "x".repeat(1_200) }] })
  // Billed growth of 360 against 300 estimated tokens of the rows in between: scale 1.2.
  const pair = (cache = { read: 0, write: 0 }) => [billed("a1", 640, cache), { ...billed("a2", 1_000, cache), content: [{ type: "text", text: "" }] }]
  const h = harness({ idle: false, budget: 600 })
  h.state.rows = [...pair(), user("u1", "z".repeat(928))]
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await setImmediate()
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await setImmediate()
  assert.equal(h.state.compact, 1, "532 estimated tokens bill like 638 and pass the 600-token budget")
})

test("the growth gate compares calibrated NEW durable growth with the whole soft budget", async () => {
  const billed = (id, input) => ({ id, type: "assistant", model,
    tokens: { input, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, content: [{ type: "text", text: "x".repeat(8_000) }] })
  // Billed growth of 4,000 against 2,000 estimated tokens of the row in between: scale 2.
  const calibration = [billed("a1", 640), { ...billed("a2", 4_640), content: [{ type: "text", text: "" }] }]
  const fire = harness({ idle: false, budget: 4_000 })
  fire.state.rows = [...calibration, native("c0"), user("u1", "z".repeat(8_408))]
  await fire.controller.onContext({ ...event(), messages: projectHistory(fire.state.rows).messages })
  await setImmediate()
  await fire.controller.onContext({ ...event(), messages: projectHistory(fire.state.rows).messages })
  await setImmediate()
  assert.equal(fire.state.compact, 1, "2,102 estimated tokens bill like 4,204 and cross the 4,000-token budget")
  const quiet = harness({ idle: false, budget: 4_000 })
  quiet.state.rows = [...calibration, native("c0"), user("u1", "z".repeat(7_600))]
  await quiet.controller.onContext({ ...event(), messages: projectHistory(quiet.state.rows).messages })
  await setImmediate()
  assert.equal(quiet.state.compact, 0, "1,900 estimated tokens bill like 3,800, still below the soft budget")
})

test("unusable usage data falls back to native chars/4 estimate units", async () => {
  const usage = { input: 640, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
  const billed = (id, tokens) => ({ id, type: "assistant", model, tokens, content: [{ type: "text", text: "x".repeat(1_200) }] })
  const tail = { id: "a2", type: "assistant", model, tokens: { ...usage, input: 1_000 }, content: [{ type: "text", text: "" }] }
  const variants = [
    ["a billed ratio outside the clamp", [billed("a1", usage), { ...tail, tokens: { ...usage, input: 1_540 } }]],
    ["a model change across the pair", [billed("a1", usage), { ...tail, model: { providerID: "provider", id: "other" } }]],
    ["a checkpoint across the pair", [billed("a1", usage), native("c1"), tail]],
    ["rows without provider usage", [user("a1", "x".repeat(1_200)), tail]],
  ]
  for (const [name, rows] of variants) {
    const trigger = harness({ idle: false, budget: 600 })
    trigger.state.rows = [...rows, user("u1", "z".repeat(928))]
    await trigger.controller.onContext({ ...event(), messages: projectHistory(trigger.state.rows).messages })
    await setImmediate()
    assert.equal(trigger.state.compact, 0, "unusable usage data never inflates growth past the budget line", name)
  }
})

test("an unknown window announces its disabled budget trigger instead of failing silently", async (t) => {
  const warnings = []
  t.mock.method(console, "warn", (text) => warnings.push(text))
  const h = harness({ idle: false, debug: true })
  h.state.rows = [assistant("a1", "x".repeat(360_000))]
  await armGate(h)
  // The window can vanish mid-round; only the ref's own lookup decides what is known.
  h.state.models = []
  h.state.info.model = { providerID: "provider", id: "switched" }
  await h.controller.onContext({ ...event(), model: { providerID: "provider", id: "switched" }, messages: projectHistory(h.state.rows).messages })
  await setImmediate()
  assert.equal(h.state.compact, 0)
  assert.ok(warnings.some((text) => text.includes("budget trigger is disabled")), "the disabled trigger is logged when debugging")
})

test("system and tool definitions are not new growth while the complete request fits", async () => {
  const h = harness({ idle: false, budget: 100 })
  h.state.rows = [user("u1", "x".repeat(160))]
  const messages = projectHistory(h.state.rows).messages
  for (let i = 0; i < 3; i++) {
    await h.controller.onContext({ ...event(), messages, system: [{ type: "text", text: "system".repeat(10_000) }], tools: { giant: { description: "tool".repeat(10_000), input: {} } } })
    await setImmediate()
  }
  assert.equal(h.state.compact, 0)
})

test("budget compaction requires enough new growth and does not repeat on a large checkpoint", async () => {
  const h = harness({ idle: false, budget: 1_000 })
  const prior = native("prior", "checkpoint")
  const request = (id, text) => ({ ...event(), messages: [
    { id, role: "user", content: [{ type: "text", text: "large retained context ".repeat(500) }] },
    ...(text ? [{ role: "user", content: [{ type: "text", text }] }] : []),
  ] })
  h.state.rows = [prior, user("u1", "x".repeat(900))]
  await h.controller.onContext(request("prior", "x".repeat(900)))
  await setImmediate()
  assert.equal(h.state.compact, 0, "225 new tokens are below the budget; retained context is not new growth")
  h.state.rows = [prior, user("u1", "x".repeat(4_800))]
  await h.controller.onContext(request("prior", "x".repeat(4_800)))
  await setImmediate()
  // The crossing arms at build N and pays at build N+1.
  await h.controller.onContext(request("prior", "x".repeat(4_800)))
  await setImmediate()
  assert.equal(h.state.compact, 1)
  h.controller.onCompactionFinished("s")
  h.state.rows = [native("next", "large checkpoint")]
  for (let i = 0; i < 3; i++) {
    await h.controller.onContext(request("next"))
    await setImmediate()
  }
  assert.equal(h.state.compact, 1, "zero growth after compaction must not loop")
})

test("model window lookups are cached by provider and model, and missing models can retry", async () => {
  const h = harness({ idle: false })
  const models = [
    { ...model, limit: { context: 100_000 } },
    { providerID: "provider", id: "model2", limit: { context: 40_000 } },
    { providerID: "other", id: "model", limit: { context: 80_000 } },
  ]
  let lookups = 0
  h.ctx.model.list = async () => { lookups++; return { data: models } }
  h.state.rows = [user("u1", "small")]
  const check = (ref) => h.controller.onContext({ ...event(), model: ref, messages: projectHistory(h.state.rows).messages })
  await check(model)
  await check({ ...model, variant: "another" })
  assert.equal(lookups, 1)
  await check({ providerID: "provider", id: "model2" })
  await check({ providerID: "other", id: "model" })
  assert.equal(lookups, 3)
  await check({ providerID: "new", id: "late" })
  assert.equal(lookups, 4)
  models.push({ providerID: "new", id: "late", limit: { context: 20_000 } })
  await check({ providerID: "new", id: "late" })
  assert.equal(lookups, 5)
  await check({ providerID: "new", id: "late" })
  assert.equal(lookups, 5)
})

test("unsupported background preparation is refused, while encrypted fallback remains native", async () => {
  const h = harness()
  h.state.rows = [user("u1", "precomputed archive"), { id: "a1", type: "assistant", content: [
    { type: "tool", id: "tool-opaque", name: "read", state: { status: "completed", input: { path: "original.ts" }, content: [{ type: "text", text: "archived tool data" }] } },
  ] }]
  const precompute = event()
  await assert.rejects(h.controller.onCompaction(precompute), /requires compaction.background: false/)
  assert.equal(precompute.result, undefined)
  assert.match(await h.store.getRow("u1"), /precomputed archive/)
  assert.equal(h.state.prompts.length, 0)

  h.state.rows = [native("c1", ""), user("u2", "new request"), running("c2")]
  const encrypted = event()
  await h.controller.onCompaction(encrypted)
  assert.equal(encrypted.result, undefined)
  assert.equal(h.state.prompts.length, 0)
  assert.match(await h.controller.recall("s", { query: "new" }), /Native checkpoint has no textual summary/)
  assert.match(await h.controller.recall("s", { id: "tool-opaque" }), /original\.ts[\s\S]*archived tool data/)
})

test("the plugin needs no permission surface, and a broken tool registration fails fast", async (t) => {
  const warnings = []
  t.mock.method(console, "warn", (text) => warnings.push(text))
  const h = harness()
  h.ctx.permission = undefined
  await install(h.ctx)
  assert.deepEqual([...h.state.hooks.keys()], ["prompt", "context", "compaction", "fork", "experimental.idle"], "the awaited fork and idle hooks register without any permission surface")
  assert.deepEqual([...h.state.tools.keys()], ["recall", "checkpoint_now"], "recall and checkpoint_now are the whole tool surface; the round hold is automatic, not a tool")
  assert.equal(warnings.length, 0, "nothing is optional, so nothing warns")

  const broken = harness()
  broken.ctx.tool.transform = async () => { throw new Error("tool surface changed") }
  await assert.rejects(install(broken.ctx), /tool surface changed/, "a failed registration rejects instead of half-registering")
})

test("setup registers success-only idle events and clears the subscription", async () => {
  const h = harness({ idle: 1, budget: 40 })
  h.state.rows = [user("u", "x".repeat(800))]
  let subscribed, closed = false, wake
  const queue = []
  h.ctx.event.subscribe = ({ types, signal }) => (async function* () {
    subscribed = types
    while (!signal.aborted) {
      if (queue.length) yield queue.shift()
      else await new Promise((resolve) => { wake = resolve; signal.addEventListener("abort", resolve, { once: true }) })
    }
    closed = true
  })()
  const push = (type) => {
    if (subscribed.includes(type)) { queue.push({ type, data: { sessionID: "s" } }); wake?.() }
  }
  const cleanup = await setup(h.ctx)
  await setImmediate()
  assert.deepEqual([...h.state.hooks.keys()], ["prompt", "context", "compaction", "fork", "experimental.idle"])
  assert.deepEqual(subscribed, ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.compaction.ended", "session.compaction.failed", "session.deleted"])
  assert.equal(h.state.tool.name, "recall")
  assert.equal(h.state.tool.description, RECALL_DESCRIPTION)
  assert.deepEqual(h.state.tool.options, { codemode: false })
  await h.state.hooks.get("context")({ ...event(), messages: projectHistory(h.state.rows).messages })
  await h.ctx.session.generate({ prompt: WORKING_PROMPT })
  await setImmediate()
  assert.equal(h.state.compact, 0, "Failed, interrupted and transient generation do not trigger idle compaction")
  await h.state.hooks.get("prompt")(prompt())
  assert.equal(h.state.compact, 0, "no successful turn means no deferred marker")
  push("session.execution.succeeded")
  await setImmediate()
  await setImmediate()
  assert.equal(h.state.compact, 0, "a successful round repays the armed gate as a marker, never an unsteered immediate cut")
  assert.deepEqual(await h.store.getDeferredCompaction(), { checkpoint: null, after: "u", tokens: 200, threshold: 1 })
  await h.state.hooks.get("prompt")(prompt())
  assert.equal(h.state.compact, 1, "the repayment marker admits at the next prompt, steered by it")
  await h.state.hooks.get("prompt")(prompt())
  assert.equal(h.state.compact, 1, "one prompt admits one cut; the marker never re-arms while the boundary holds")
  h.state.rows = [native("checkpoint")]
  push("session.compaction.ended")
  push("session.execution.succeeded")
  await setImmediate()
  await setImmediate()
  assert.equal(h.state.compact, 1, "A compaction-only execution does not loop")
  h.state.rows = [user("u", "an idle session with work")]
  assert.match((await h.state.tool.execute({ query: "idle" }, { sessionID: "s" })).content, /Nothing is archived to search yet/)
  push("session.deleted")
  await setImmediate()
  await setImmediate()
  assert.equal([...h.storage.values.keys()].some((key) => key.startsWith("sessions/s/")), false)
  cleanup()
  await setImmediate()
  assert.equal(closed, true)
})

test("event subscription retries after end or error, and stops after cleanup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const warnings = t.mock.method(console, "warn", () => {})
  const h = harness({ idle: 1 })
  h.state.rows = [user("u1", "completed work")]
  let subscriptions = 0, lastSignal
  h.ctx.event.subscribe = ({ signal }) => {
    lastSignal = signal
    subscriptions++
    if (subscriptions === 1) return (async function* () {})()
    if (subscriptions === 2) return (async function* () { throw new Error("stream failure") })()
    if (subscriptions === 3) return (async function* () {
      yield { type: "session.execution.succeeded", data: { sessionID: "s" } }
    })()
    return (async function* () {
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
    })()
  }
  const cleanup = await setup(h.ctx)
  await h.state.hooks.get("context")({ ...event(), messages: projectHistory(h.state.rows).messages })
  await setImmediate()
  assert.equal(subscriptions, 1)
  t.mock.timers.tick(250)
  await setImmediate()
  assert.equal(subscriptions, 2)
  t.mock.timers.tick(500) // A failed attempt doubles the gap.
  await setImmediate()
  await setImmediate()
  assert.equal(subscriptions, 3)
  t.mock.timers.tick(250) // A delivered event reset the backoff to a prompt retry.
  await setImmediate()
  await setImmediate()
  assert.equal(subscriptions, 4)
  assert.equal(h.state.compact, 0)
  await h.state.hooks.get("prompt")(prompt())
  assert.equal(h.state.compact, 1)
  cleanup()
  await setImmediate()
  t.mock.timers.tick(5_000)
  await setImmediate()
  assert.equal(lastSignal.aborted, true)
  assert.equal(subscriptions, 4)
  assert.ok(warnings.mock.calls.some((call) => String(call.arguments[0]).includes("event subscription")), "stream failures warn without debug mode")
})

test("a failed handler is not a failed subscription: each failure is named, the stream stays up, and a failed deletion recovers on its own", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {})
  const h = harness()
  let subscriptions = 0, wake
  const queue = []
  h.ctx.event.subscribe = ({ signal }) => {
    subscriptions++
    return (async function* () {
      while (!signal.aborted) {
        if (queue.length) yield queue.shift()
        else await new Promise((resolve) => { wake = resolve; signal.addEventListener("abort", resolve, { once: true }) })
      }
    })()
  }
  const push = (type, sessionID = "s") => { queue.push({ type, data: { sessionID } }); wake?.() }
  const cleanup = await setup(h.ctx)
  await setImmediate()
  const named = (type) => warnings.mock.calls.filter((call) => call.arguments[0] === `[nextdcp] ${type}`).length
  // A deletion whose cleanup fails: its tombstone stays, and recovery takes over at once.
  const scan = h.storage.scan.bind(h.storage)
  let failing = true
  h.storage.scan = async (query) => {
    if (failing && query.prefix === "sessions/s/") { failing = false; throw new Error("deletion scan failed") }
    return scan(query)
  }
  push("session.deleted")
  await setImmediate()
  await setImmediate()
  assert.equal(named("session.deleted"), 1, "the failure is named by its event")
  assert.equal(h.storage.values.get("deleted/s"), "cleared", "the cleanup retried through its journal without a resubscription")
  // An ownership read that fails, for another event.
  const get = h.storage.get.bind(h.storage)
  let unreadable = true
  h.storage.get = async (key) => {
    if (unreadable && key.startsWith("sessions/t/owner")) throw new Error("storage read failed")
    return get(key)
  }
  push("session.execution.succeeded", "t")
  await setImmediate()
  await setImmediate()
  assert.equal(named("session.execution.succeeded"), 1)
  unreadable = false
  let dispatched = 0
  h.ctx.session.context = async () => { dispatched++; return [] }
  push("session.execution.succeeded", "t")
  await setImmediate()
  await setImmediate()
  assert.equal(dispatched, 1, "an event behind the failed ones still dispatched on the same stream")
  assert.equal(subscriptions, 1, "which was never rebuilt")
  assert.ok(!warnings.mock.calls.some((call) => String(call.arguments[0]).includes("event subscription")), "a handler's failure is never reported as the stream's")
  await cleanup()
})

test("deletion drains a blocked raw archive write before its final clear and closes reloaded controllers", { timeout: 5_000 }, async (t) => {
  t.mock.method(console, "warn", () => {})
  const h = harness(), entered = deferred(), release = deferred()
  const set = h.storage.set.bind(h.storage)
  h.storage.set = async (key, value) => {
    if (key === "sessions/s/rows/u1") { entered.resolve(); await release.promise }
    return set(key, value)
  }
  h.state.rows = [user("u1", "private raw material"), running("c1")]
  const cut = event(), compacting = h.controller.onCompaction(cut)
  await entered.promise
  let deleted = false
  const deleting = h.controller.onDeleted("s").then(() => { deleted = true })
  await setImmediate()
  assert.equal(deleted, false, "non-cancellable storage must drain, not race the clear")
  release.resolve()
  await Promise.all([compacting, deleting])
  assert.equal(cut.result, undefined, "a deleted cut cannot publish a handoff")
  assert.ok(![...h.storage.values.keys()].some((key) => key.startsWith("sessions/s/")))
  assert.equal(h.storage.values.get("deleted/s"), "cleared")
  const before = h.storage.writes.length
  const reloaded = createController(h.ctx)
  await reloaded.onCompaction(event())
  assert.match(await reloaded.recall("s", { id: "u1" }), /archive is closed/)
  assert.equal(h.storage.writes.length, before, "a durable tombstone prevents resurrection after reload")
})

test("transient deletion scan and remove failures leave a visible pending journal and recover on plugin reload", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {})
  for (const failure of ["scan", "remove"]) {
    const h = harness()
    await compactRows(h, [user("u1", "private raw material"), running("c1")])
    const scan = h.storage.scan.bind(h.storage), remove = h.storage.remove.bind(h.storage)
    let fail = true
    h.storage.scan = async (options) => {
      if (failure === "scan" && fail && options.prefix === "sessions/s/") { fail = false; throw new Error("transient clear scan failure") }
      return scan(options)
    }
    h.storage.remove = async (key) => {
      if (failure === "remove" && fail && key === "sessions/s/rows/u1") { fail = false; throw new Error("transient clear remove failure") }
      return remove(key)
    }
    await assert.rejects(h.controller.onDeleted("s"), /transient clear/)
    assert.equal(h.storage.values.get("deleted/s"), true, "unfinished cleanup remains durable")
    assert.ok([...h.storage.values.keys()].some((key) => key.startsWith("sessions/s/")))
    assert.match(await createController(h.ctx).recall("s", { id: "u1" }), /archive is closed/, "pending cleanup still fences stale writers and readers")
    await h.controller.dispose()
    const cleanup = await setup(h.ctx)
    await setImmediate()
    assert.ok(![...h.storage.values.keys()].some((key) => key.startsWith("sessions/s/")), `${failure}: startup recovery finishes raw deletion`)
    assert.equal(h.storage.values.get("deleted/s"), "cleared")
    assert.equal((await createProjectStore(h.storage, "test").graduatedNotes()).length, 1, "recovery does not duplicate graduated notes")
    await cleanup()
  }
  assert.equal(warnings.mock.calls.filter((call) => String(call.arguments[0]).includes("cleanup remains pending")).length, 2, "failures warn even without debug mode")
})

test("startup deletion recovery retries after a storage outage without blocking plugin registration", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const warnings = t.mock.method(console, "warn", () => {}), h = harness()
  await h.store.archiveRows([user("u1", "raw bytes left by a previous instance")])
  await h.storage.set("deleted/s", true)
  const scan = h.storage.scan.bind(h.storage)
  let fail = true, subscriptions = 0
  h.storage.scan = async (options) => {
    if (fail && options.prefix === "deleted/") { fail = false; throw new Error("journal temporarily unavailable") }
    return scan(options)
  }
  h.ctx.event.subscribe = ({ signal }) => (async function* () {
    subscriptions++
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
  })()
  const cleanup = await setup(h.ctx)
  await setImmediate()
  assert.ok(h.state.tools.has("recall"), "recovery failure does not half-register the plugin")
  assert.equal(subscriptions, 1, "journal recovery never blocks the event stream")
  t.mock.timers.tick(250)
  await setImmediate()
  assert.equal(h.storage.values.get("deleted/s"), "cleared")
  assert.equal(await h.store.getRow("u1"), undefined)
  assert.equal(subscriptions, 1)
  assert.ok(warnings.mock.calls.some((call) => String(call.arguments[0]).includes("deletion recovery")))
  await cleanup()
})

test("one stuck deletion retries independently while other tombstones and live deletion events still clear", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  t.mock.method(console, "warn", () => {})
  const h = harness(), remove = h.storage.remove.bind(h.storage)
  for (const id of ["stuck", "z-pending", "live"]) await createStore(h.storage, id).archiveRows([user("u1", "private bytes")])
  for (const id of ["stuck", "z-pending"]) await h.storage.set(`deleted/${id}`, true)
  let fail = true
  h.storage.remove = async (key) => {
    if (fail && key.startsWith("sessions/stuck/")) throw new Error("one namespace is temporarily unavailable")
    return remove(key)
  }
  h.ctx.event.subscribe = ({ signal }) => (async function* () {
    yield { type: "session.deleted", location, data: { sessionID: "live" } }
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
  })()
  const cleanup = await setup(h.ctx)
  await setImmediate()
  assert.equal(h.storage.values.get("deleted/stuck"), true)
  for (const id of ["z-pending", "live"]) {
    assert.equal(h.storage.values.get(`deleted/${id}`), "cleared")
    assert.equal(await createStore(h.storage, id).getRow("u1"), undefined)
  }
  fail = false
  t.mock.timers.tick(250)
  await setImmediate()
  assert.equal(h.storage.values.get("deleted/stuck"), "cleared")
  assert.equal(await createStore(h.storage, "stuck").getRow("u1"), undefined)
  await cleanup()
})

test("unload drains a pending recovery scan but does not start deletion after disposal", { timeout: 5_000 }, async () => {
  const h = harness(), entered = deferred(), release = deferred(), scan = h.storage.scan.bind(h.storage)
  await h.store.archiveRows([user("u1", "pending raw bytes")])
  await h.storage.set("deleted/s", true)
  h.storage.scan = async (options) => {
    if (options.prefix === "deleted/") { entered.resolve(); await release.promise }
    return scan(options)
  }
  const recovering = h.controller.recoverDeleted()
  await entered.promise
  const disposing = h.controller.dispose()
  release.resolve()
  await Promise.all([recovering, disposing])
  assert.match(await h.store.getRow("u1"), /pending raw bytes/)
  assert.equal(h.storage.values.get("deleted/s"), true, "the next live instance owns the remaining cleanup")
})

test("deletion cancels generation and ignores a late non-cooperative model response", { timeout: 5_000 }, async (t) => {
  t.mock.method(console, "warn", () => {})
  const h = harness(), entered = deferred(), release = deferred()
  let signal
  h.ctx.session.generate = async (_input, options) => {
    signal = options.signal
    entered.resolve()
    await release.promise
    return { text: JSON.stringify(h.state.handoff) }
  }
  h.state.rows = [user("u1", "private generation input"), running("c1")]
  const cut = event(), compacting = h.controller.onCompaction(cut)
  await entered.promise
  const deleting = h.controller.onDeleted("s")
  assert.equal(signal.aborted, true)
  release.resolve()
  await Promise.all([compacting, deleting])
  assert.equal(cut.result, undefined)
  assert.ok(![...h.storage.values.keys()].some((key) => key.startsWith("sessions/s/")))
  assert.ok(![...h.storage.values.keys()].some((key) => key.startsWith("projects/test/episodes/")), "an uncommitted generation cannot graduate")
})

test("unload drains a blocked model RPC write, then rejects further RPC work without deleting saved data", { timeout: 5_000 }, async () => {
  const h = harness(), entered = deferred(), release = deferred()
  await h.controller.registerModels()
  const rpc = h.state.rpc, set = h.storage.set.bind(h.storage)
  h.storage.set = async (key, value) => {
    if (key === "sessions/s/model") { entered.resolve(); await release.promise }
    return set(key, value)
  }
  const saving = rpc.set({ sessionID: "s", preference: { mode: "main" } }, errorContext)
  await entered.promise
  let disposed = false
  const disposing = h.controller.dispose().then(() => { disposed = true })
  await setImmediate()
  assert.equal(disposed, false)
  release.resolve()
  await Promise.all([saving, disposing])
  assert.deepEqual(h.storage.values.get("sessions/s/model"), { mode: "main" }, "unload is not session deletion")
  const before = h.storage.writes.length
  await assert.rejects(rpc.set({ sessionID: "s", preference: { mode: "default" } }, errorContext), /archive is closed/)
  assert.equal(h.storage.writes.length, before)
  assert.equal(h.storage.values.get("deleted/s"), undefined)
})

test("deletion also drains RPC writes and a stale RPC cannot recreate its namespace", { timeout: 5_000 }, async () => {
  const h = harness(), entered = deferred(), release = deferred()
  await h.controller.registerModels()
  const rpc = h.state.rpc, set = h.storage.set.bind(h.storage)
  h.storage.set = async (key, value) => {
    if (key === "sessions/s/model") { entered.resolve(); await release.promise }
    return set(key, value)
  }
  const saving = rpc.set({ sessionID: "s", preference: { mode: "main" } }, errorContext)
  await entered.promise
  const deleting = h.controller.onDeleted("s")
  release.resolve()
  await Promise.all([saving, deleting])
  await assert.rejects(rpc.get({ sessionID: "s" }), /archive is closed/)
  assert.ok(![...h.storage.values.keys()].some((key) => key.startsWith("sessions/s/")))
})

test("cleanup cannot process a deletion event that was still resolving its owner", { timeout: 5_000 }, async () => {
  const h = harness(), entered = deferred(), release = deferred()
  await h.store.archiveRows([user("u1", "must survive an unload")])
  h.ctx.session.get = async () => { entered.resolve(); await release.promise; return owned(h.state.info) }
  h.ctx.event.subscribe = () => (async function* () { yield { type: "session.deleted", data: { sessionID: "s" } } })()
  const cleanup = await setup(h.ctx)
  await entered.promise
  const cleaning = cleanup()
  release.resolve()
  await cleaning
  assert.match(await h.store.getRow("u1"), /must survive an unload/)
  assert.equal(h.storage.values.get("deleted/s"), undefined)
})

test("global lifecycle events are isolated by directory, workspace and persisted ownership", async () => {
  const h = harness(), foreign = { directory: "C:/other-project" }
  assert.equal(await h.controller.acceptsEvent("s", foreign), false)
  assert.equal(await h.controller.acceptsEvent("s", { ...location, workspaceID: "other-workspace" }), false)
  assert.equal(await h.controller.acceptsEvent("s", location), true)
  await createStore(h.storage, "foreign").saveOwner({ projectID: "other", location: foreign, subagent: false })
  h.ctx.session.get = async () => { throw new Error("session no longer exists") }
  assert.equal(await h.controller.acceptsEvent("foreign"), false)
  assert.equal(await h.controller.acceptsEvent("unknown"), false, "missing ownership is never guessed from the plugin location")
  await h.store.saveOwner({ projectID: "test", location, subagent: false })
  const reloaded = createController(h.ctx)
  assert.equal(await reloaded.acceptsEvent("s"), true, "recorded ownership survives the session and plugin instance")
})

test("graduated notes never cross actual project ownership even when plugin storage is shared", async () => {
  const a = harness()
  a.state.handoff.archive = "Title: Project A\nalpha_private_project_needle"
  await compactRows(a, [user("u1", "source in project A"), running("c1")])
  await a.controller.onDeleted("s")
  const b = harness({}, a.storage)
  b.ctx.location = { directory: "C:/project-b", project: { id: "project-b" } }
  b.state.info = { ...b.state.info, projectID: "project-b", location: { directory: "C:/project-b" } }
  b.controller = createController(b.ctx)
  assert.doesNotMatch(await b.controller.recall("session-b", { query: "alpha_private_project_needle", layer: "full" }), /(recall id=)?P1 page/)
  assert.match(await b.controller.recall("session-b", { id: "P1" }), /No matching/)
  const same = harness({}, a.storage)
  assert.match(await same.controller.recall("new-a", { query: "alpha_private_project_needle", layer: "full" }), /(recall id=)?P1 page/)
})

test("warm project-note caches observe another instance's graduation without a checkpoint change", async () => {
  const h = harness()
  assert.match(await h.controller.recall("observer", { query: "fresh_graduation_needle", layer: "full" }), /Nothing is archived/)
  await createProjectStore(h.storage, "test").graduate([{ note: "fresh_graduation_needle", end: Date.now() }], "deleted-writer")
  assert.match(await h.controller.recall("observer", { query: "fresh_graduation_needle", layer: "full" }), /(recall id=)?P1 page/)
  assert.match(await h.controller.recall("observer", { id: "P1" }), /fresh_graduation_needle/)
})

test("native fallback facts and standing constraints both reach the next stateless FULL regeneration", async (t) => {
  t.mock.method(console, "warn", () => {})
  const h = harness()
  h.state.handoff.working.constraints = ["Preserve the exact request."]
  const first = await compactRows(h, [user("u1", "initial work. Preserve the exact request."), running("c1")])
  h.state.failGenerate = true
  h.state.rows = [completed("c1", first), user("u2", "native-only facts next"), running("c2")]
  await h.controller.onCompaction(event())
  h.state.failGenerate = false
  addCheap(h)
  await saveModel(h, { mode: "specific", model: cheap })
  await compactRows(h, [native("c2", "NATIVE_ONLY_FACT: the verified port is 4317"), user("u3", "follow up"), running("c3")])
  const prompt = h.state.stateless.at(-1).prompt
  assert.match(prompt, /NATIVE_ONLY_FACT: the verified port is 4317/)
  assert.match(prompt, /Preserve the exact request\./)
  const carried = await h.store.getCheckpoint("c2")
  assert.deepEqual(carried.working, { objective: "Continue current work", constraints: [stored("Preserve the exact request.")], state: [], next: [], references: [] },
    "the native cut keeps the parent's stable half — never its state or next, which the native summary supersedes")
  assert.equal(carried.note, carriedNote("E1"))
  assert.deepEqual((await h.store.getCheckpoint("c3")).working.constraints, [stored("Preserve the exact request.")])
})

test("selected-model failure plus invalid main fallback exhausts exactly TWO attempts", async (t) => {
  t.mock.method(console, "warn", () => {})
  const h = harness()
  const first = await compactRows(h, [user("u1", "seed"), running("c1")])
  addCheap(h)
  await saveModel(h, { mode: "specific", model: cheap })
  h.state.failStateless = true
  h.ctx.session.generate = async ({ prompt }) => { h.state.prompts.push(prompt); return { text: "not JSON" } }
  h.state.rows = [completed("c1", first), user("u2", "later suffix"), running("c2")]
  const cut = event()
  await h.controller.onCompaction(cut)
  assert.equal(cut.result, undefined, "native fallback remains available after the bounded pipeline")
  assert.equal(h.state.stateless.length, 1)
  assert.equal(h.state.prompts.length, 2, "one seed plus one main-model fallback, never a third repair")
  assert.match(h.state.stateless[0].prompt, /"previous":\{"objective":"Continue current work"/, "the selected model receives the prior state as data")
  assert.match(h.state.prompts.at(-1), /The previous attempt failed:.*request failed/)
})

test("capacity counts every projected request component even when soft scheduling is disabled", async () => {
  const oversized = "x".repeat(370_000)
  const cases = [
    ["system", (h, request) => { request.system.push({ type: "text", text: oversized }) }],
    ["tool definitions", (h, request) => { request.tools = { giant: { description: oversized, input: { type: "object" } } } }],
    ["checkpoint", (h) => { h.state.rows.unshift(native("prior", oversized)) }],
    ["shell output", (h) => { h.state.rows.push({ id: "shell", type: "shell", command: "build", output: { output: oversized } }) }],
    ["skill", (h) => { h.state.rows.push({ id: "skill", type: "skill", name: "giant", text: oversized }) }],
    ["user skill body", (h) => { h.state.rows[0].skills = [{ name: "giant", text: oversized }] }],
  ]
  for (const [label, prepare] of cases) {
    const h = harness({ idle: false, budget: false }), request = event()
    h.state.rows = [user("u", "some new growth")]
    prepare(h, request)
    request.messages = projectHistory(h.state.rows).messages
    await h.controller.onContext(request)
    await setImmediate()
    assert.equal(h.state.compact, 1, label)
    assert.equal((await h.store.getGateStats()).capacity, 1, label)
  }
})

test("inline compaction does not repeat the checkpoint or user snippets already in its session context", async () => {
  const h = harness()
  h.state.handoff.working.constraints = []
  const first = await compactRows(h, [user("u1", "first task"), running("c1")])
  h.state.handoff.working.state = ["Verified current fact"]
  await compactRows(h, [completed("c1", first), user("u2", "later task"), running("c2")])
  const data = generationData(h.state.prompts.at(-1))
  assert.ok(!("previous" in data), "native generation already sees the rendered canonical checkpoint")
  assert.ok(!("users" in data), "quote resolution belongs to the validator, not a duplicate user directory")
})

test("generated host-derived constraints are dropped and reported, never silently promoted into permanent memory", async () => {
  const h = harness()
  const constraint = "Use the elevation helper for administrator tasks."
  h.state.queue = [{ ...h.state.handoff, working: { ...h.state.handoff.working, constraints: [constraint] } }]
  const result = await compactRows(h, [user("u1", "Review this plugin."), { id: "host", type: "system", text: constraint }, running("c1")])
  assert.equal(h.state.prompts.length, 2, "a rule no user message proves spends the one repair on its proof")
  assert.match(h.state.prompts[1], /previous attempt failed: the handoff dropped 1 proposed constraint that no user message proves and no standing rule repeats: constraint "Use the elevation helper for administrator tasks\." .*or leave it out/)
  assert.match(await h.storage.get("sessions/s/model/warning"), /handoff dropped 1 proposed constraint: constraint "Use the elevation helper for administrator tasks\." \(not a quote from a user message, and no standing rule matches it: send a rule in your own words as \{rule, quote\}\)\. Standing rules are unchanged\./)
  assert.deepEqual((await h.store.getCheckpoint("c1")).working.constraints, [])
  assert.doesNotMatch(stateOf(result.summary), /elevation helper/)
  assert.match(result.summary, /\n\nLast cut: Dropped at the cut: constraint "Use the elevation helper for administrator tasks\." \(not a quote from a user message, and no standing rule matches it: send a rule in your own words as \{rule, quote\}\)\.$/,
    "the drop is named where the next context reads it, never silently")
  assert.match(await h.store.getRow("host"), /elevation helper/, "the original evidence is still archived")
})

test("a generated cut reads a key near its field's name and says so in its note, after what it dropped", async () => {
  const h = harness()
  const { constraints, objective, ...rest } = h.state.handoff.working
  h.state.queue = [{ archiv: h.state.handoff.archive, workng: { ...rest, objctive: "Ship it." }, retiredConstraints: [{ constraint: "Never standing.", quote: "some user words" }] }]
  const result = await compactRows(h, [user("u1", "Review this plugin."), running("c1")])
  assert.equal(h.state.prompts.length, 1, "nothing was refused a repair")
  const checkpoint = await h.store.getCheckpoint("c1")
  assert.deepEqual([checkpoint.working.objective, checkpoint.working.next], ["Ship it.", ["Continue the task"]], "the cut lands on the handoff as read")
  assert.match(result.summary, /Conclusions of the last cut \(E1\):\nWork: preserve the exact request\./, "its archive too")
  assert.match(result.summary, /\n\nLast cut: Dropped at the cut: retirement "Never standing\." \([^)]*\)\. Keys read as their fields: archiv as archive; workng as working; objctive as objective\.$/,
    "after what it dropped, the reads where the next context reads them")
})

test("the first checkpoint recognizes a real question reply without repair or native fallback", async () => {
  const quote = "don't hesitate to search for insights online whenever useful."
  for (const stateless of [false, true]) {
    const h = harness({ idle: false, budget: false })
    if (stateless) { addCheap(h); await saveModel(h, { mode: "specific", model: cheap }) }
    h.state.handoff.working.constraints = [quote]
    const reply = questionRow([[`It seems you're acting in quite a generic way, ${quote}`]], "call_human_reply")
    reply.content[0].state.content = [{ type: "text", text: `User answered: ${quote}` }]
    h.state.rows = [user("u1", "Investigate the model-list mismatch."), reply]
    assert.match(await h.controller.checkpointNow({}, toolContext), /Prepared:/)
    const result = await compactRows(h, [...h.state.rows, running("c1")])
    assert.equal(result.metadata.nextdcp.author, "compactor")
    assert.deepEqual((await h.store.getCheckpoint("c1")).working.constraints, [stored(quote, "call_human_reply")], "the human's answer is the proof, never the tool's prose")
    assert.equal(h.state.prompts.length, stateless ? 0 : 1)
    assert.equal(h.state.stateless.length, stateless ? 1 : 0)
    assert.equal(h.state.warnings.length, 0)
    assert.match(await h.store.getRow(reply.id), /metadata.*answers/)
    assert.ok((await h.controller.recall("s", { id: "call_human_reply" })).includes(quote), "the source call remains recallable")
    if (stateless) assert.ok(h.state.stateless[0].prompt.includes(quote), "the selected model sees the complete original reply")
  }
})

test("main-authored seeds and later retirements share structured human-answer proof at admission and cut", async () => {
  const h = harness({ idle: false, budget: false })
  const quote = "don't hesitate to search for insights online whenever useful."
  h.state.rows = [user("u1", "Investigate the model list."), questionRow([[quote]])]
  h.state.failGenerate = h.state.failStateless = true
  const input = edit({ ...h.state.handoff.working, constraints: [quote] })
  assert.match((await publishCheckpoint(h, input)).output, /Prepared:.*edit staged/)
  const first = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(first.metadata.nextdcp.author, "main")
  assert.deepEqual((await h.store.getCheckpoint("c1")).working.constraints, [stored(quote, "call_question")], "pinned where the edit judged it")
  await h.controller.onCompactionFinished("s")
  const withdrawal = "You may stop remembering my web-search preference."
  h.state.rows = [completed("c1", first), questionRow([[withdrawal]], "call_withdrawal")]
  const next = { ...edit({ constraints: [] }), retire: [{ constraint: quote, quote: withdrawal }] }
  assert.match((await publishCheckpoint(h, next, true, { ...toolContext, messageID: "assistant-2", id: "checkpoint-2" })).output, /Prepared:.*edit staged/)
  const result = await compactRows(h, [...h.state.rows, running("c2")])
  const saved = await h.store.getCheckpoint("c2")
  assert.equal(result.metadata.nextdcp.author, "main")
  assert.deepEqual(saved.working.constraints, [])
  assert.deepEqual(saved.retiredConstraints, [{ constraint: quote, quote: withdrawal, messageID: "call_withdrawal" }])
  assert.equal(h.state.prompts.length + h.state.stateless.length, 0)
})

test("an archived question answer authorizes a new protected constraint; a post-boundary one cannot", async () => {
  const quote = "Always ask before publishing."
  const refused = /Dropped from the edit: constraint "Always ask before publishing\." \(not a quote from a user message, and no standing rule matches it: send a rule in your own words as \{rule, quote\}\)\./
  // A main-authored edit: the archived answer locates the rule, which is pinned to it; the rest stages.
  const direct = harness({ idle: false, budget: false }), reply = questionRow([[quote]])
  const first = await compactRows(direct, [user("u1", "First task"), reply, running("c1")])
  await direct.controller.onCompactionFinished("s")
  direct.state.rows = [reply, completed("c1", first), user("u2", "Continue the task.")]
  const kept = await publishCheckpoint(direct, edit({ constraints: [quote] }))
  assert.match(kept.output, /edit staged — Merged state: 0 state, 1 next, 1 kept rules \(admitted: "Always ask before publishing\."\), ~\d+ tokens; kept rules ~\d+, counted apart; archive note ~\d+, counted apart\./)
  assert.equal((await compactRows(direct, [...direct.state.rows, running("c2")])).metadata.nextdcp.author, "main")
  assert.deepEqual((await direct.store.getCheckpoint("c2")).working.constraints, [stored(quote, "call_question")], "the cut keeps the rule where the edit pinned it")

  // An answer newer than the boundary is no one's evidence yet: dropped from the edit and named; the rest stages.
  const late = harness({ idle: false, budget: false })
  const seed = await compactRows(late, [user("u1", "First task"), running("c1")])
  await late.controller.onCompactionFinished("s")
  late.state.rows = [completed("c1", seed), user("u2", "Continue the task.")]
  const staged = await publishCheckpoint(late, edit({ constraints: [quote] }))
  assert.match(staged.output, refused)
  late.state.rows.push(questionRow([[quote]]))
  const result = await compactRows(late, [...late.state.rows, running("c2")])
  assert.equal(result.metadata.nextdcp.author, "main")
  assert.deepEqual((await late.store.getCheckpoint("c2")).working.constraints, [])

  // The same proposals from the compactor: the archived answer admits in one generation; the late one is
  // dropped and reported, never repaired into memory.
  const h = harness(), source = questionRow([[quote]])
  const archived = await compactRows(h, [user("u1", "First task"), source, running("c1")])
  h.state.queue = [{ ...h.state.handoff, working: { ...h.state.handoff.working, constraints: [quote] } }]
  const admitted = await compactRows(h, [source, completed("c1", archived), user("u2", "Continue the task."), running("c2")])
  assert.equal(admitted.metadata.nextdcp.author, "compactor")
  assert.deepEqual((await h.store.getCheckpoint("c2")).working.constraints, [stored(quote, "call_question")])
  assert.equal(h.state.prompts.length, 2, "one generation per cut; nothing is repaired")
  assert.equal(await h.storage.get("sessions/s/model/warning"), undefined)
  const stray = harness(), lone = await compactRows(stray, [user("u1", "First task"), running("c1")])
  stray.state.queue = [{ ...stray.state.handoff, working: { ...stray.state.handoff.working, constraints: [quote] } }]
  const dropped = await compactRows(stray, [completed("c1", lone), user("u2", "Continue the task."), running("c2"), questionRow([[quote]])])
  assert.equal(dropped.metadata.nextdcp.author, "compactor")
  assert.deepEqual((await stray.store.getCheckpoint("c2")).working.constraints, [])
  assert.equal(stray.state.prompts.length, 3, "one generation per cut, and the lost proposal's one repair")
  // The repair leaves the rule out: the standing handoff still names the drop, once.
  assert.match(await stray.storage.get("sessions/s/model/warning"), /handoff dropped 1 proposed constraint: constraint "Always ask before publishing\." \(not a quote from a user message, and no standing rule matches it: send a rule in your own words as \{rule, quote\}\)\. Standing rules are unchanged\./)
  assert.equal((await stray.storage.get("sessions/s/model/warning")).match(/handoff dropped/g)?.length, 1)
})

test("a metadata-only human-answer change selects regeneration, both before admission and at the cut", async () => {
  for (const timing of ["admission", "cut"]) {
    const h = harness({ idle: false, budget: false })
    const reply = questionRow([["Original human preference"]])
    h.state.rows = [user("u1", "Investigate this issue."), reply]
    await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
    const change = () => { reply.content[0].state.metadata.answers[0][0] = "Changed human preference" }
    if (timing === "admission") change()
    const input = edit({ ...h.state.handoff.working, objective: "STALE_QUESTION_EDIT" })
    const { output } = await publishCheckpoint(h, input, false)
    assert.match(output, timing === "admission" ? /Prepared:.*Edit not staged:.*evidence changed/ : /Prepared:.*edit staged/)
    if (timing === "cut") change()
    const result = await compactRows(h, [...h.state.rows, running("c1")])
    assert.equal(result.metadata.nextdcp.author, "compactor")
    assert.doesNotMatch(result.summary, /STALE_QUESTION_EDIT/)
    assert.equal(h.state.prompts.length, 1)
    // A staged edit the cut cannot use is named in the summary it left behind; one never staged is not.
    if (timing === "cut") assert.match(result.summary, /\n\nLast cut: The staged edit was not used \(.+evidence changed.+\); this state was generated at the cut\.$/)
    else assert.doesNotMatch(result.summary, /Last cut/)
  }
})

test("question-shaped metadata from another tool authorizes no constraint: the proposal is dropped and reported", async () => {
  const h = harness({ idle: false, budget: false }), quote = "Always ask before publishing."
  const reply = questionRow([[quote]])
  reply.content[0].name = "read"
  const unproven = { ...h.state.handoff, working: { ...h.state.handoff.working, constraints: [quote] } }
  h.state.queue = [unproven, unproven]
  h.state.rows = [user("u1", "Review this plugin."), reply, running("c1")]
  const cut = event()
  await h.controller.onCompaction(cut)
  assert.ok(cut.result, "an unproven entry fails neither the handoff nor the cut")
  assert.deepEqual((await h.store.getCheckpoint("c1")).working.constraints, [], "unsupported rules are neither promoted")
  assert.doesNotMatch(stateOf(cut.result.summary), /Always ask before publishing/, "nor silently kept")
  assert.match(cut.result.summary, /\n\nLast cut: Dropped at the cut: constraint "Always ask before publishing\." \(not a quote from a user message, and no standing rule matches it: send a rule in your own words as \{rule, quote\}\)\./)
  assert.equal(h.state.prompts.length, 2, "the lost entry spends the one repair; its second drop stands")
  assert.match(h.state.prompts[1], /previous attempt failed: the handoff dropped 1 proposed constraint/)
  assert.match(await h.storage.get("sessions/s/model/warning"), /handoff dropped 1 proposed constraint: constraint "Always ask before publishing\." \(not a quote from a user message, and no standing rule matches it: send a rule in your own words as \{rule, quote\}\)/)
})

test("a repair for lost rules stays with the compaction model that proposed them; the main model is not called in", async () => {
  const h = harness()
  addCheap(h)
  await saveModel(h, { mode: "specific", model: cheap })
  const stray = { ...h.state.handoff, working: { ...h.state.handoff.working, constraints: ["Always ask before publishing."] } }
  h.state.queue = [stray, h.state.handoff]
  await compactRows(h, [user("u1", "Review this plugin."), running("c1")])
  assert.equal(h.state.stateless.length, 2, "the repair is the configured model's second attempt")
  for (const request of h.state.stateless) assert.deepEqual(request.model, cheap)
  assert.match(h.state.stateless[1].prompt, /previous attempt failed: the handoff dropped 1 proposed constraint/)
  assert.equal(h.state.prompts.length, 0, "the main model generates nothing")
  assert.ok(!h.state.warnings.some((item) => /using the main model for the remaining attempt/.test(String(item.data?.message ?? ""))))
  assert.match(await h.storage.get("sessions/s/model/warning"), /handoff dropped 1 proposed constraint: constraint "Always ask before publishing\."/, "the repair left the rule out: the drop is named once")
})

test("a repair that proves the rule in the user's words commits it; the wording the first attempt proposed is named as dropped, since it is not what stands", async () => {
  const h = harness()
  const quote = "Always ask before publishing."
  h.state.rows = [user("u1", `Ship the release today. ${quote}`), running("c1")]
  const proven = { ...h.state.handoff, working: { ...h.state.handoff.working, constraints: [quote] } }
  const paraphrase = { ...proven, working: { ...proven.working, constraints: ["Never publish without my approval."] } }
  h.state.queue = [paraphrase, proven]
  await compactRows(h, h.state.rows)
  assert.deepEqual((await h.store.getCheckpoint("c1")).working.constraints, [stored(quote)], "the second attempt's wording is the user's own")
  assert.equal(h.state.prompts.length, 2, "the paraphrase spends the one repair on the proof")
  assert.match(await h.storage.get("sessions/s/model/warning"), /^The compactor's handoff dropped 1 proposed constraint: constraint "Never publish without my approval\." .*\. Standing rules are unchanged\.$/)
})

test("between attempts that each fall short, a valid one outranks a defective one and fewer lost rules outrank a shorter handoff", async () => {
  const h = harness()
  const one = { ...h.state.handoff, working: { ...h.state.handoff.working, constraints: ["Rule one unproven."] } }
  // Both over budget: the one that dropped one rule stands over the shorter one that dropped two.
  const probe = harness()
  const measured = measureWorking(probe.state.handoff.working, "").size
  const over = harness({ memory: { budget: measured - 2 } })
  await over.controller.registerModels()
  over.state.queue = [
    { ...h.state.handoff, working: { ...h.state.handoff.working, constraints: ["Rule one unproven.", "Rule two unproven."] } },
    { ...one, working: { ...one.working, state: ["P".repeat(400)] } },
  ]
  /** Every warning of the cut, in order: the durable history, whatever a client saw. */
  const said = async (h, pattern) => JSON.parse(await h.storage.get("sessions/s/model/warnings")).some((item) => pattern.test(item.message))
  const fewer = await compactRows(over, [user("u1", "words"), running("c1")])
  assert.match(fewer.summary, /P{20}/, "the longer handoff that dropped fewer rules stands")
  assert.ok(await said(over, /Working state exceeded its budget \(\d+ > \d+ estimated tokens\); accepted the valid handoff that dropped the fewest proposed constraints \(1; the shortest dropped 2\) rather than falling back to unbounded native compaction\./))
  assert.match(fewer.summary, /\n\nLast cut: (.* )?Dropped at the cut: constraint "Rule one unproven\." .*; constraint "Rule two unproven\." .*\.$/, "both rules the cut proposed are named, once each")
  assert.match(await over.storage.get("sessions/s/model/warning"), /^The compactor's handoff dropped 2 proposed constraints: /, "the drop, said once, is the warning left standing")
  // One in budget, one drifting: the valid one stands over a shorter defective one.
  const valid = harness()
  const padded = { ...one, working: { ...one.working, state: ["V".repeat(300)] } }
  valid.state.queue = [padded, { ...h.state.handoff, archive: "Title: 验证修复\n继续验证修复结果。" }]
  const result = await compactRows(valid, [user("u1", "words"), running("c1")])
  assert.match(result.summary, /V{20}/)
  assert.ok(await said(valid, /accepted the valid handoff in budget and in English over a shorter defective one rather than falling back to unbounded native compaction\./))
  assert.match(await valid.storage.get("sessions/s/model/warning"), /^The compactor's handoff dropped 1 proposed constraint: constraint "Rule one unproven\." .*\. Standing rules are unchanged\.$/)
})

test("a direct unsupported constraint is dropped from the edit and named, without requesting another model", async () => {
  const h = harness()
  h.state.rows = [user("u1", "Review this plugin.")]
  const input = edit({ ...h.state.handoff.working, constraints: ["Only use immutable releases."] })
  assert.match((await publishCheckpoint(h, input)).output, /^Prepared:.*edit staged — Merged state: 0 state, 1 next, 0 kept rules, ~\d+ tokens; archive note ~\d+, counted apart\. Dropped from the edit: constraint "Only use immutable releases\." \(not a quote from a user message, and no standing rule matches it: send a rule in your own words as \{rule, quote\}\)\./)
  assert.equal(h.state.compact, 0)
  const result = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(result.metadata.nextdcp.author, "main", "the rest of the edit stages and commits")
  assert.deepEqual((await h.store.getCheckpoint("c1")).working.constraints, [])
  assert.equal(h.state.prompts.length + h.state.stateless.length, 0)
})

test("a later checkpoint call of the same round re-stages over the earlier one: the boundary moves, the edit continues its state, and its retirements stand", async () => {
  const h = harness({ idle: false, budget: false })
  const constraint = "Do not disturb the active plugin.", quote = "You may now replace the active plugin."
  h.state.handoff.working.constraints = [constraint]
  const seed = await compactRows(h, [user("old", constraint), running("c0")])
  const generations = h.state.prompts.length + h.state.stateless.length
  await h.controller.onCompactionFinished("s")
  h.state.rows = [completed("c0", seed), user("u1", quote)]
  const first = { ...edit({ constraints: [] }), retire: [{ constraint, quote }] }
  assert.match((await publishCheckpoint(h, first)).output, /Validated working-state edit staged — Merged state: 0 state, 1 next, 0 kept rules \(none new\), ~\d+ tokens; archive note ~\d+, counted apart\. Continue with/)
  assert.match(await h.controller.checkpointNow(first, toolContext), /^Already pending: a staged checkpoint is waiting for your next action\./, "a repeat of the same publication is a concurrent duplicate")
  const later = (step) => ({ ...toolContext, messageID: `assistant-${step}`, id: `checkpoint-${step}` })
  const second = await publishCheckpoint(h, { working: { next: ["Replace the plugin, then run its tests."] } }, true, later(2))
  assert.match(second.output, /^Prepared: the compact state is staged at this step boundary\. Re-staged over the earlier call of this round: this call's boundary and edit replace it\. Validated working-state edit staged — Merged state: 0 state, 1 next, 0 kept rules \(none new\), ~\d+ tokens; archive note ~\d+, counted apart\. Continue with/)
  const third = await publishCheckpoint(h, { working: { constraints: [constraint] } }, true, later(3))
  assert.match(third.output, /Re-staged over the earlier call.*Dropped from the edit: constraint "Do not disturb the active plugin\." \(retired in this handoff, so not kept\)\./, "a rule the earlier edit retired stays gone")
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "main", "the latest call's publication owns the cut")
  const saved = await h.store.getCheckpoint("c1")
  assert.deepEqual(saved.working, { objective: "Continue current work", constraints: [], state: [], next: ["Replace the plugin, then run its tests."], references: [] },
    "the later edit continues the earlier edit's state, not the committed checkpoint's")
  assert.deepEqual(saved.retiredConstraints, [{ constraint, messageID: "u1", quote }])
  assert.equal(saved.episode.summary, "Title: Main-authored checkpoint\nCurrent work and exact next action.", "an edit without a note keeps the earlier call's")
  assert.equal(h.state.prompts.length + h.state.stateless.length, generations, "no edit of the round asked for a generation")
})

test("a re-stage that fails validation restores the earlier staging", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  assert.match((await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "FIRST_EDIT_STANDS" }))).output, /edit staged/)
  const later = { ...toolContext, messageID: "assistant-2", id: "checkpoint-2" }
  const broken = await publishCheckpoint(h, edit({ ...h.state.handoff.working, state: "not a list" }), true, later)
  assert.match(broken.output, /^Not admitted: Invalid checkpoint edit schema: state must be a string list\. Nothing of this edit was kept: send it whole again\. The earlier staged edit stands and its cut lands at your next step\.$/)
  assert.match(await h.controller.checkpointNow({}, toolContext), /^Already pending: a staged checkpoint is waiting for your next action\./, "the earlier call's staging stands")
  assert.match(await h.controller.checkpointNow(edit({ ...h.state.handoff.working, objective: "FIRST_EDIT_STANDS" }), later), /Re-staged over the earlier call.*edit staged/)
})

test("a step may carry file edits beside the checkpoint: recorded at staging, judged at the cut, recallable after it", async () => {
  const h = harness()
  h.state.rows = [user("u1", "work behind a main edit with edits beside it")]
  const beside = [fileEdit("edit-1"), { type: "tool", id: "write-1", name: "write", state: { status: "pending", input: { path: "notes.md", content: "Kept" } } }]
  const staged = await publishCheckpoint(h, edit({ ...h.state.handoff.working, next: ["Verify the staged edit"] }), true, toolContext, beside)
  assert.match(staged.output, /^Prepared:.*edit staged/, "running and pending file edits beside the call are admitted")
  assert.equal(h.state.compact, 0)
  for (const part of beside) settle(part)
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "main", "each edit completed with the input it had: the author's state lands")
  assert.deepEqual((await h.store.getCheckpoint("c1")).working.next, ["Verify the staged edit"])
  assert.equal((await h.store.getCall("edit-1")).result.value, "Applied by edit-1", "the sibling's result is archived with the publication row and stays recallable after the cut")
  assert.deepEqual((await h.store.getCall("write-1")).input, { path: "notes.md", content: "Kept" })
})

test("an edit beside the checkpoint that fails before the cut regenerates the staging, and the warning names it", async () => {
  const h = harness()
  h.state.rows = [user("u1", "work")]
  const beside = [fileEdit("edit-1"), fileEdit("edit-2")]
  assert.match((await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "STALE_MAIN_EDIT" }), true, toolContext, beside)).output, /edit staged/)
  settle(beside[0])
  settle(beside[1], "error")
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "compactor", "the author never saw that its second edit failed")
  assert.doesNotMatch(cut.summary, /STALE_MAIN_EDIT/)
  assert.match(await h.storage.get("sessions/s/model/warning"), /main-authored checkpoint edit \(step 1: the edit beside it failed\); the compactor will regenerate from the actual cut/)
})

test("a step that cannot carry a cut leaves the edit to the compactor, naming the call beside the checkpoint and the repair", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  const streaming = await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "NOT_STAGED" }), true, toolContext,
    [{ type: "tool", id: "edit-1", name: "edit", state: { status: "running", input: '{"path":"src/a.ts","oldStr' } }])
  assert.match(streaming.output, /^Prepared:.*Edit not staged: the edit beside it is still streaming\. The compactor will generate from the staged boundary\. Your edit is kept for this round: send the checkpoint again as the only call of your next step, in part or whole — what you leave out carries from it; \{\} drops it, and any other tool call lands the cut here, the compactor generating\./,
    "a streaming part holds its input as text: refused, never hashed")
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "compactor")
  assert.doesNotMatch(cut.summary, /NOT_STAGED/)
  // Over a staged edit the boundary moves and the earlier edit goes with it, as any regeneration.
  const over = harness({ idle: false, budget: false })
  over.state.rows = [user("u1", "work")]
  assert.match((await publishCheckpoint(over, edit({ ...over.state.handoff.working, objective: "EARLIER" }))).output, /edit staged/)
  const beside = await publishCheckpoint(over, edit({ ...over.state.handoff.working, objective: "LATER" }), true, callAt(2),
    [{ type: "tool", id: "sh", name: "bash", state: { status: "completed", input: { command: "ls" }, content: [{ type: "text", text: "a.ts" }] } }])
  assert.match(beside.output, /^Prepared:.*Re-staged over the earlier call of this round: this call's boundary replaces it\. Edit not staged: the bash beside it is not a file edit or write\. The compactor will generate from the staged boundary\. Your edit is kept for this round:.*compactor generating\./)
  // The boundary is bare again, so a checkpoint call alone does not land its cut: the retry reaches the base.
  const retry = await publishCheckpoint(over, shrunk(), true, callAt(3))
  assert.match(retry.output, /^Prepared:.*Re-staged over the earlier call of this round: this call's boundary and edit replace it\. Built over the refused edit of this round: the archive, the objective and next carry from it\. Validated working-state edit staged/,
    "the base kept by the refusal holds the earlier staging's archive and the re-stage's objective and next")
  assert.equal((await compactRows(over, [...over.state.rows, running("c1")])).metadata.nextdcp.author, "main")
  assert.deepEqual((await over.store.getCheckpoint("c1")).working, { objective: "LATER", constraints: [], state: ["Fact: the detail lives in notes.md."], next: ["Continue the task"], references: [] })
})

test("an edit kept from a step that cannot carry a cut is the round's base: the retry in part stages over it, on its own step alone", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  const beside = [{ type: "tool", id: "edit-1", name: "edit", state: { status: "running", input: '{"path":"src/a.ts","oldStr' } }]
  const kept = await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "KEPT" }), true, toolContext, beside)
  assert.match(kept.output, /^Prepared:.*Edit not staged: the edit beside it is still streaming\. The compactor will generate from the staged boundary\. Your edit is kept for this round: send the checkpoint again as the only call of your next step, in part or whole — what you leave out carries from it; \{\} drops it, and any other tool call lands the cut here, the compactor generating\./,
    "nothing of the edit was refused: it is kept for a retry, in part or whole")
  const retry = await publishCheckpoint(h, shrunk(), true, callAt(2))
  assert.match(retry.output, /^Prepared: the compact state is staged at this step boundary\. Re-staged over the earlier call of this round: this call's boundary and edit replace it\. Built over the refused edit of this round: the archive, the objective and next carry from it\. Validated working-state edit staged — Merged state: 1 state, 1 next, 0 kept rules \(none new\), ~\d+ tokens; archive note ~\d+, counted apart\. Continue with/,
    "the state alone stages: the kept archive, objective and next carry, and the note names them")
  // The base's step is not the proposal's record: its streaming edit is no recordable sibling, and
  // the cut lands all the same — a recorded step holding it would fail as changed after staging.
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "main", "the proposal records the retry's step alone")
  assert.equal((await h.store.getCheckpoint("c1")).episode.summary, "Title: Main-authored checkpoint\nCurrent work and exact next action.", "the kept edit's archive")
  assert.deepEqual((await h.store.getCheckpoint("c1")).working, { objective: "KEPT", constraints: [], state: ["Fact: the detail lives in notes.md."], next: ["Continue the task"], references: [] })

  // The retry is judged on what it saw: a result of the base's own step arriving after it was authored
  // is evidence the author never saw, and the cut regenerates as for any staged edit.
  const late = harness({ idle: false, budget: false })
  late.state.rows = [user("u1", "work")]
  const streaming = [{ type: "tool", id: "edit-1", name: "edit", state: { status: "running", input: '{"path":"src/a.ts","oldStr' } }]
  await publishCheckpoint(late, edit({ ...late.state.handoff.working, objective: "KEPT" }), true, toolContext, streaming)
  assert.match((await publishCheckpoint(late, shrunk(), true, callAt(2))).output, /edit staged/)
  settle(streaming[0])
  assert.equal((await compactRows(late, [...late.state.rows, running("c1")])).metadata.nextdcp.author, "compactor")
  assert.match(await late.storage.get("sessions/s/model/warning"), /Conversation evidence changed after the model authored the edit/)
})

test("{} consumes an edit kept from a step that cannot carry a cut; a retry refused in validation leaves it standing, and each result says which", async () => {
  const bash = () => [{ type: "tool", id: "sh", name: "bash", state: { status: "completed", input: { command: "ls" } } }]
  const spent = harness({ idle: false, budget: false })
  spent.state.rows = [user("u1", "work")]
  assert.match((await publishCheckpoint(spent, edit({ ...spent.state.handoff.working, objective: "KEPT" }), true, toolContext, bash())).output, /Your edit is kept for this round:.*\{\} drops it,/)
  assert.match((await publishCheckpoint(spent, {}, true, callAt(2))).output, /^Prepared: the compact state is staged at this step boundary\. Re-staged over the earlier call of this round: this call's boundary replaces it\. The compactor will generate the working state at the staged boundary\. Continue with/,
    "{} delegates to the compactor and consumes the base, as the kept text says it does")
  assert.match((await publishCheckpoint(spent, shrunk(), true, callAt(3))).output, /^Not admitted: an authored edit needs archive conclusions: .*your working is kept for this round: send \{"archive":"…"\} alone; \{\} asks the compactor to generate instead\.$/,
    "no base stands for a state-only edit, and none is spoken of: the working is kept as any archive-less call's")

  const refused = harness({ idle: false, budget: false })
  refused.state.rows = [user("u1", "work")]
  await publishCheckpoint(refused, edit({ ...refused.state.handoff.working, objective: "KEPT" }), true, toolContext, bash())
  const stray = await publishCheckpoint(refused, edit({ ...refused.state.handoff.working, objective: "STRAY_NEVER_LANDS", progres: "a typo" }), true, callAt(2))
  assert.match(stray.output, /^Not admitted: Invalid checkpoint edit schema: unknown field progres; working takes objective, replyLanguage, addRules \(alias constraints\), lanes, state, next, references\. Nothing of this edit was kept; the earlier edit still carries — send the checkpoint again, in part or whole\.$/,
    "a validation refusal keeps nothing of its own edit, and says the base stands: the re-send may come in part")
  assert.match((await publishCheckpoint(refused, shrunk(), true, callAt(3))).output, /^Prepared:.*Built over the refused edit of this round: the archive \(written 2 steps ago\), the objective and next carry from it\. Validated working-state edit staged/,
    "the base outlived the refusal, its archive two steps old at the retry")
})

test("a second refusal of the same kind refreshes the kept base with the composed edit: the next retry carries what each earlier call sent", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  const bash = [{ type: "tool", id: "sh", name: "bash", state: { status: "completed", input: { command: "ls" } } }]
  await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "FIRST" }), true, toolContext, bash)
  const second = await publishCheckpoint(h, shrunk({ objective: "SECOND" }), true, callAt(2), bash)
  assert.match(second.output, /^Prepared:.*Edit not staged: the bash beside it is not a file edit or write\. The compactor will generate from the staged boundary\. Your edit is kept for this round:.*compactor generating\./,
    "the retry validated over the base, and its own step cannot carry: the base is refreshed, never spent")
  const third = await publishCheckpoint(h, { working: { objective: "THIRD" } }, true, callAt(3))
  assert.match(third.output, /^Prepared:.*Built over the refused edit of this round: the archive \(written 2 steps ago\), the state and next carry from it\. Validated working-state edit staged — Merged state: 1 state, 1 next, 0 kept rules \(none new\), ~\d+ tokens; archive note ~\d+, counted apart\. Objective reworded — was: "SECOND"\. Continue with/,
    "the first call's archive at its age, the second call's state and next: the refreshed base carries all three")
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "main")
  assert.deepEqual((await h.store.getCheckpoint("c1")).working, { objective: "THIRD", constraints: [], state: ["Fact: the detail lives in notes.md."], next: ["Continue the task"], references: [] })
})

test("a base's retirements are named among what a retry carries; one that re-sends all the rest is told the base lends nothing else", async () => {
  const own = { archive: "Title: Retry\nThe retry concluded the work.", working: { objective: "RESENT", state: [], next: [], references: [] } }
  const plain = harness({ idle: false, budget: false })
  plain.state.rows = [user("u1", "work")]
  await publishCheckpoint(plain, oversized())
  assert.match((await publishCheckpoint(plain, own, true, callAt(2))).output, /Built over the refused edit of this round: nothing of it carries\./)
  const constraint = "Do not disturb the active plugin.", quote = "You may now replace the active plugin."
  const retired = harness({ idle: false, budget: false })
  retired.state.handoff.working.constraints = [constraint]
  const seed = await compactRows(retired, [user("old", constraint), running("c0")])
  await retired.controller.onCompactionFinished("s")
  retired.state.rows = [completed("c0", seed), user("u1", quote)]
  await publishCheckpoint(retired, { ...oversized(), retire: [{ constraint, quote }] })
  assert.match((await publishCheckpoint(retired, own, true, callAt(2))).output, /Built over the refused edit of this round: the retirements carry from it\./)
})

test("a re-stage over a staged step whose edit failed since is refused: the earlier staging stands, and its cut regenerates", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  const beside = [fileEdit("edit-1")]
  assert.match((await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "FIRST_STANDS" }), true, toolContext, beside)).output, /edit staged/)
  settle(beside[0], "error")
  const again = await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "SECOND" }), true, callAt(2))
  assert.match(again.output, /^Not admitted: the earlier staged call's step can no longer carry its edit \(step 1: the edit beside it failed\); that cut lands at your next step, the compactor generating\. Nothing was truncated or requested\./)
  assert.match(await h.controller.checkpointNow({}, toolContext), /^Already pending: a staged checkpoint is waiting for your next action\./, "the earlier call's staging stands")
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "compactor")
  assert.doesNotMatch(cut.summary, /FIRST_STANDS|SECOND/)
})

test("a size-refused edit keeps a base only in a step that can carry a cut: a retry built over it carries that step and lands; a failed edit beside it carries nothing", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "Ship Issue 2.")]
  const beside = [fileEdit("edit-1")]
  assert.match((await publishCheckpoint(h, oversized(), true, toolContext, beside)).output, /^Not admitted: the merged state/)
  settle(beside[0])
  const retry = await publishCheckpoint(h, shrunk(), true, callAt(2))
  assert.match(retry.output, /^Prepared:.*Built over the refused edit of this round.*edit staged/)
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "main", "the retry's record carries the refused call's step, whose edit completed")
  assert.deepEqual((await h.store.getCheckpoint("c1")).working, { objective: "Ship Issue 2", constraints: [], state: ["Fact: the detail lives in notes.md."], next: [], references: [] })

  const failed = harness({ idle: false, budget: false })
  failed.state.rows = [user("u1", "Ship Issue 2.")]
  const broken = [fileEdit("edit-1")]
  await publishCheckpoint(failed, oversized(), true, toolContext, broken)
  settle(broken[0], "error")
  assert.match((await publishCheckpoint(failed, shrunk(), true, callAt(2))).output,
    /^Not admitted: the refused edit of this round stands in a step that can no longer carry a cut \(step 1: the edit beside it failed\), so nothing carries from it; send the whole edit again\. Nothing was truncated or requested\./)
  assert.match((await publishCheckpoint(failed, shrunk(), true, callAt(3))).output, /^Not admitted: an authored edit needs archive conclusions/, "the base is gone: the next call stands on the committed state")

  // Refused for its size in a step that cannot carry a cut: no base either, and the refusal says both.
  const mixed = harness({ idle: false, budget: false })
  mixed.state.rows = [user("u1", "Ship Issue 2.")]
  const both = await publishCheckpoint(mixed, oversized(), true, toolContext, [{ type: "tool", id: "sh", name: "bash", state: { status: "completed", input: { command: "ls" } } }])
  assert.match(both.output, /^Not admitted: the merged state.*keep its path: the bash beside it is not a file edit or write; send the checkpoint again as the only call of a step\. Nothing carries from this edit: send it whole and shorter\. Nothing was truncated or requested\.$/)
  assert.match((await publishCheckpoint(mixed, shrunk(), true, callAt(2))).output, /^Not admitted: an authored edit needs archive conclusions/)
})

test("a second checkpoint call of one step is told that the other holds the staging and that its edit was not staged", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  const first = await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "FIRST" }))
  const second = { ...toolContext, id: "checkpoint-2" }, later = edit({ ...h.state.handoff.working, objective: "SECOND" })
  const told = await h.controller.checkpointNow(later, second)
  assert.match(told, /^Not admitted: another checkpoint call of this step holds the staging; this call's edit was not staged\. Its cut lands at your next step\./)
  first.row.content.push({ type: "tool", id: "checkpoint-2", name: "checkpoint_now", state: { status: "completed", input: later, content: [{ type: "text", text: told }] } })
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "compactor", "two checkpoints in one step still regenerate")
  assert.match(await h.storage.get("sessions/s/model/warning"), /step 1: its tool calls changed after staging\); the compactor will regenerate/)
})

test("a {} call over a staged edit is refused before anything is touched, and the staging stands with its edit", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  assert.match((await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "STAGED_EDIT" }))).output, /edit staged/)
  const bare = await publishCheckpoint(h, {}, true, callAt(2))
  assert.match(bare.output, /^Not admitted: \{\} asks the compactor to generate, which would replace the staged edit; it was not staged\. The staged cut lands at your next step\./)
  assert.match(await h.controller.checkpointNow({}, toolContext), /^Already pending: a staged checkpoint is waiting for your next action\./, "the earlier call's staging stands")
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "main")
  assert.match(cut.summary, /STAGED_EDIT/)
})

test("a working field sent at the root is read under working and a blank stray key dropped, each said in the staged result; the cut carries both as meant", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  // 0.59.0: the corpus's two refusals that each cost a round — `next` sent at the root, `lannes: []` beside `lanes`.
  const { next: _next, ...held } = h.state.handoff.working
  const staged = await publishCheckpoint(h, { ...edit({ ...held, lanes: [{ lane: "fix", status: "active" }], lannes: [] }), next: ["Run the suite"] })
  assert.match(staged.output, /^Prepared:.*Validated working-state edit staged — Merged state: 0 state, 1 next, 0 kept rules \(none new\), ~\d+ tokens; archive note ~\d+, counted apart\. Lanes: 1 \(1 active\)\. Keys read as their fields: next as working\.next\. Dropped from the edit: key "working\.lannes" \(blank: says nothing, and was not read as a field\)\. Continue with your next tool call/)
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "main", "the staged edit lands its cut")
  const kept = (await h.store.getCheckpoint("c1")).working
  assert.deepEqual([kept.next, kept.lanes], [["Run the suite"], [{ lane: "fix", status: "active" }]], "the root's next replaced the list; the blank stray cleared nothing")
})

test("a list sent as the JSON text of its list — at the root or under working — is read as the list and said in the staged result, after the keys read as their fields; a text that is no list's still refuses by name, with no note of a read", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  // 0.60.0: since 0.59.0, 28 refusals were list fields sent as text — the root's among them, where a host repair parses only in place.
  const { next: _next, state: _state, ...held } = h.state.handoff.working
  const text = '[{"lane":"fix","status":"active","progres":""}]'
  const staged = await publishCheckpoint(h, { ...edit({ ...held, lanes: text }), state: '["Fact: read from text."]', next: '["Run the suite"]' })
  assert.match(staged.output, /^Prepared:.*Validated working-state edit staged — Merged state: 1 state, 1 next, 0 kept rules \(none new\), ~\d+ tokens; archive note ~\d+, counted apart\. Lanes: 1 \(1 active\)\. Keys read as their fields: state as working\.state; next as working\.next\. Lists read from text: state \(1\), next \(1\), lanes \(1\)\. Dropped from the edit: key "working\.lanes\[0\]\.progres" \(blank: says nothing, and was not read as a field\)\. Continue with your next tool call/,
    "the root first, then working; a blank stray inside a decoded list is swept as an array's is")
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "main", "the decoded edit lands its cut")
  const kept = (await h.store.getCheckpoint("c1")).working
  assert.deepEqual([kept.state, kept.next, kept.lanes], [["Fact: read from text."], ["Run the suite"], [{ lane: "fix", status: "active" }]], "read as the lists they encode")
  const other = harness({ idle: false, budget: false })
  other.state.rows = [user("u1", "work")]
  const refused = await publishCheckpoint(other, edit({ ...other.state.handoff.working, objective: "NEVER_LANDS", state: "just words" }), true, callAt(1))
  assert.match(refused.output, /^Not admitted: Invalid checkpoint edit schema: state must be a string list\. Nothing of this edit was kept: send it whole again\.$/,
    "prose is no list's text: it stays as sent, for the refusal that names the field")
})

test("a refused validation keeps nothing and says so; over a staged edit, that edit still lands its cut", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  const beside = [fileEdit("edit-1")]
  assert.match((await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "FIRST_STANDS" }), true, toolContext, beside)).output, /edit staged/)
  settle(beside[0])
  // The tool's schema is open, so the stray key arrives here and is named; nothing of the edit is kept.
  const stray = await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "STRAY_NEVER_LANDS", progres: "a typo" }), true, callAt(2), [fileEdit("edit-2")])
  assert.match(stray.output, /^Not admitted: Invalid checkpoint edit schema: unknown field progres; working takes objective, replyLanguage, addRules \(alias constraints\), lanes, state, next, references\. Nothing of this edit was kept: send it whole again\. The earlier staged edit stands and its cut lands at your next step\.$/)
  assert.equal((await h.store.getCall("edit-2").catch(() => undefined)), undefined, "the refused call's step rides live: nothing of it was applied early")
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "main")
  assert.match(cut.summary, /FIRST_STANDS/)
  assert.doesNotMatch(cut.summary, /STRAY_NEVER_LANDS/)
})

test("a size refusal over a staged edit leaves the earlier hold whole with its record: the sibling edit beside the earlier call still lands", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  const beside = [fileEdit("edit-1")]
  assert.match((await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "FIRST_STANDS" }), true, toolContext, beside)).output, /edit staged/)
  settle(beside[0])
  const over = await publishCheckpoint(h, edit({ ...h.state.handoff.working, state: [`Fact ${"verified detail ".repeat(600)}`] }), true, callAt(2), [fileEdit("edit-2")])
  assert.match(over.output, /The earlier staged edit stands and its cut lands at your next step\. Nothing was truncated or requested\.$/)
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "main", "the refused call's step rides live past the earlier boundary; the earlier record is untouched")
  assert.match(cut.summary, /FIRST_STANDS/)
  assert.equal((await h.store.getCall("edit-1")).result.value, "Applied by edit-1")
})

test("an edit refused for its size stays the round's base: the refusal names the one field the retry sends alone, at the size it lands, and the retry carries its archive", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "Ship Issue 2.")]
  const refused = await publishCheckpoint(h, oversized())
  const [, by, asked, size, at, now] = refused.output.match(/^Not admitted: the merged state is ~\d+ tokens, above the 2000 ceiling by ~(\d+): cut at least ~(\d+), more rather than less; heaviest: state ~(\d+) \(1 item\); move reference detail \(tables, payloads, geometry\) into a file and keep its path, then send state alone at ~(\d+) tokens or less \(now ~(\d+)\), leaving the other fields out — they carry from this edit: \{"working":\{"state":\[…\]\}\} — or send \{\} for compactor generation\. Nothing was truncated or requested\.$/) ?? []
  assert.ok(by, `the heaviest field is named for the retry, with its call: ${refused.output}`)
  assert.equal(asked, by, "the cut asked is the overshoot")
  assert.equal(now, size, "the field's size as the line above weighed it")
  assert.equal(Number(at), Math.floor((Number(size) - Number(by) - Math.max(200, Number(by) / 2)) / 10) * 10,
    "the landing: the field's size, the overshoot and half of it again or 200 — whichever is larger — out, to tens")
  assert.equal(h.state.prompts.length + h.state.stateless.length, 0, "a refusal generates nothing")
  const retry = await publishCheckpoint(h, shrunk(), true, callAt(2))
  assert.match(retry.output, /^Prepared: the compact state is staged at this step boundary\. Built over the refused edit of this round: the archive and the objective carry from it\. Validated working-state edit staged — Merged state: 1 state, 0 next, 0 kept rules \(none new\), ~\d+ tokens; archive note ~\d+, counted apart\. Continue with/,
    "the note names what the retry left to the base")
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "main", "the retry's publication owns the cut")
  const saved = await h.store.getCheckpoint("c1")
  assert.equal(saved.episode.summary, "Title: First edit\nThe first edit concluded this and ruled out the other path.", "the refused call's archive")
  assert.deepEqual(saved.working, { objective: "Ship Issue 2", constraints: [], state: ["Fact: the detail lives in notes.md."], next: [], references: [] }, "the refused edit's fields, the retry's state")
  assert.equal(h.state.prompts.length + h.state.stateless.length, 0, "no call of the round asked for a generation")
})

test("a retry over a size-refused edit whose own step cannot carry a cut keeps the base: the call sent again, the state alone, stages over it", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "Ship Issue 2.")]
  assert.match((await publishCheckpoint(h, oversized())).output, /^Not admitted: the merged state.*then send state alone at ~\d+ tokens or less/)
  const retry = await publishCheckpoint(h, shrunk(), true, callAt(2), [{ type: "tool", id: "sh", name: "bash", state: { status: "completed", input: { command: "ls" } } }])
  assert.match(retry.output, /^Prepared:.*Edit not staged: the bash beside it is not a file edit or write\. The compactor will generate from the staged boundary\. Your edit is kept for this round: send the checkpoint again as the only call of your next step, in part or whole — what you leave out carries from it; \{\} drops it, and any other tool call lands the cut here, the compactor generating\./,
    "the retry validated over the base and came under the ceiling; only its step cannot carry the cut, and the tail says the base still carries")
  const again = await publishCheckpoint(h, shrunk(), true, callAt(3))
  assert.match(again.output, /^Prepared:.*edit staged/, "a call that staged no edit consumed nothing: the state-only call still carries the refused edit's archive")
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "main", "the third call's publication owns the cut")
  assert.equal((await h.store.getCheckpoint("c1")).episode.summary, "Title: First edit\nThe first edit concluded this and ruled out the other path.", "the refused call's archive")
})

test("over a size-refused base the omissions carry — lanes, next, objective — and a field sent empty empties", async () => {
  const lane = (name, status, extra = {}) => ({ lane: name, status, ...extra })
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "Ship Issue 2.")]
  await publishCheckpoint(h, oversized({ lanes: [lane("Design", "active", { doneWhen: "reviews settle" })], next: ["Settle the reviews."] }))
  const retry = await publishCheckpoint(h, shrunk(), true, callAt(2))
  assert.match(retry.output, /Built over the refused edit.*Merged state: 1 state, 1 next, 0 kept rules \(none new\), ~\d+ tokens; archive note ~\d+, counted apart\. Lanes: 1 \(1 active\)\./)
  assert.match((await compactRows(h, [...h.state.rows, running("c1")])).summary, /Objective \(omit to carry\): Ship Issue 2/, "the objective carries too")
  // Every list sent replaces its list: `next: []` empties what omitting `next` carries.
  const emptied = harness({ idle: false, budget: false })
  emptied.state.rows = [user("u1", "Ship Issue 2.")]
  await publishCheckpoint(emptied, oversized({ next: ["Settle the reviews."] }))
  assert.match((await publishCheckpoint(emptied, shrunk({ next: [] }), true, callAt(2))).output, /Built over the refused edit.*Merged state: 1 state, 0 next, 0 kept rules/)
})

test("a size-refused edit is a base of its round and checkpoint alone: a later round, a staged revert or another cut drops it, and the next edit is told", async () => {
  const bare = /^Not admitted: an authored edit needs archive conclusions/
  const gone = /^Not admitted: an authored edit needs archive conclusions.*Nothing carries from the edit refused earlier: its round ended or a cut landed\.$/
  const refuse = async (h) => assert.match((await publishCheckpoint(h, oversized())).output, /^Not admitted: the merged state/)
  const laterRound = harness({ idle: false, budget: false })
  laterRound.state.rows = [user("u1", "work")]
  await refuse(laterRound)
  laterRound.state.info = { model, time: { busy: 2 } }
  assert.match((await publishCheckpoint(laterRound, shrunk(), false, callAt(2))).output, gone, "a later round carries nothing, and the refusal says why nothing carried")
  const laterWhole = harness({ idle: false, budget: false })
  laterWhole.state.rows = [user("u1", "work")]
  await refuse(laterWhole)
  laterWhole.state.info = { model, time: { busy: 2 } }
  assert.match((await publishCheckpoint(laterWhole, edit({ ...laterWhole.state.handoff.working, objective: "WHOLE_LATER" }), true, callAt(2))).output,
    /^Prepared:.*Validated working-state edit staged —.* Nothing carries from the edit refused earlier: its round ended or a cut landed\. Not yet committed/,
    "a whole edit of a later round stages, told that the base is gone")
  const reverted = harness({ idle: false, budget: false })
  reverted.state.rows = [user("u1", "work")]
  await refuse(reverted)
  reverted.state.info = { model, time: { busy: 1 }, revert: { messageID: "u1" } }
  assert.match((await publishCheckpoint(reverted, shrunk(), false, callAt(2))).output, /^Not admitted: checkpointing needs an active round without a staged revert\./)
  reverted.state.info = { model, time: { busy: 1 } }
  assert.match((await publishCheckpoint(reverted, shrunk(), false, callAt(2))).output, bare, "a staged revert is no round to carry an edit across")
  const cut = harness({ idle: false, budget: false })
  cut.state.rows = [user("u1", "work")]
  await refuse(cut)
  const first = await compactRows(cut, [...cut.state.rows, running("c1")])
  cut.state.rows = [...cut.state.rows.slice(0, -1), completed("c1", first)]
  assert.match((await publishCheckpoint(cut, shrunk(), false, callAt(2))).output, gone, "the base belongs to the checkpoint it was refused over")
})

test("a size refusal over a bare boundary keeps the base, and its repair names the boundary the next tool call lands", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  assert.match((await publishCheckpoint(h, {}, true)).output, /^Prepared: the compact state is staged at this step boundary\. The compactor will generate the working state at the staged boundary\./)
  const over = await publishCheckpoint(h, oversized(), true, callAt(2))
  assert.match(over.output, /^Not admitted: the merged state is ~2\d{3} tokens, above the 2000 ceiling by ~\d+: .*keep its path, then send state alone at ~1[78]\d0 tokens or less \(now ~2\d{3}\), leaving the other fields out — they carry from this edit: \{"working":\{"state":\[…\]\}\} — or send \{\} for compactor generation, either as the only call of your next step: any other tool call lands the cut at the staged boundary, the compactor generating\. Nothing was truncated or requested\.$/,
    "the retry or {} as the next step's only call: anything else lands the boundary's cut")
  assert.match((await publishCheckpoint(h, shrunk(), true, callAt(3))).output, /^Prepared:.*Re-staged over the earlier call of this round: this call's boundary and edit replace it\. Built over the refused edit of this round: the archive and the objective carry from it\. Validated working-state edit staged/,
    "the base outlived the refusal over the bare boundary: the retry carries from it")
})

test("a step calling checkpoint_now alone lands a staged edit's cut, where a bare boundary's waits for its retry", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  assert.match((await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "SETTLED" }))).output, /edit staged/)
  assert.match((await publishCheckpoint(h, {}, true, callAt(2))).output, /^Not admitted: \{\} asks the compactor to generate.*The staged cut lands at your next step\./)
  assert.match((await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "TOO_LATE" }), true, callAt(3))).output,
    /^Already pending: A compaction request is guarded as pending; completion is not confirmed\./,
    "the refused call's own step is tool work past a staged edit: the cut lands before a later re-send")
})

test("a retry that sends its own archive borrows no note, and the result does not say the archive carries", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  await publishCheckpoint(h, oversized({ next: ["Settle the reviews."] }))
  const retry = await publishCheckpoint(h, { ...shrunk(), archive: "Title: Retry\nThe retry's own conclusions." }, true, callAt(2))
  assert.match(retry.output, /^Prepared:.*Built over the refused edit of this round: the objective and next carry from it\. Validated working-state edit staged — Merged state: 1 state, 1 next, 0 kept rules/, "the note is the retry's, naming the keys it left out: the archive is its own")
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal((await h.store.getCheckpoint("c1")).episode.summary, "Title: Retry\nThe retry's own conclusions.", "the cut keeps the retry's note")
})

test("{} after a size refusal stages compactor generation and consumes the base", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  await publishCheckpoint(h, oversized())
  assert.match((await publishCheckpoint(h, {}, true, callAt(2))).output, /^Prepared: the compact state is staged at this step boundary\. The compactor will generate the working state at the staged boundary\. /)
  assert.match((await publishCheckpoint(h, shrunk(), true, callAt(3))).output, /^Not admitted: an authored edit needs archive conclusions/, "a later edit of the round finds no base")
})

test("a language refusal keeps no base: the archive-less retry is refused as before", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  assert.match((await publishCheckpoint(h, { ...oversized(), archive: "Title: 验证修复\n继续验证修复结果。" })).output, /^Not admitted: Write the note and the working state in English/)
  assert.match((await publishCheckpoint(h, shrunk(), true, callAt(2))).output, /^Not admitted: an authored edit needs archive conclusions/)
})

test("a re-stage refused for its size keeps the first staging, whose cut still lands, and tells so", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  assert.match((await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "FIRST_STANDS" }))).output, /edit staged/)
  const over = await publishCheckpoint(h, edit({ ...h.state.handoff.working, state: [`Fact ${"verified detail ".repeat(600)}`] }), true, callAt(2))
  assert.match(over.output, /^Not admitted: the merged state is ~2\d{3} tokens, above the 2000 ceiling by ~\d+: cut at least ~\d+, more rather than less; heaviest: state ~2\d{3} \(1 item\); move reference detail \(tables, payloads, geometry\) into a file and keep its path\. The earlier staged edit stands and its cut lands at your next step\. Nothing was truncated or requested\.$/,
    "a refused re-stage cannot be retried, so no re-send and no base are offered")
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(cut.metadata.nextdcp.author, "main", "the first staging's cut applies")
  assert.match(cut.summary, /FIRST_STANDS/, "with the first edit, not the refused one")
})

test("what a size-refused edit dropped is told by the first call built on it, unless that call settles it — and past a second refusal", async () => {
  const rule = "Only use immutable releases."
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  const first = await publishCheckpoint(h, oversized({ constraints: [rule] }))
  assert.match(first.output, /^Not admitted: the merged state/)
  assert.doesNotMatch(first.output, /immutable/, "a size refusal returns no digest, so the drop went untold")
  assert.match((await publishCheckpoint(h, oversized(), true, callAt(2))).output, /^Not admitted: the merged state/)
  const third = await publishCheckpoint(h, shrunk(), true, callAt(3))
  assert.match(third.output, /Built over the refused edit.*Merged state: 1 state, 0 next, 0 kept rules \(none new\), ~\d+ tokens; archive note ~\d+, counted apart\. Dropped from the edit: constraint "Only use immutable releases\." \(not a quote from a user message, and no standing rule matches it: send a rule in your own words as \{rule, quote\}\)\./,
    "the second refusal stored the first edit's drop for the third call to tell")
  const settled = harness({ idle: false, budget: false })
  settled.state.rows = [user("u1", "work")]
  await publishCheckpoint(settled, oversized({ constraints: [rule] }))
  settled.state.rows.push(user("u2", rule))
  const proven = await publishCheckpoint(settled, shrunk({ constraints: [rule] }), true, callAt(2))
  assert.match(proven.output, /Merged state: 1 state, 0 next, 1 kept rules \(admitted: "Only use immutable releases\."\), ~\d+ tokens; kept rules ~\d+, counted apart; archive note ~\d+, counted apart\. Continue with/, "a rule the retry proves is no loss to report")
})

test("over a size-refused base the digest compares against the committed state: the open lane the refused edit dropped and the rule it admitted are still reported", async () => {
  const lane = (name, status, extra = {}) => ({ lane: name, status, ...extra })
  const h = harness({ idle: false, budget: false })
  h.state.handoff.working.lanes = [lane("Design", "active", { doneWhen: "reviews settle" }), lane("Docs", "pending")]
  const seed = await compactRows(h, [user("old", "Keep it simple, KISS."), running("c0")])
  await h.controller.onCompactionFinished("s")
  h.state.rows = [completed("c0", seed), user("u1", "Keep it simple, KISS.")]
  await publishCheckpoint(h, oversized({ lanes: [lane("Docs", "pending")], constraints: ["Keep it simple, KISS."] }))
  const retry = await publishCheckpoint(h, shrunk(), true, callAt(2))
  assert.match(retry.output, /Built over the refused edit.*Merged state: 1 state, 1 next, 1 kept rules \(admitted: "Keep it simple, KISS\."\), ~\d+ tokens; kept rules ~\d+, counted apart; archive note ~\d+, counted apart\. Lanes: 1 \(1 pending\)\. Objective reworded — was: "Continue current work"\. Its 1 open lane was kept\. Open lanes that left the plan: Design\. State at the cut: no lane is active while 1 lane remains open\. Continue with/,
    "the refused edit's own digest was never returned, so the retry reports its findings against what it replaces")
})

test("the regenerate path over a size-refused base stages no edit and keeps the base: the state alone, sent again once evidence is observed, stages over it", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  await publishCheckpoint(h, oversized(), false)
  const retry = await publishCheckpoint(h, shrunk(), false, callAt(2))
  assert.match(retry.output, /^Prepared: the compact state is staged at this step boundary\. Edit not staged: No current main-model evidence observation is available\. The compactor will generate from the staged boundary\. Your edit is kept for this round: send the checkpoint again as the only call of your next step, in part or whole — what you leave out carries from it; \{\} drops it, and any other tool call lands the cut here, the compactor generating\./)
  const again = await publishCheckpoint(h, shrunk(), true, callAt(3))
  assert.match(again.output, /^Prepared: the compact state is staged at this step boundary\. Re-staged over the earlier call of this round: this call's boundary and edit replace it\. Built over the refused edit of this round: the archive \(written 2 steps ago\) and the objective carry from it\. Validated working-state edit staged/,
    "nothing was consumed by a call that staged no edit: the base is spent by a proposal alone; the archive's age counts the assistant steps since it was written")
})

test("an explicit empty archive over a size-refused base is refused and carries nothing; the base stands for the next call", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  await publishCheckpoint(h, oversized())
  assert.match((await publishCheckpoint(h, { ...shrunk(), archive: "" }, true, callAt(2))).output, /^Not admitted: an authored edit needs archive conclusions/)
  assert.match((await publishCheckpoint(h, shrunk(), true, callAt(3))).output, /^Prepared: the compact state is staged at this step boundary\. Built over the refused edit of this round/)
})

test("a proven retirement the retry omits is in the saved record", async () => {
  const constraint = "Do not disturb the active plugin.", quote = "You may now replace the active plugin."
  const h = harness({ idle: false, budget: false })
  h.state.handoff.working.constraints = [constraint]
  const seed = await compactRows(h, [user("old", constraint), running("c0")])
  await h.controller.onCompactionFinished("s")
  h.state.rows = [completed("c0", seed), user("u1", quote)]
  await publishCheckpoint(h, { ...oversized(), retire: [{ constraint, quote }] })
  assert.match((await publishCheckpoint(h, shrunk(), true, callAt(2))).output, /^Prepared:.*Built over the refused edit of this round.*edit staged/)
  await compactRows(h, [...h.state.rows, running("c1")])
  const saved = await h.store.getCheckpoint("c1")
  assert.deepEqual(saved.retiredConstraints, [{ constraint, messageID: "u1", quote }])
  assert.deepEqual(saved.working.constraints, [])
})

test("the edit's result reports the merged state's counts, size and admitted rules, and refuses the state past the ceiling", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "Keep it simple, KISS.")]
  const sized = (repeat) => edit({ ...h.state.handoff.working, constraints: ["kiss"], state: [`Fact ${"verified detail ".repeat(repeat)}`] })
  const { output } = await publishCheckpoint(h, sized(1))
  assert.match(output, /edit staged — Merged state: 1 state, 1 next, 1 kept rules \(admitted: "Keep it simple, KISS\."\), ~\d+ tokens; kept rules ~\d+, counted apart; archive note ~\d+, counted apart\. Continue with/, "a small state carries no nudge")
  const later = (step) => ({ ...toolContext, messageID: `assistant-${step}`, id: `checkpoint-${step}` })
  // 300 × 16 characters render to ~1.3k estimated tokens: under the zone and the 2k ceiling. 600 exceed the ceiling.
  // Re-staged over the first call, the same bare quote is a rule already staged: re-sent, already kept.
  const above = await publishCheckpoint(h, sized(300), true, later(2))
  assert.match(above.output, /~1\d{3} tokens; kept rules ~\d+, counted apart; archive note ~\d+, counted apart\. 1 standing rule re-sent — already kept \("kiss" → "Keep it simple, KISS\."\); send only new rules\. Continue with/)
  const over = await publishCheckpoint(h, sized(600), true, later(3))
  assert.match(over.output, /^Not admitted: the merged state is ~2\d{3} tokens \(kept rules ~\d+, counted apart\), above the 2000 ceiling by ~\d+: cut at least ~\d+, more rather than less; heaviest: state ~2\d{3} \(1 item\); move reference detail \(tables, payloads, geometry\) into a file and keep its path\. The earlier staged edit stands and its cut lands at your next step\. Nothing was truncated or requested\.$/,
    "the heaviest section is named with its weight, the rules' apart; a one-rule list under a hundred tokens is no heaviest section")
  assert.equal(await h.storage.get("sessions/s/model/warning"), undefined, "size is a fact in the result; the one refusal is too, never a warning")
})

test("the edit's digest names its headroom past three quarters of the ceiling and is silent below; a state exactly at the ceiling is said to be at it", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "work")]
  const sized = (repeat) => edit({ ...h.state.handoff.working, state: [`Fact ${"verified detail ".repeat(repeat)}`] })
  const later = (step) => ({ ...toolContext, messageID: `assistant-${step}`, id: `checkpoint-${step}` })
  const small = await publishCheckpoint(h, sized(1))
  assert.match(small.output, /~\d+ tokens; archive note ~\d+, counted apart\. Continue with/)
  assert.doesNotMatch(small.output, /ceiling/, "below three quarters the ceiling stays out of sight while the state is small")
  // 420 × 16 characters render to ~1.7k estimated tokens: past three quarters of the 2k ceiling, under it.
  const near = await publishCheckpoint(h, sized(420), true, later(2))
  assert.match(near.output, /~1[5-9]\d{2} tokens, ~\d+ under the 2000 ceiling; archive note ~\d+, counted apart\. Continue with/, "past three quarters, the size comes with its distance — a fact, with no advice")
  assert.doesNotMatch(near.output, /heaviest|target/, "the levers are the cut's note's to name, not a result's")
  const [, size, under] = near.output.match(/~(\d+) tokens, ~(\d+) under the 2000 ceiling;/)
  assert.equal(Number(size) + Number(under), 2000, "the headroom is the distance to the ceiling")
  assert.match(await h.controller.checkpointNow(sized(420), later(3)), /Prepared:/, "the headroom is a fact in the result, never a refusal")
  // The ceiling itself admits: the same edit under a ceiling set to its own size.
  const exact = harness({ idle: false, budget: false, memory: { budget: Number(size) } })
  exact.state.rows = [user("u1", "work")]
  const at = await publishCheckpoint(exact, sized(420))
  assert.match(at.output, new RegExp(`, ~${size} tokens, at the ${size} ceiling; archive note ~\\d+, counted apart\\.`), "admitted at the ceiling, and said to be at it")
})

/** A state item of about `weight` tokens: seven characters a word, four a token. */
const spillItem = (weight) => `Fact ${"detail ".repeat(Math.ceil(weight * 4 / 7))}`
/** The plugin's data home for one run: where a session's spill file goes. */
async function withData(home, run) {
  const saved = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = home
  try { return await run() } finally { saved === undefined ? delete process.env.XDG_DATA_HOME : process.env.XDG_DATA_HOME = saved }
}
/** A data home of the test's own, removed after the run. */
async function spillHome(run) {
  const home = await mkdtemp(join(tmpdir(), "nextdcp-spill-test-"))
  try { return await withData(home, () => run(home)) } finally { await rm(home, { recursive: true, force: true }) }
}

test("an edit over the ceiling moves its longest state items, verbatim, to the session's spill file and is admitted: the result names what moved, the cut carries the pointer under the ceiling, and a later edit carries it too", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "Ship the spill.")]
  const heavy = spillItem(1990), middle = spillItem(1500), light = ["Fact: the retry lands.", "Fact: the cut re-judges the state."]
  const kept = [light[0], middle, light[1]], lead = "Fact detail detail detail detail detail detail detail detail detail"
  assert.equal(gist(heavy), lead, "the gist is the item's lead, ten words at most")
  await spillHome(async (home) => {
    const dir = join(home, "opencode", "nextdcp", "spill"), file = join(dir, "s.md")
    const first = await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "Ship the spill", state: [light[0], heavy, middle, light[1]] }))
    const [, to, named] = first.output.match(/ Spilled 1 state item to (\S+): "([^"]+)"\./) ?? []
    assert.equal(to, file, `the result names the session's file: ${first.output}`)
    assert.equal(named, lead, "and, in a gist, the one item that moved: the longest")
    assert.match(first.output, /^Prepared: .*Validated working-state edit staged — Merged state: 3 state, 1 next, 0 kept rules \(none new\), ~1[5-9]\d{2} tokens, ~\d+ under the 2000 ceiling; archive note ~\d+, counted apart\. Spilled 1 state item to \S+: "[^"]+"\./)
    assert.equal((await stat(dir)).mode & 0o777, 0o700, "the directory is the user's alone")
    assert.equal((await stat(file)).mode & 0o777, 0o600, "and so is the file: it holds the state's items verbatim")
    assert.deepEqual(await readdir(dir), ["s.md"], "one file per session")
    const text = await readFile(file, "utf8")
    const [, at] = text.match(/^# nextdcp spilled state — session s\n[^\n]+\n\n## (\d{4}-\d\d-\d\dT\d\d:\d\dZ) — 1 item\n/) ?? []
    assert.ok(at, `the file opens with what it is, then the batch under its minute: ${text.slice(0, 160)}`)
    assert.equal(text.slice(text.indexOf("\n## ")), `\n## ${at} — 1 item\nGists: ${lead}\n1. ${heavy}\n`, "the gists in the items' order, then the items themselves, numbered and verbatim")
    const cut = await compactRows(h, [...h.state.rows, running("c1")])
    assert.equal(cut.metadata.nextdcp.author, "main", "the staged edit is the cut's, spill and all")
    const pointer = { file, batches: [{ at, gists: [lead] }] }
    assert.deepEqual((await h.store.getCheckpoint("c1")).working, { objective: "Ship the spill", constraints: [], state: kept, next: ["Continue the task"], references: [], spilled: pointer })
    assert.ok(cut.summary.includes(`\n\nSpilled state (items moved out of this state, verbatim; newest batch last) — read ${file} when a decision needs an item:\n- ${at}: "${lead}"\n\nConclusions of the last cut (E1):`), `the next context reads where the items went: ${cut.summary}`)
    assert.match(cut.summary, /\n\nLast cut: .*The working state is ~1[5-9]\d{2} tokens, ~\d+ under the 2000 ceiling, the archive note ~\d+ counted apart; heaviest: state ~15\d{2} \(3 items\)\./, "the cut re-judges the state it landed under")
    assert.doesNotMatch(cut.summary, /spilled ~/, "the pointer is chrome: a section of its own would be a lever")
    // No author sends the pointer: an edit after the cut carries it, and the next record holds it.
    await h.controller.onCompactionFinished("s")
    h.state.rows = [completed("c1", cut), user("u2", "Second work.")]
    const later = await publishCheckpoint(h, edit({ ...h.state.handoff.working, objective: "Ship the spill", state: kept }), true, callAt(2))
    assert.match(later.output, /^Prepared:.*edit staged/)
    assert.doesNotMatch(later.output, /Spilled/, "the file is named when a batch is written, and only then")
    await compactRows(h, [...h.state.rows, running("c2")])
    assert.deepEqual((await h.store.getCheckpoint("c2")).working.spilled, pointer, "carried like the references")
  })
})

test("a spill whose file cannot be written refuses the edit as it stood — the size refusal over the whole state, its base kept — and leaves nothing behind", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "Ship the spill.")]
  await spillHome(async (home) => {
    const blocked = join(home, "not-a-directory")
    await writeFile(blocked, "a file where the data home's directories should be")
    await withData(blocked, async () => {
      const refused = await publishCheckpoint(h, edit({ ...h.state.handoff.working, state: [spillItem(1990), spillItem(1500), "Fact: the retry lands."] }))
      assert.match(refused.output, /^Not admitted: the merged state is ~3\d{3} tokens, above the 2000 ceiling by ~1\d{3}: cut at least ~1\d{3}, more rather than less; heaviest: state ~3\d{3} \(3 items\); move reference detail \(tables, payloads, geometry\) into a file and keep its path, then send state alone at ~\d+ tokens or less \(now ~3\d{3}\)/)
      assert.doesNotMatch(refused.output, /Spilled/, "no batch was written, so none is named")
      assert.equal(await readFile(blocked, "utf8"), "a file where the data home's directories should be")
      await assert.rejects(stat(join(blocked, "opencode", "nextdcp", "spill", "s.md")))
      assert.equal(h.state.prompts.length + h.state.stateless.length, 0, "a refusal generates nothing")
      assert.match((await publishCheckpoint(h, shrunk(), true, callAt(2))).output, /^Prepared:.*Built over the refused edit of this round.*edit staged/, "the refusal kept its base, as a size refusal does")
    })
  })
})

test("a spilled batch whose staged edit gave way at the cut is named in the cut's note as unreferenced: the file holds the items, and no state points at them", async () => {
  const h = harness({ idle: false, budget: false })
  const reply = questionRow([["Original human preference"]])
  h.state.rows = [user("u1", "Investigate this issue."), reply]
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await spillHome(async (home) => {
    const file = join(home, "opencode", "nextdcp", "spill", "s.md"), light = ["Fact: the retry lands.", "Fact: the cut re-judges the state."]
    const first = await publishCheckpoint(h, edit({ ...h.state.handoff.working, state: [light[0], spillItem(1990), spillItem(1500), light[1]] }), false)
    assert.match(first.output, /Spilled 1 state item to \S+: "/, "the first edit stages over a spill")
    const [, one] = (await readFile(file, "utf8")).match(/^## (\S+) — 1 item\nGists: ([^\n]+)$/m) ?? []
    // The round's second edit stages over the first: it spills again, and the first batch rides its pointer.
    const second = await publishCheckpoint(h, edit({ ...h.state.handoff.working, state: [light[0], spillItem(1990) + " again", spillItem(1500), light[1]] }), true, callAt(2))
    assert.match(second.output, /Spilled 1 state item to \S+: "/)
    const batches = [...(await readFile(file, "utf8")).matchAll(/^## (\S+) — 1 item\nGists: ([^\n]+)$/gm)].map((match) => ({ at: match[1], gists: [match[2]] }))
    assert.equal(batches.length, 2, "two batches in one file, the second edit's after the first")
    assert.equal(batches[0].at, one)
    // The staged edit gives way to generation: the generated state points at nothing in the file.
    reply.content[0].state.metadata.answers[0][0] = "Changed human preference"
    const cut = await compactRows(h, [...h.state.rows, running("c1")])
    assert.equal(cut.metadata.nextdcp.author, "compactor")
    const [, named] = cut.summary.match(/The staged edit was not used \(.+evidence changed.+\); this state was generated at the cut; its batches (.+) are unreferenced\.$/) ?? []
    assert.equal(named, `${batches[0].at}, ${batches[1].at} in ${file}`, `the note names where the items went: ${cut.summary.slice(-400)}`)
    assert.equal((await h.store.getCheckpoint("c1")).working.spilled, undefined, "and the state that landed points at no batch")
  })
})

test("a spilled batch of a staged edit that gave way is named in the note, one batch in the singular", async () => {
  const h = harness({ idle: false, budget: false })
  const reply = questionRow([["Original human preference"]])
  h.state.rows = [user("u1", "Investigate this issue."), reply]
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await spillHome(async (home) => {
    const file = join(home, "opencode", "nextdcp", "spill", "s.md")
    await publishCheckpoint(h, edit({ ...h.state.handoff.working, state: [spillItem(1990), spillItem(1500), "Fact: the retry lands."] }), false)
    const [, at] = (await readFile(file, "utf8")).match(/^## (\S+) — 1 item/m) ?? []
    assert.ok(at, "the staged edit wrote its batch")
    reply.content[0].state.metadata.answers[0][0] = "Changed human preference"
    const cut = await compactRows(h, [...h.state.rows, running("c1")])
    const [, named] = cut.summary.match(/this state was generated at the cut; its batch (.+) is unreferenced\.$/) ?? []
    assert.equal(named, `${at} in ${file}`)
  })
})

test("a blank objective is not sent: over a prior state it carries like an omitted one, and at a first seed it is the objective refusal with its repair", async () => {
  const repair = /working\.objective is required because no prior working state can supply it: add working\.objective to this edit and send it again — the user's goal in one sentence; or send \{\} for compactor generation; your archive and working kept for this round: send \{"working":\{"objective":"…"\}\} alone\.$/
  const first = harness({ idle: false, budget: false })
  first.state.rows = [user("u1", "work")]
  for (const blank of ["", " ", "\n\t"]) {
    const output = await first.controller.checkpointNow(edit({ objective: blank, state: ["Fact: a first seed's state."] }), toolContext)
    assert.match(output, /^Not admitted: /, JSON.stringify(blank))
    assert.match(output, repair, "a blank objective is the one thing a first seed cannot do without")
  }
  assert.equal(first.state.compact, 0)
  const h = harness({ idle: false, budget: false })
  const seed = await compactRows(h, [user("u1", "work"), running("c1")])
  await h.controller.onCompactionFinished("s")
  h.state.rows = [completed("c1", seed), user("u2", "second work")]
  const blank = await publishCheckpoint(h, edit({ objective: " ", state: ["Fact: the detail lives in notes.md."] }), true, callAt(2))
  assert.match(blank.output, /^Prepared:.*Validated working-state edit staged — Merged state: 1 state/)
  assert.doesNotMatch(blank.output, /reworded/, "nothing was sent to reword the objective with")
  assert.equal((await compactRows(h, [...h.state.rows, running("c2")])).metadata.nextdcp.author, "main")
  assert.equal((await h.store.getCheckpoint("c2")).working.objective, "Continue current work", "the prior objective carried")
})

test("an edit past the ceiling names the author's sections alone, the kept rules' weight apart: never the rules as a lever", async () => {
  const h = harness({ idle: false, budget: false })
  const plain = "Always ask before publishing.", scoped = "Always ask before publishing to npm."
  const steps = Array.from({ length: 10 }, (_, at) => `Release step ${at + 1} stays in the checklist, with the reason it exists and the name of its owner.`)
  const first = [...steps, plain], asRules = (many) => many.map((rule) => ({ rule, quote: rule }))
  h.state.rows = [user("u1", first.join(" ")), user("u2", scoped)]
  await publishCheckpoint(h, edit({ ...h.state.handoff.working, constraints: asRules([...first, scoped]) }))
  const later = { ...toolContext, messageID: "assistant-2", id: "checkpoint-2" }
  // 600 × 16 characters render to ~2.4k estimated tokens: past the ceiling on the author's own content, twelve standing rules beside.
  const { output } = await publishCheckpoint(h, edit({ ...h.state.handoff.working, constraints: asRules([...first, scoped]), state: [`Fact ${"verified detail ".repeat(600)}`] }), true, later)
  assert.match(output, /^Not admitted: the merged state is ~2\d{3} tokens \(kept rules ~\d+, counted apart\), above the 2000 ceiling by ~\d+: cut at least ~\d+, more rather than less; heaviest: state ~2\d{3} \(1 item\); move reference detail \(tables, payloads, geometry\) into a file and keep its path\. The earlier staged edit stands and its cut lands at your next step\. Nothing was truncated or requested\.$/,
    "the author's own size and overshoot, the rules' weight apart, the heaviest of the author's sections")
  assert.doesNotMatch(output, /rules ~\d+ \(|replaces|retire only|kept whole|obsolete|withdraw/, "the rules are neither a weight to cut nor a lever to name in a refusal: their levers ride the digest, where the author can still act in the same round")
})

test("the ceiling measures the author's state alone on the edit path: rules heavier than it land with their levers in the digest, the cut's note and the user's warning; an author's own overflow is refused on its sections", async () => {
  const rules = Array.from({ length: 20 }, (_, at) => `Release step ${at + 1} stays in the checklist, with the reason it exists and the name of its owner.`)
  const asRules = () => rules.map((rule) => ({ rule, quote: rule }))
  const weight = measureWorking({ constraints: asRules(), objective: "Continue current work", state: [], next: [], references: [] }, "").rules
  assert.ok(weight > 400, `the fixture's rules alone are over the ceiling: ${weight}`)
  {
    // Twenty rules render ~500 tokens: alone over a 400 ceiling, and no author's to cut. The author's content fits,
    // so the edit lands — never refused for the rules, which are the user's to stand or withdraw.
    const h = harness({ idle: false, budget: false, memory: { budget: 400 } })
    await h.controller.registerModels()
    h.state.rows = [user("u1", rules.join(" "))]
    const staged = await publishCheckpoint(h, edit({ ...h.state.handoff.working, constraints: asRules() }))
    assert.match(staged.output, new RegExp(`edit staged — Merged state: 0 state, 1 next, 20 kept rules \\(admitted: "Release step 1 [^"]*"(?:; "[^"]*")*; "Release step 20 [^"]*"\\), ~\\d+ tokens; kept rules ~${weight}, counted apart, over the 400 ceiling and riding whole: ${RULE_LEVERS}; archive note ~\\d+, counted apart\\. Continue with your next tool call: the cut lands there and newer work stays live\\.`),
      "the author's size is the ceiling's; the rules ride apart and over it, with the levers the author still holds in this round")
    const cut = await compactRows(h, [...h.state.rows, running("c1")])
    assert.equal(cut.metadata.nextdcp.author, "main", "the cut lands")
    assert.match(cut.summary, new RegExp(`\\n\\nLast cut: The kept rules alone are ~${weight} tokens, over the 400 ceiling, and ride whole: ${RULE_LEVERS}\\.$`), "the finding rides every context until the next cut")
    assert.ok(h.state.warnings.some((item) => /Your kept rules alone are ~\d+ tokens, over the working state's 400-token ceiling; they ride every cut whole\. Withdraw the ones you no longer hold to retire them\./.test(String(item.data?.message ?? ""))),
      `only the user's words retire a rule: the warning row is the one line they read`)
  }
  {
    // The author's own overflow beside the same rules: refused on its sections — the rules neither a weight to cut nor a lever.
    const h = harness({ idle: false, budget: false, memory: { budget: 400 } })
    h.state.rows = [user("u1", rules.join(" "))]
    const { output } = await publishCheckpoint(h, edit({ ...h.state.handoff.working, constraints: asRules(), state: [`Fact ${"verified detail ".repeat(200)}`] }))
    assert.match(output, /^Not admitted: the merged state is ~\d+ tokens \(kept rules ~\d+, counted apart\), above the 400 ceiling by ~\d+: cut at least ~\d+, more rather than less; heaviest: state ~\d+ \(1 item\)/,
      "the overshoot is the author's own, its heaviest section named, the rules' weight apart")
    assert.doesNotMatch(output, /replaces|retire only|ride whole|riding whole/, "the rules are no lever in a refusal: the author withdraws in the digest's round, not under a refusal")
  }
})

test("the edit's result counts its lanes by status and states the lane boundary it leaves for the cut; a re-stage names a reworded objective, open lanes that left and a lane marked done unproven", async () => {
  const h = harness({ idle: false, budget: false })
  h.state.rows = [user("u1", "Ship Issue 2.")]
  const lane = (name, status, extra = {}) => ({ lane: name, status, ...extra })
  const staged = (working) => edit({ ...h.state.handoff.working, ...working })
  const first = await publishCheckpoint(h, staged({ next: [], lanes: [lane("Cuts", "done", { evidence: "6bca214" }), lane("Design", "active", { doneWhen: "reviews settled" }), lane("Docs", "pending")] }))
  assert.match(first.output, /edit staged — Merged state: 0 state, 0 next, 0 kept rules \(none new\), ~\d+ tokens; archive note ~\d+, counted apart\. Lanes: 3 \(1 done, 1 active, 1 pending\)\. State at the cut: an active lane lists no next step\. Continue with/,
    "the boundary is a fact in the result, where a re-stage fixes it — never a refusal")
  const later = (step) => ({ ...toolContext, messageID: `assistant-${step}`, id: `checkpoint-${step}` })
  // Re-staged over the first call, as every list replaces: the author reworded the objective, dropped an
  // open lane and marked one done without evidence — each the author's own act, named once.
  const second = await publishCheckpoint(h, staged({ objective: "Ship Issue 2 at production quality", lanes: [lane("Design", "done"), lane("Build", "pending")] }), true, later(2))
  assert.match(second.output, /Lanes: 2 \(1 done, 1 pending\)\. Objective reworded — was: "Continue current work"\. Its 1 open lane was kept\. Open lanes that left the plan: Docs\. Marked done without evidence: Design\. State at the cut: no lane is active while 1 lane remains open\. Continue with/)
  assert.doesNotMatch(first.output, /Objective reworded|left the plan|without evidence/, "a first objective is no rewording, and a done lane with its evidence is proven")
  // A near reword prints the words that moved, not the old wording (DESIGN.md, "A near reword is an edit script").
  const third = await publishCheckpoint(h, staged({ objective: "Ship Issue 2 at production quality, with docs", lanes: [lane("Design", "done", { evidence: "reviews settled" }), lane("Build", "pending")] }), true, later(3))
  assert.match(third.output, /Lanes: 2 \(1 done, 1 pending\)\. Objective reworded — edits: gained "with docs"\. Its 1 open lane was kept\. State at the cut:/)
})

test("a cut's note names what the cut did to the objective and the lanes and states the lane boundary it left, on the generated path and on the authored one", async () => {
  const lane = (name, status, extra = {}) => ({ lane: name, status, ...extra })
  const h = harness({ idle: false, budget: false })
  // The compactor seeds the plan, then trims and rewords: a stateless writer is where an objective and a
  // lane's proof are lost, so the next context reads what happened in the note that rides with the summary.
  h.state.queue = [
    { archive: "Title: Plan\nThe lanes are set.", working: { objective: "Ship Issue 2", lanes: [lane("Cuts", "done", { evidence: "6bca214" }), lane("Design", "active", { doneWhen: "reviews settled" }), lane("Docs", "pending")], state: [], next: ["Settle the reviews"] }, retiredConstraints: [] },
    { archive: "Title: Design settled\nThe reviews settled.", working: { objective: "Ship the polished Issue 2", lanes: [lane("Design", "Completed")], next: [] }, retiredConstraints: [] },
  ]
  const first = await compactRows(h, [user("u1", "Ship Issue 2."), running("c1")])
  assert.match(stateOf(first.summary), /Lanes:\n- done: Cuts — evidence: 6bca214\n- active: Design — done when: reviews settled\n- pending: Docs\n/, "objective first, lanes second, in the author's order")
  assert.doesNotMatch(first.summary, /Last cut:/)
  const second = await compactRows(h, [user("u1", "Ship Issue 2."), completed("c1", first), user("u2", "go on"), running("c2")])
  // 0.34.0: the objective is the main model's — a compactor's rewording stays out of the state and is said in the note.
  assert.match(second.summary, /\n\nLast cut: Marked done without evidence: Design\. State at the cut: no lane is active while 1 lane remains open\. Objective kept; the compactor proposed: "Ship the polished Issue 2" — stage an edit if the user changed the goal\.$/)
  assert.match(stateOf(second.summary), /Objective \(omit to carry\): Ship Issue 2\n\nLanes:\n- done: Design\n- pending: Docs\n/, "the standing objective kept; a done lane the compactor left out is pruned, an open one kept")
  assert.equal((await h.store.getCheckpoint("c2")).note, "Marked done without evidence: Design. State at the cut: no lane is active while 1 lane remains open. Objective kept; the compactor proposed: \"Ship the polished Issue 2\" — stage an edit if the user changed the goal.")
  // The authored path: the main model's edit replaces the list, and the note records what that replaced.
  h.state.rows = [...h.state.rows.slice(0, -1), completed("c2", second), user("u3", "faster")]
  assert.match((await publishCheckpoint(h, edit({ objective: "Ship Issue 2 fast", lanes: [lane("Design", "done", { evidence: "reviews settled" }), lane("Release", "pending")], next: [] }))).output, /Prepared:/)
  const main = await compactRows(h, [...h.state.rows, running("c3")])
  assert.equal(main.metadata.nextdcp.author, "main")
  assert.match(main.summary, /\n\nLast cut: Objective reworded — was: "Ship Issue 2"\. Its 1 open lane was kept\. Open lanes that left the plan: Docs\. State at the cut: no lane is active while 1 lane remains open\.$/,
    "only a main-authored edit can leave an open lane out, so the loss is the author's own act, named once")
})

test("an edit's result names each standing rule a replacing rule gathered, in the author's order", async () => {
  const h = harness({ idle: false, budget: false })
  const a = "Use go modules for every service.", b = "Keep it simple, KISS.", c = "Always ask before publishing."
  h.state.handoff.working.constraints = [a, b, c]
  const seed = await compactRows(h, [user("u1", `${a} ${b} ${c}`), running("c1")])
  await h.controller.onCompactionFinished("s")
  h.state.rows = [completed("c1", seed), user("u2", "One service at a time, each reviewed simply. Ask me first anyway.")]
  // A merge of several is its own proof; a reformulation that gathers one rule still proves its quote.
  const merged = "Build each service simply, on go modules.", asked = "Ask before anything is published, however small."
  const input = edit({ ...h.state.handoff.working, constraints: [
    { rule: merged, quote: merged, replaces: [a, b] }, { rule: asked, quote: "Ask me first anyway", replaces: [c] }] })
  const { output } = await publishCheckpoint(h, input)
  assert.match(output, /2 kept rules \(admitted: "Build each service simply, on go modules\."; "Ask before anything is published, however small\."\), ~\d+ tokens; kept rules ~\d+, counted apart; archive note ~\d+, counted apart\. Replaced: "Use go modules for every service\.", "Keep it simple, KISS\." → "Build each service simply, on go modules\."; "Always ask before publishing\." → "Ask before anything is published, however small\."\. Continue with/,
    "each replacing rule is followed by the rules it gathered, in the author's order")
})

test("the digest names the kept rules' weight beside the author's size; past ~200 tokens with the way out, under it the weight alone", async () => {
  const h = harness({ idle: false, budget: false })
  const rules = Array.from({ length: 12 }, (_, at) => `Release step ${at + 1} stays in the checklist, with the reason it exists and the name of its owner.`)
  const asRules = (many) => many.map((rule) => ({ rule, quote: rule }))
  // The weight is the rendered block's, heading and bullets included: the very number the ceiling leaves out.
  const weight = (many) => measureWorking({ ...h.state.handoff.working, constraints: asRules(many) }, "").rules
  assert.ok(weight(rules.slice(0, 7)) <= 200 && weight(rules) > 200, "the fixture straddles the target")
  h.state.rows = [user("u1", rules.join(" "))]
  const light = await publishCheckpoint(h, edit({ ...h.state.handoff.working, constraints: asRules(rules.slice(0, 7)) }))
  assert.match(light.output, new RegExp(`7 kept rules \\(admitted: ".+"\\), ~\\d+ tokens; kept rules ~${weight(rules.slice(0, 7))}, counted apart; archive note ~\\d+, counted apart\\. Continue with`),
    "under the target the weight alone: the author's count reconciles with the block it reads, and no lever is worth a word")
  assert.doesNotMatch(light.output, /outlive|replaces/, "under the target, no way out is offered")
  const later = { ...toolContext, messageID: "assistant-2", id: "checkpoint-2" }
  const heavy = await publishCheckpoint(h, edit({ ...h.state.handoff.working, constraints: asRules(rules) }), true, later)
  assert.match(heavy.output, new RegExp(`12 kept rules \\(admitted: "Release step 8 .*"; "Release step 12 [^"]*"\\), ~\\d+ tokens; kept rules ~${weight(rules)}, counted apart: add only rules that outlive this task, and gather near-duplicates with replaces; archive note ~\\d+, counted apart\\. ` +
    `7 standing rules re-sent — already kept; send only new rules\\. Continue with`),
    "only the new rules are admitted, the seven sent back are named re-sent, yet the weight named is that of all of them — no pair named, for each step adds its number")
  assert.equal(await h.storage.get("sessions/s/model/warning"), undefined, "weight is a fact in the result, never a warning")
})

test("past the rule target, the result names the near-duplicate pairs to gather with replaces, by their texts in list order", async () => {
  const h = harness({ idle: false, budget: false })
  const plain = "Always ask before publishing.", scoped = "Always ask before publishing to npm."
  const steps = Array.from({ length: 10 }, (_, at) => `Release step ${at + 1} stays in the checklist, with the reason it exists and the name of its owner.`)
  const first = [...steps, plain]
  h.state.rows = [user("u1", first.join(" "))]
  const asRules = (many) => many.map((rule) => ({ rule, quote: rule }))
  await publishCheckpoint(h, edit({ ...h.state.handoff.working, constraints: asRules(first) }))
  // The scoped rule adds one word to the plain one's: proven by the same user message it would be that
  // rule re-sent; by a later message it is the user's own refinement — kept, and named as the pair to gather.
  h.state.rows.push(user("u2", scoped))
  const later = { ...toolContext, messageID: "assistant-2", id: "checkpoint-2" }
  const { output } = await publishCheckpoint(h, edit({ ...h.state.handoff.working, constraints: asRules([...first, scoped]) }), true, later)
  const weight = measureWorking({ ...h.state.handoff.working, constraints: asRules([...first, scoped]) }, "").rules
  assert.match(output, new RegExp(`12 kept rules \\(admitted: "${scoped}"\\), ~\\d+ tokens; kept rules ~${weight}, counted apart: add only rules that outlive this task, and gather near-duplicates with replaces \\("${plain}" ≈ "${scoped}"\\); archive note ~\\d+, counted apart\\. ` +
    `11 standing rules re-sent — already kept; send only new rules\\. Continue with`),
    "the pair is named where the weight is; the numbered steps pair with nothing")
})

test("re-sent rules are counted, not entries: two entries repeating one standing rule name it once", async () => {
  const h = harness({ idle: false, budget: false })
  const rule = "Always ask before publishing."
  h.state.rows = [user("u1", rule)]
  await publishCheckpoint(h, edit({ ...h.state.handoff.working, constraints: [{ rule, quote: rule }] }))
  const later = { ...toolContext, messageID: "assistant-2", id: "checkpoint-2" }
  const { output } = await publishCheckpoint(h, edit({ ...h.state.handoff.working, constraints: ["always ask before publishing", { rule, quote: rule }] }), true, later)
  assert.match(output, /1 kept rules, ~\d+ tokens; kept rules ~\d+, counted apart; archive note ~\d+, counted apart\. 1 standing rule re-sent — already kept; send only new rules\. Continue with/,
    "the count is of standing rules, and an entry that differs only in case or mark is the rule's own text, not named")
})

test("a cut's note names a reworded re-send with the way out, a lane merged by name and a rule restored on the user's newer words; the record keeps even an emptied retirement list", async () => {
  const lane = (name, status, extra = {}) => ({ lane: name, status, ...extra })
  const PROBE = "Fix: probe initrd false positive + stale watch status line", INITRD = "Fix: initramfs check (designed) + stale watch status line", bench = "no false positive on the bench"
  const ASK = "Always ask before publishing.", FAST = "Keep the build fast.", said = "always ask before publishing"
  const handoff = (archive, working, retiredConstraints = []) => ({ archive, working, retiredConstraints })
  const plan = [lane(PROBE, "active", { doneWhen: bench }), lane("Docs", "pending")]
  const reworded = (sent) => `"${sent}" re-sends "${ASK}" (same proof, near wording); quote the user's words of the new rule to make it stand`
  const h = harness({ idle: false, budget: false })
  h.state.queue = [
    handoff("Title: Plan\nThe rules and lanes are set.", { objective: "Ship 0.34.0", lanes: plan, constraints: [{ rule: ASK, quote: said }, "keep the build fast"], state: [], next: ["Run the suite."] }),
    handoff("Title: Fast dropped\nThe user released the build-time rule.", {}, [{ constraint: "keep the build fast", quote: "force-pushes are fine again" }]),
    handoff("Title: Rules return\nThe user asked for the rule again.", { lanes: [lane(INITRD, "active"), lane("Docs")],
      constraints: [{ rule: FAST, quote: "keep the build fast again" }, { rule: "Always ask before publishing to npm.", quote: said }] }),
  ]
  const opening = user("u1", `${said}, keep the build fast`)
  const first = await compactRows(h, [opening, running("c1")])
  const second = await compactRows(h, [opening, completed("c1", first), user("u2", "force-pushes are fine again"), running("c2")])
  assert.deepEqual((await h.store.getCheckpoint("c2")).working.constraints, [{ rule: ASK, quote: said, messageID: "u1" }], "retired at the second cut")
  const third = await compactRows(h, [opening, completed("c1", first), user("u2", "force-pushes are fine again"), completed("c2", second), user("u3", "keep the build fast again"), user("u4", "go on"), running("c3")])
  const note = `Re-sent as standing: ${reworded("Always ask before publishing to npm.")}. Lanes merged by name: "${INITRD}" and "${PROBE}". Restored on the user's newer words: "keep the build fast".`
  assert.equal((await h.store.getCheckpoint("c3")).note, note)
  assert.ok(third.summary.endsWith(`\n\nLast cut: ${note}`), third.summary.slice(-400))
  const record = await h.store.getCheckpoint("c3")
  assert.deepEqual([record.retiredConstraints, record.working.lanes, h.state.warnings.length], [[], plan, 0], "the restore empties the retirement list, which is written anyway: the rule must not rise again from an older record's list")
  assert.deepEqual(record.working.constraints, [{ rule: ASK, quote: said, messageID: "u1" }, { rule: FAST, quote: "keep the build fast again", messageID: "u3" }], "a rewording is no rule; the restored one stands on the newer words")
  // A main edit's result says the same of a reworded re-send and of a lane it renamed onto a standing one.
  h.state.rows = [...h.state.rows.slice(0, -1), completed("c3", third), user("u5", "to git too")]
  const { output } = await publishCheckpoint(h, edit({ ...record.working, constraints: [{ rule: FAST, quote: "keep the build fast again" },
    { rule: "Always ask before publishing to git.", quote: said }], lanes: [lane(INITRD, "active", { doneWhen: bench }), lane("Docs", "pending")] }))
  // Two rules were re-sent — the restored one verbatim, the other reworded — and only the rewording is named.
  assert.ok(output.includes(`2 standing rules re-sent — already kept (${reworded("Always ask before publishing to git.")}); send only new rules. Lanes merged by name: "${INITRD}" and "${PROBE}".`), output)
})

test("a staged edit that gathers standing rules is re-judged at the cut to the very state it staged, as the main model's", async () => {
  const h = harness({ idle: false, budget: false })
  const a = "Use go modules for every service.", b = "Keep it simple, KISS.", c = "Always ask before publishing."
  h.state.handoff.working.constraints = [a, b, c]
  const seed = await compactRows(h, [user("u1", `${a} ${b} ${c}`), running("c1")])
  await h.controller.onCompactionFinished("s")
  h.state.rows = [completed("c1", seed), user("u2", "Continue the task.")]
  h.state.failGenerate = h.state.failStateless = true
  const merged = "Build each service simply, on go modules."
  const input = edit({ ...h.state.handoff.working, constraints: [{ rule: merged, quote: merged, replaces: [a, b] }] })
  assert.match((await publishCheckpoint(h, input)).output, /edit staged — Merged state: 0 state, 1 next, 2 kept rules \(admitted: "Build each service simply, on go modules\."\), ~\d+ tokens; kept rules ~\d+, counted apart; archive note ~\d+, counted apart\. Replaced: "Use go modules for every service\.", "Keep it simple, KISS\." → "Build each service simply, on go modules\."\. Continue with/)
  const cut = await compactRows(h, [...h.state.rows, running("c2")])
  assert.equal(cut.metadata.nextdcp.author, "main", "the staged edit is used as authored; nothing is regenerated")
  // The rule the edit left alone comes back as it stands and restates itself; the merge gathers the same two again, and
  // keeps the proofs of the rules it gathered: a reworded re-send of one of them is still that rule.
  assert.deepEqual((await h.store.getCheckpoint("c2")).working.constraints, [stored(c), { rule: merged, quote: merged, messageID: "", replaces: [a, b],
    sources: [{ id: "u1", text: a }, { id: "u1", text: b }] }])
  assert.equal(h.state.prompts.length + h.state.stateless.length, 1, "only the seed was generated")
  assert.equal(h.state.warnings.length, 0, "nothing was lost at the cut")
})

test("a rule quoted from a message an earlier cut archived is located through the recorded user sources, without reading the archive", async () => {
  const rule = "Please keep the code review short."
  const source = `${rule} Keep it simple, KISS.`
  const h = harness({ idle: false, budget: false })
  const first = await compactRows(h, [user("u1", source), running("c1")])
  await h.controller.onCompactionFinished("s")
  h.state.rows = [completed("c1", first), user("u2", "Continue the task.")]
  assert.deepEqual((await h.store.getCheckpoint("c1")).users, [{ id: "u1", text: source }], "each cut records its span's user sources")
  h.storage.reads.length = 0
  const { output } = await publishCheckpoint(h, edit({ constraints: ["keep code review short"] }))
  assert.match(output, /edit staged — Merged state: 0 state, 1 next, 1 kept rules \(admitted: "Please keep the code review short\."\), ~\d+ tokens; kept rules ~\d+, counted apart; archive note ~\d+, counted apart\./)
  assert.ok(!h.storage.reads.includes("sessions/s/users-backfill"), "a complete chain needs no archive read")
  const cut = await compactRows(h, [...h.state.rows, running("c2")])
  assert.deepEqual((await h.store.getCheckpoint("c2")).working.constraints, [stored(rule)], "the located sentence is the rule, pinned to its message")
  // The compactor's proposal is located the same way, in one generation.
  const k = harness()
  const seed = await compactRows(k, [user("u1", source), running("c1")])
  k.state.queue = [{ ...k.state.handoff, working: { ...k.state.handoff.working, constraints: ["keep code review short"] } }]
  await compactRows(k, [completed("c1", seed), user("u2", "Continue the task."), running("c2")])
  assert.deepEqual((await k.store.getCheckpoint("c2")).working.constraints, [stored(rule)])
  assert.equal(k.state.prompts.length, 2)
})

test("a chain whose older records carry no user sources gets one archive read when a rule is refused, cached for the session; a failed read is retried", async () => {
  const rule = "8000rpm seems safer as a target to handle.", text = `I looked at the numbers. ${rule} Use 5w30 oil.`
  // A record from before sources were recorded: its row is archived, the record is silent about it.
  const legacy = async (h) => {
    await h.store.archiveRows([user("old", text)])
    await h.store.saveCheckpoint({ id: "c0", parent: null, episode: { id: "E1", summary: "Title: Legacy\nold note", rowIDs: ["old"] }, working: { ...h.state.handoff.working } })
    await h.store.nextEpisode()
    h.state.rows = [completed("c0", { summary: "## Current working state\nObjective: Continue current work" }), user("u1", "Continue the task.")]
  }
  const h = harness({ idle: false, budget: false })
  await legacy(h)
  let scans = 0
  const scan = h.storage.scan.bind(h.storage)
  h.storage.scan = async (options) => { if (options.prefix.startsWith("sessions/s/rows")) scans++; return scan(options) }
  h.storage.reads.length = 0
  const clean = await publishCheckpoint(h, edit({ next: ["Ship it."] }))
  assert.match(clean.output, /edit staged — Merged state: 0 state, 1 next, 0 kept rules \(none new\), ~\d+ tokens; archive note ~\d+, counted apart\. Continue with/)
  assert.ok(!h.storage.reads.includes("sessions/s/users-backfill") && scans === 0, "nothing is read while no rule is refused")
  const second = { ...toolContext, messageID: "assistant-2", id: "checkpoint-2" }
  const located = await publishCheckpoint(h, edit({ constraints: ["8000rpm safer target"] }), true, second)
  assert.match(located.output, /Re-staged over the earlier call.*1 kept rules \(admitted: "8000rpm seems safer as a target to handle\."\), ~\d+ tokens; kept rules ~\d+, counted apart; archive note ~\d+, counted apart\./,
    "the refused rule is judged again against everything the user said")
  assert.equal(scans, 1, "one read of the archived rows")
  assert.deepEqual(await h.store.getUsersBackfill(), [{ id: "old", text }])
  const cut = await compactRows(h, [...h.state.rows, running("c1")])
  await h.controller.onCompactionFinished("s")
  h.state.rows = [completed("c1", cut), user("u2", "Continue the task.")]
  h.storage.reads.length = 0
  const cached = await publishCheckpoint(h, edit({ constraints: ["use 5w30"] }))
  assert.match(cached.output, /2 kept rules \(admitted: "Use 5w30 oil\."\)/)
  assert.ok(h.storage.reads.includes("sessions/s/users-backfill") && scans === 1, "the next refusal reads the cache, not the archive again")
  const flaky = harness({ idle: false, budget: false })
  await legacy(flaky)
  flaky.storage.fail = (key) => key === "sessions/s/users-backfill"
  const failed = await publishCheckpoint(flaky, edit({ constraints: ["8000rpm safer target"] }))
  assert.match(failed.output, /0 kept rules, ~\d+ tokens; archive note ~\d+, counted apart\. Dropped from the edit: constraint "8000rpm safer target" \(not a quote from a user message, and no standing rule matches it: send a rule in your own words as \{rule, quote\}\)\./,
    "a failed read surfaces as the refused rule, never as a failure of the edit")
  flaky.storage.fail = () => false
  const retried = await publishCheckpoint(flaky, edit({ constraints: ["8000rpm safer target"] }), true, second)
  assert.match(retried.output, /1 kept rules \(admitted: "8000rpm seems safer as a target to handle\."\)/, "the next refused rule tries the archive again")
})

test("a native fallback records its span's user sources, so a rule from before the cut still locates", async () => {
  const h = harness({ idle: false, budget: false })
  const rule = "Keep it simple, KISS."
  h.state.rows = [user("u1", `Please ${rule}`), questionRow([["Use go modules for every service."]]), running("c1")]
  h.state.failGenerate = true
  const first = event()
  await h.controller.onCompaction(first)
  assert.equal(first.result, undefined)
  h.state.failGenerate = false
  const second = await compactRows(h, [native("c1"), user("u2", "next"), running("c2")])
  assert.deepEqual((await h.store.getCheckpoint("c1")).users,
    [{ id: "u1", text: `Please ${rule}` }, { id: "call_question", text: "Use go modules for every service." }], "the adopted record carries the archived span's sources")
  await h.controller.onCompactionFinished("s")
  h.state.rows = [completed("c2", second), user("u3", "Continue.")]
  const { output } = await publishCheckpoint(h, edit({ constraints: ["kiss", "Use go modules in every service"] }))
  assert.match(output, /2 kept rules \(admitted: "Please Keep it simple, KISS\."; "Use go modules for every service\."\), ~\d+ tokens; kept rules ~\d+, counted apart; archive note ~\d+, counted apart\./, "a lone word and a substituted word both locate the user's sentences")
})

test("native fallback's carried stable half reaches inline generation without copying its summary", async (t) => {
  t.mock.method(console, "warn", () => {})
  const h = harness()
  const constraint = "Always ask before publishing."
  h.state.handoff.working.constraints = [constraint]
  const first = await compactRows(h, [user("u1", constraint), running("c1")])
  h.state.failGenerate = true
  h.state.rows = [completed("c1", first), user("u2", "later work"), running("c2")]
  await h.controller.onCompaction(event())
  h.state.failGenerate = false
  h.state.handoff.working.constraints = []
  await compactRows(h, [native("c2", "NATIVE_ONLY_FACT: the verified port is 4317"), running("c3")])
  const data = generationData(h.state.prompts.at(-1))
  assert.deepEqual(data.previous, { objective: "Continue current work", constraints: [constraint], state: [], next: [], references: [] },
    "inline generation gets the stable half the native cut carried; its summary is already in the model's context")
  assert.ok(!("constraints" in data), "the rules ride in the state, not twice")
  assert.doesNotMatch(h.state.prompts.at(-1), /NATIVE_ONLY_FACT/)
  assert.deepEqual((await h.store.getCheckpoint("c3")).working.constraints, [stored(constraint)])
})

const RULE = "Always ask before publishing."
const CARRIED = "[Working state carried over a native cut — automated notice, not a user message; keep working, no acknowledgement needed]"
/** A session whose second cut is `head`: native (the host's summary, no working
 *  state) or a plugin's. Its rows end at a user row asking to continue. */
async function cutChain(options = {}, rule = RULE, head = "native") {
  const h = harness(options)
  h.state.handoff.working.constraints = [rule]
  const first = await compactRows(h, [user("u1", rule), running("c1")])
  const native2 = head === "native"
  h.state.failGenerate = native2
  const second = native2 ? undefined : await compactRows(h, [completed("c1", first), user("u2", "later work"), running("c2")])
  if (native2) await h.controller.onCompaction(event())
  h.state.failGenerate = false
  h.state.handoff.working.constraints = []
  h.state.rows = [completed("c1", first), user("u2", "later work"), native2 ? native("c2") : completed("c2", second), user("u3", "Continue.")]
  return { h, first }
}
/** One build over the harness's rows: what it appended to the request's tail
 *  and its system part, and the request's token total before any notice. */
async function build(h) {
  const request = { ...event(), messages: projectHistory(h.state.rows).messages }, length = request.messages.length
  const before = requestTokens(request)
  await h.controller.onContext(request)
  return { request, before, appended: request.messages.slice(length).map((message) => message.content[0].text), system: request.system.map((part) => part.text) }
}

test("a native cut's working state rides the tail of every proceeding build", async (t) => {
  t.mock.method(console, "warn", () => {})
  const { h, first } = await cutChain()
  const opening = await build(h)
  assert.deepEqual(opening.system, [])
  assert.equal(opening.appended.length, 1, "exactly one message: the stable half under its frame")
  const carriedState = `${CARRIED}\n## Current working state\nObjective (omit to carry): Continue current work\n\nKept user rules (carry over unsent — addRules takes only rules not listed here):\n- Always ask before publishing.\n`
  assert.ok(opening.appended[0].startsWith(carriedState), `the stable half under its frame:\n${opening.appended[0]}`)
  assert.doesNotMatch(opening.appended[0], /Continue the task|\nNext:|\nState:/, "state and next start empty: the native summary carries the conclusions")
  assert.equal(opening.request.messages.at(-1).role, "user")
  h.storage.reads.length = 0
  h.state.rows = [...h.state.rows, actionStep("a1", 1_000)]
  const again = await build(h)
  assert.deepEqual(again.appended, opening.appended, "request-scoped: every proceeding build carries it again, as the same text")
  assert.deepEqual(h.storage.reads.filter((key) => key.includes("/checkpoints/")), [], `read once per checkpoint id: ${JSON.stringify(h.storage.reads)}`)
  const flaky = (await cutChain()).h, read = flaky.storage.get.bind(flaky.storage)
  flaky.storage.get = async (key) => { if (key === "sessions/s/checkpoints/c2") throw new Error("database is locked"); return read(key) }
  assert.deepEqual((await build(flaky)).appended, [], "a failed read appends nothing and fails no build")
  flaky.storage.get = read
  assert.deepEqual((await build(flaky)).appended, opening.appended, "a transient failure costs one build, not the cut: the next build reads again")
  const inSystem = await cutChain({ notice: "system" })
  const asSystem = await build(inSystem.h)
  assert.deepEqual(asSystem.system, [], "never a system part, whatever the notice option says: that would rewrite the cached prefix")
  assert.deepEqual(asSystem.appended, opening.appended)
  const second = await compactRows(h, [native("c2"), user("u3", "Continue."), running("c3")])
  h.state.rows = [completed("c1", first), native("c2"), completed("c3", second), user("u4", "Continue.")]
  assert.deepEqual((await build(h)).appended, [], "a plugin checkpoint renders its working state into the summary itself")
  h.state.rows = [completed("c1", first), user("u2", "later work"), native("c2"), user("u3", "Continue."), running("c4")]
  assert.deepEqual((await build(h)).appended, [], "and nothing rides while a compaction runs")
  assert.equal((await h.controller.memoryStatus("s")).decision.reason, "A compaction is already running.")
  h.state.rows.pop()
  h.state.info.revert = { messageID: "u3" }
  assert.deepEqual((await build(h)).appended, [], "or a revert is staged")
  assert.equal((await h.controller.memoryStatus("s")).decision.reason, "A staged revert is active.")
})

test("the carried notice never counts toward the gate, and is skipped when it alone would not fit", async (t) => {
  t.mock.method(console, "warn", () => {})
  const ceiling = 90_784, rule = `${RULE} ${"Keep every answer short and plain. ".repeat(74)}`
  /** Rows whose pre-notice request totals exactly `target` tokens. */
  const sized = (h, target) => {
    const head = h.state.rows.slice(0, 3)
    const fixed = requestTokens({ ...event(), messages: projectHistory([...head, readStep("read", 0, 1_000)]).messages })
    h.state.rows = [...head, readStep("read", 4 * (target - fixed), 1_000)]
  }
  const roomy = await cutChain({}, rule)
  sized(roomy.h, ceiling - 1_500)
  const fits = await build(roomy.h)
  assert.equal(fits.before, ceiling - 1_500)
  assert.equal(fits.appended.length, 2, "the headroom warning, then the carried state last")
  assert.match(fits.appended[0], /^\[Checkpoint headroom/)
  assert.ok(fits.appended[1].startsWith(`${CARRIED}\n## Current working state\nObjective (omit to carry): Continue current work\n\nKept user rules (carry over unsent — addRules takes only rules not listed here):\n- ${rule}\n`))
  assert.ok(requestTokens(fits.request) <= ceiling)
  const carried = tokens(fits.appended[1]), reminder = tokens(fits.appended[0])
  assert.ok(carried > 500 && reminder < 200, `${carried} and ${reminder} tokens`)
  // The same request with half the carried state's room: the warning fits, the state alone does not.
  const tight = await cutChain({}, rule)
  sized(tight.h, ceiling - Math.round(carried / 2))
  const skipped = await build(tight.h)
  assert.equal(skipped.before, ceiling - Math.round(carried / 2))
  assert.ok(skipped.before + reminder <= ceiling && skipped.before + carried > ceiling)
  assert.equal(skipped.appended.length, 1, "the warning rides; the carried state is skipped without consequence")
  assert.match(skipped.appended[0], /^\[Checkpoint headroom/)
  assert.ok(requestTokens(skipped.request) <= ceiling)
  assert.equal(tight.h.state.compact, 0, "it cannot force a compaction")
  assert.equal(tight.h.state.warnings.length, 0)
  const control = await cutChain({}, rule, "plugin")
  sized(control.h, ceiling - Math.round(carried / 2))
  assert.deepEqual((await build(control.h)).appended, skipped.appended, "the gate's capacity test sees the pre-notice total: a plugin head decides the same")
  const { at, ...decision } = (await tight.h.controller.memoryStatus("s")).decision
  assert.deepEqual(decision, { action: "reminded", reason: "The complete request nears safe capacity; one checkpoint warning, no cut queued." })
  assert.deepEqual(decision, (({ at, ...rest }) => rest)((await control.h.controller.memoryStatus("s")).decision))
  const past = await cutChain({}, rule)
  sized(past.h, ceiling + 2_000)
  assert.deepEqual((await build(past.h)).appended, [], "a request past safe capacity recovers capacity first")
  assert.equal(past.h.state.compact, 1)
})

test("a queued relevance hint cannot authorize a new standing constraint", async () => {
  const h = harness({ idle: 1 })
  const constraint = "Always ask before publishing."
  const proposing = { ...h.state.handoff, working: { ...h.state.handoff.working, constraints: [constraint] } }
  h.state.rows = [user("u1", "finished this task")]
  await idle(h)
  await h.controller.onPrompt({ ...prompt(), prompt: { text: constraint, files: [] } })
  h.state.queue = [proposing]
  const result = await compactRows(h, [user("u1", "finished this task"), running("c1")])
  assert.equal(h.state.prompts.length, 1, "the queued text is not an admitted user source: the unproven rule is dropped, not repaired")
  assert.deepEqual((await h.store.getCheckpoint("c1")).working.constraints, [])
  assert.doesNotMatch(stateOf(result.summary), /Always ask before publishing/)
  assert.match(result.summary, /\n\nLast cut: Dropped at the cut: constraint "Always ask before publishing\." \(its quote is in the message being admitted, not yet a row of this cut; the next cut can prove it\)\.$/,
    "the next model hears what the cut dropped, and that the user's own message is on its way in")
  assert.equal(await h.storage.get("sessions/s/model/warning"), undefined, "a rule quoting the prompt being admitted raises no alarm: that message reaches the next context itself")
  assert.equal(h.state.warnings.length, 0, "and no toast")
  h.state.queue = [proposing]
  await h.controller.onCompactionFinished("s")
  await compactRows(h, [completed("c1", result), user("u2", constraint), running("c2")])
  assert.deepEqual((await h.store.getCheckpoint("c2")).working.constraints, [stored(constraint, "u2")], "the next cut holds that message as a row and proves the same proposal")
  assert.equal(h.state.warnings.length, 0)
})

test("a handoff quoting the prompt being admitted alarms only for what that prompt does not explain", async (t) => {
  t.mock.method(console, "warn", () => {})
  const h = harness({ idle: 1 })
  await h.controller.registerModels() // As install() does: without it no toast can reach a client.
  const pin = "Never change a component pin assignment on your own; propose it instead."
  const jumpers = "Avoid jumpers as much as possible; change the interconnect if necessary; find the right balance, the absolute best approach, make it truly perfect."
  const firmware = "Carry pin-assignment changes unattended only when they change nothing on firmware, such as the MCU."
  const echoed = "Avoid jumpers as much as possible; change the interconnect if necessary; find the best balance."
  const withdrawal = `From now on: ${firmware}`
  const words = "carry pin-assignment changes unattended only when they change nothing on firmware"
  h.state.queue = [{ ...h.state.handoff, working: { ...h.state.handoff.working, constraints: [pin, jumpers] } }]
  const first = await compactRows(h, [user("u0", pin), user("u1", jumpers), running("c0")])
  assert.deepEqual((await h.store.getCheckpoint("c0")).working.constraints, [stored(pin, "u0"), stored(jumpers, "u1")])
  await h.controller.onCompactionFinished("s")
  h.state.rows = [completed("c0", first), user("u2", "The schematic is updated.")]
  await idle(h)
  await h.controller.onPrompt({ ...prompt(), prompt: { text: `${withdrawal} Understood?`, files: [] } })
  assert.equal(h.state.compact, 1, "the marker is admitted before the queued message")
  // What a compactor makes of that prompt: the pin rule withdrawn and replaced, both proven by words
  // no row holds yet, and a standing rule sent again in its own wording.
  const quoting = { retiredConstraints: [{ constraint: pin, quote: withdrawal }], constraints: [{ rule: firmware, quote: words }] }
  const echo = { rule: echoed, quote: "Avoid jumpers as much as possible, change the interconnect if necessary, find the best balance." }
  h.state.queue = [{ ...h.state.handoff, retiredConstraints: quoting.retiredConstraints, working: { ...h.state.handoff.working, constraints: [...quoting.constraints, echo] } }]
  const result = await compactRows(h, [...h.state.rows, running("c1")])
  assert.equal(h.state.prompts.length, 2, "an entry waiting for its message is no failure, so there is no repair")
  const waiting = "its quote is in the message being admitted, not yet a row of this cut; the next cut can prove it"
  const echoedWhy = "quote not found in a user message: it repeats a standing rule's wording — quote the user's own words"
  const dropped = result.summary.split("\n").find((line) => line.startsWith("Last cut: Dropped at the cut: "))
  assert.equal(dropped, `Last cut: Dropped at the cut: retirement "${pin}" (${waiting}); constraint "${firmware}" (${waiting}); constraint "${echoed}" (${echoedWhy}).`,
    "the next model hears of every dropped entry, each with its reason")
  assert.deepEqual((await h.store.getCheckpoint("c1")).working.constraints, [stored(pin, "u0"), stored(jumpers, "u1")], "nothing is kept on the prompt alone: the pin rule stands, the new one waits")
  assert.deepEqual(h.state.warnings.map((item) => item.data.message), [
    `The compactor's handoff dropped 1 proposed constraint: constraint "${echoed}" (quote not found in a user message: it repeats a standing rule's wording — quote the user's own words). Standing rules are unchanged.`,
  ], "one toast, for the echo alone: no alarm for the user's own message on its way in")
  assert.equal(await h.storage.get("sessions/s/model/warning"), h.state.warnings[0].data.message)
  // Admitted as a row, the same words prove both entries at the next cut. A quote is a locator: found loosely
  // (the author lower-cased "Carry"), it pins the user's whole sentence, never the author's wording.
  await h.controller.onCompactionFinished("s")
  h.state.queue = [{ ...h.state.handoff, retiredConstraints: quoting.retiredConstraints, working: { ...h.state.handoff.working, constraints: quoting.constraints } }]
  await compactRows(h, [completed("c1", result), user("u3", `${withdrawal} Understood?`), running("c2")])
  assert.deepEqual((await h.store.getCheckpoint("c2")).working.constraints,
    [stored(jumpers, "u1"), { rule: firmware, quote: withdrawal, messageID: "u3" }])
  assert.deepEqual((await h.store.getCheckpoint("c2")).retiredConstraints, [{ constraint: pin, messageID: "u3", quote: withdrawal }])
  assert.equal(h.state.warnings.length, 1, "the proven entries raise nothing")
})

test("the next build rechecks complete capacity before honoring an already-held round", async () => {
  const h = harness({ idle: false, budget: 100 })
  h.storage.values.set("projects/test/thermostat", JSON.stringify({ "provider/model": {
    version: THERMOSTAT_VERSION, growth: 1, span: 28, cycles: 3, budget: 37_500,
  } }))
  h.state.rows = [user("u", "x".repeat(800)), assistant("a", "y".repeat(800))]
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await setImmediate() // Gate telemetry is deliberately non-blocking.
  assert.equal((await h.store.getGateStats()).spikeHeld, 1)
  assert.equal(h.state.compact, 0)
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages,
    system: [{ type: "text", text: "new instructions ".repeat(25_000) }] })
  await setImmediate()
  assert.equal(h.state.compact, 1, "a prior hold cannot hide later request growth")
  assert.equal((await h.store.getGateStats()).capacity, 1)
})

test("capacity reserves explicit output and honors a model's separate input limit", async () => {
  for (const separateInput of [false, true]) {
    const h = harness({ idle: false, budget: false })
    h.state.rows = [assistant("a", "x".repeat(40_000))]
    if (separateInput) h.state.models[0].limit.input = 9_000
    await h.controller.onContext({ ...event(), options: separateInput ? {} : { maxTokens: 90_000 }, messages: projectHistory(h.state.rows).messages })
    await setImmediate()
    assert.equal(h.state.compact, 1, separateInput ? "input ceiling" : "explicit output reserve")
  }
})

test("recent tool errors postpone a soft cut instead of falling through to silent compaction", async () => {
  const h = harness({ idle: false, budget: 100 })
  h.state.rows = [user("u", "x".repeat(800)), { id: "a", type: "assistant", time: { created: Date.now() }, content: [
    { type: "tool", id: "failed-call", name: "read", state: { status: "error", input: { path: "bad" }, error: "still diagnosing" } },
  ] }]
  for (let build = 0; build < 2; build++) await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  assert.equal(h.state.compact, 0)
  assert.equal((await h.store.getGateStats()).gates, 0)
  h.state.rows.push(assistant("fixed", "the diagnostic is resolved"))
  await armGate(h)
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await setImmediate()
  assert.equal(h.state.compact, 1)
})

test("fresh same-round tool results get working room immediately; pasted or generated text does not", async () => {
  for (const kind of ["read", "user", "production"]) {
    const h = wideHarness({ idle: false })
    h.state.info = { model, time: { busy: 1_000 } }
    h.state.rows = kind === "read" ? [timed(user("u", "review these files"), 1_000), readStep("read", 880_000, 1_001)]
      : [timed(kind === "user" ? user("u", "x".repeat(880_000)) : assistant("a", "x".repeat(880_000)), 1_001)]
    if (kind !== "read") { await armGate(h); continue }
    const request = { ...event(), messages: projectHistory(h.state.rows).messages }, length = request.messages.length
    await h.controller.onContext(request)
    await setImmediate()
    const status = await h.controller.memoryStatus("s")
    assert.equal(h.state.compact, 0)
    assert.equal(request.messages.length, length, "the build carrying the read gets no gate or reminder")
    assert.equal(status.budgetBaseline, 200_000)
    assert.ok(status.liveAllowance >= 300_000 && status.budget === status.budgetBaseline + status.liveAllowance)
    assert.match(status.decision.reason, /temporary working room/)
  }
})

test("complete-request capacity still wins over fresh-evidence room", async () => {
  const h = wideHarness({ idle: false })
  h.state.info = { model, time: { busy: 1_000 } }
  h.state.rows = [timed(user("u", "read everything"), 1_000), readStep("read", 3_800_000, 1_001)]
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  await setImmediate()
  assert.equal(h.state.compact, 1)
  assert.equal((await h.store.getGateStats()).capacity, 1)
})

test("fresh evidence cancels a gate it made stale instead of repaying it at round end", async () => {
  const h = wideHarness({ idle: false })
  h.state.info = { model, time: { busy: 1_000 } }
  h.state.rows = [timed(user("u", "x".repeat(840_000)), 1_000)]
  await armGate(h)
  h.state.rows.push(readStep("read", 120_000, 1_001))
  await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
  h.controller.onRoundEnded("s")
  await setImmediate()
  assert.equal(h.state.compact, 0)
  assert.deepEqual(await h.store.getGateStats(), { gates: 1, silent: 0, continued: 0, repaid: 0, spikeHeld: 0, checkpoints: 0, capacity: 0 })
})

test("evidence room ages by assistant steps and ends at a successful turn end, not an interruption", async () => {
  const aged = wideHarness({ idle: false })
  aged.state.info = { model, time: { busy: 1_000 } }
  aged.state.rows = [readStep("read", 880_000, 1_001), ...Array.from({ length: 28 }, (_, index) => timed(assistant(`step-${index}`, "short"), 1_002 + index))]
  await armGate(aged)
  const next = wideHarness({ idle: false })
  next.state.info = { model, time: { busy: 5_000 } }
  next.state.rows = [readStep("read", 880_000, 1_001), timed({ id: "idle", type: "idle", outcome: "succeeded" }, 1_002), timed(user("u2", "continue"), 5_000)]
  await armGate(next)
  const resumed = wideHarness({ idle: false })
  resumed.state.info = { model, time: { busy: 5_000 } }
  resumed.state.rows = [readStep("read", 880_000, 1_001), timed({ id: "idle", type: "idle", outcome: "interrupted" }, 1_002), timed(user("u2", "go on"), 5_000)]
  const request = { ...event(), messages: projectHistory(resumed.state.rows).messages }, length = request.messages.length
  await resumed.controller.onContext(request)
  assert.equal(request.messages.length, length, "an interruption or steering continues the same work")
  assert.match((await resumed.controller.memoryStatus("s")).decision.reason, /temporary working room/)
})

test("any successful step after substantial work, a silent one included, suggests one checkpoint; rebuilds replay it, and progress spaces repeats", async () => {
  const h = wideHarness({ idle: false })
  h.state.info = { model, time: { busy: 1_000 } }
  h.state.rows = [timed(user("u", "investigate"), 1_000), readStep("read-1", 240_000, 1_001), actionStep("act-1", 1_002)]
  const build = async () => {
    const request = { ...event(), messages: projectHistory(h.state.rows).messages }, length = request.messages.length
    await h.controller.onContext(request)
    await setImmediate()
    return request.messages.length > length ? request.messages.at(-1).content[0].text : undefined
  }
  const first = await build()
  assert.match(first, /^\[Checkpoint opportunity — automated notice, not a user message\]/)
  assert.match(first, /Paused after ~60k tokens since the last checkpoint/)
  assert.match(first, /checkpoint_now as the ONLY tool now/)
  assert.match(first, /Else continue; nothing is queued/)
  assert.doesNotMatch(first, /safeguard/, "the safeguard is not near")
  assert.equal((await h.controller.memoryStatus("s")).decision.action, "reminded")
  assert.equal(await build(), first, "an unanswered identical rebuild replays the same guidance")
  h.state.rows.push(readStep("small-read", 400, 1_003), actionStep("act-2", 1_004))
  assert.equal(await build(), undefined, "later pauses need substantial new work, not just new steps")
  h.state.rows.push(readStep("read-2", 240_000, 1_005), actionStep("act-3", 1_006))
  assert.match(await build(), /Paused after ~120k tokens/)
  assert.equal(h.state.compact, 0, "guidance never queues a cut")
})

test("reminders wait for unseen results, failures or human input and never rewrite the cached system prefix", async () => {
  const cases = [
    ["unseen result", (rows) => rows.push(readStep("fresh", 60_000, 1_002))],
    ["failed step", (rows) => rows.push({ ...actionStep("failed", 1_002), content: [
      { type: "tool", id: "failed-call", name: "bash", state: { status: "error", input: {}, error: "failed" } }] })],
    ["steering message", (rows) => rows.push(actionStep("act", 1_002), timed(user("steer", "also handle X"), 1_003))],
    ["reply to the user", (rows) => rows.push(timed(user("steer", "also handle X"), 1_002), actionStep("reply", 1_003))],
    ["pending question", (rows) => rows.push({ ...actionStep("ask", 1_002), content: [
      { type: "tool", id: "ask-call", name: "question", state: { status: "completed", input: {}, content: [{ type: "text", text: "answer" }] } }] })],
    ["system notice", (rows) => rows.push(actionStep("act", 1_002)), { notice: "system" }],
  ]
  for (const [label, prepare, options = {}] of cases) {
    const h = wideHarness({ idle: false, ...options })
    h.state.info = { model, time: { busy: 1_000 } }
    h.state.rows = [timed(user("u", "investigate"), 1_000), readStep("read", 240_000, 1_001)]
    prepare(h.state.rows)
    const request = { ...event(), messages: projectHistory(h.state.rows).messages }, length = request.messages.length
    await h.controller.onContext(request)
    assert.equal(request.messages.length, length, label)
    assert.equal(request.system.length, 0, label)
    assert.notEqual((await h.controller.memoryStatus("s")).decision.action, "reminded", label)
  }
})

test("a finished round is left to next-prompt scheduling; a mid-round pause names a near safeguard", async () => {
  const finished = wideHarness({ idle: false })
  finished.state.info = { model, time: { busy: 5_000 } }
  finished.state.rows = [timed(user("u1", "review"), 1_000), readStep("read", 640_000, 1_001), timed(assistant("final", "c".repeat(800)), 1_002),
    timed({ id: "idle", type: "idle", outcome: "succeeded" }, 1_003), timed(user("u2", "next request"), 5_000)]
  const first = { ...event(), messages: projectHistory(finished.state.rows).messages }, length = first.messages.length
  await finished.controller.onContext(first)
  assert.equal(first.messages.length, length, "the user's next prompt steers any due compaction; no extra model step")
  const h = wideHarness({ idle: false })
  h.state.info = { model, time: { busy: 1_000 } }
  h.state.rows = [timed(user("u", "x".repeat(640_000)), 1_000), readStep("read", 80_000, 1_001), actionStep("act", 1_002)]
  const request = { ...event(), messages: projectHistory(h.state.rows).messages }
  await h.controller.onContext(request)
  const text = request.messages.at(-1).content[0].text
  assert.match(text, /Paused after ~180k tokens/)
  assert.match(text, /; overdue safeguard ~230k is near\./)
  assert.equal(h.state.compact, 0)
})

test("near safe capacity warns once per checkpoint without queuing a cut", async () => {
  const h = harness({ idle: false })
  h.state.info = { model, time: { busy: 1_000 } }
  h.state.rows = [timed(user("u", "read"), 1_000), readStep("read", 320_000, 1_001)]
  const build = async () => {
    const request = { ...event(), messages: projectHistory(h.state.rows).messages }, length = request.messages.length
    await h.controller.onContext(request)
    return { text: request.messages.length > length ? request.messages.at(-1).content[0].text : undefined, request }
  }
  const { text, request } = await build()
  assert.match(text, /^\[Checkpoint headroom — automated notice, not a user message\]/)
  assert.match(text, /Projected input ~80k of ~91k safe tokens/)
  assert.ok(requestTokens(request) <= 90_784, "the warning itself fits safe capacity")
  h.state.rows.push(actionStep("act", 1_002))
  assert.equal((await build()).text, undefined, "capacity is warned once; a pause right after needs new work too")
  assert.equal(h.state.compact, 0)
})

test("baseline learning excludes returned evidence; temporary room handles bulk reads", async (t) => {
  t.mock.method(console, "warn", () => {})
  const h = harness()
  h.state.rows = [user("u0", "warmup")]
  await h.controller.onContext(event())
  await compactRows(h, [user("u1", "task"), readStep("read", 800_000, 1), running("c1")])
  const learned = (await awaitThermostat(h, 1))["provider/model"]
  assert.equal(learned.cycles, 1)
  assert.ok(learned.growth < 100, "200k tokens of read output did not become routine growth")
})

test("old 430k learning reseeds to 200k without any status write, while versioned learning survives reload", async () => {
  const h = wideHarness({ idle: false })
  h.storage.values.set("projects/test/thermostat", JSON.stringify({ "provider/model": {
    growth: 10_000, generated: 500, demand: 0.8, span: 20, cycles: 10, budget: 429_982,
  } }))
  h.state.rows = [user("u", "x".repeat(840_000))]
  const writes = h.storage.writes.length
  const status = await h.controller.memoryStatus("s")
  assert.equal(status.budget, 200_000)
  assert.deepEqual(status.budgetBounds, { floor: 150_000, start: 200_000, ceiling: 300_000 })
  assert.equal(h.storage.writes.length, writes, "reseed on read does not rewrite project state")
  await armGate(h)
  await h.controller.dispose()
  h.storage.values.set("projects/test/thermostat", JSON.stringify({ "provider/model": {
    version: THERMOSTAT_VERSION, growth: 10_000, span: 20, cycles: 2, budget: 250_000,
  } }))
  const reloaded = createController(h.ctx)
  try { assert.equal((await reloaded.memoryStatus("s")).budget, 250_000) }
  finally { await reloaded.dispose() }
})

test("automatic overdue cuts count the current summary and native tail, not just new growth or old archived rows", async () => {
  const h = wideHarness({ idle: false })
  h.state.rows = [user("archived", "old".repeat(400_000)), { ...native("c1", "s".repeat(40_000)), metadata: { recent: "t".repeat(600_000) } },
    user("new", "x".repeat(180_000))]
  const request = { ...event(), messages: projectHistory(h.state.rows.slice(1)).messages }
  await h.controller.onContext(request)
  const status = await h.controller.memoryStatus("s")
  assert.equal(status.growth.tokens, 45_000)
  assert.equal(status.retained, 205_000)
  assert.equal(status.retained, retainedTokens(h.state.rows))
  assert.equal(status.decision.action, "gate-open")
  assert.match(request.messages.at(-1).content[0].text, /Retained conversation ~205000.*adaptive safeguard 200000/)
})

test("neither learned rate spikes nor recent tool errors postpone an overdue automatic safeguard", async () => {
  for (const error of [false, true]) {
    const h = wideHarness({ idle: false })
    h.storage.values.set("projects/test/thermostat", JSON.stringify({ "provider/model": {
      version: THERMOSTAT_VERSION, growth: 1, span: 28, cycles: 3, budget: 200_000,
    } }))
    h.state.rows = [user("u", "x".repeat(840_000)), { id: "a", type: "assistant", time: { created: Date.now() }, content: [
      { type: "tool", id: "latest-call", name: "read", state: error
        ? { status: "error", input: {}, error: "still diagnosing" }
        : { status: "completed", input: {}, content: [{ type: "text", text: "latest result" }] } },
    ] }]
    await armGate(h)
    await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
    await setImmediate()
    assert.equal(h.state.compact, 1)
    assert.equal((await h.store.getGateStats()).spikeHeld, 0)
  }
})

test("unchanged over-threshold summary/tail never recompacts alone; a reasoning-only row is durable growth once", async () => {
  const bare = wideHarness()
  bare.state.rows = [{ ...native("c1", "s".repeat(40_000)), metadata: { recent: "t".repeat(1_200_000) } }]
  for (let build = 0; build < 3; build++) {
    await bare.controller.onContext({ ...event(), messages: projectHistory(bare.state.rows).messages })
    await bare.controller.onIdle("s")
  }
  assert.equal((await bare.controller.memoryStatus("s")).growth.tokens, 0, "no rows after the checkpoint means no growth, however large the tail")
  assert.equal(await bare.store.getDeferredCompaction(), undefined)
  assert.equal((await bare.store.getGateStats()).gates, 0)
  assert.equal(bare.state.compact, 0)

  const h = wideHarness()
  h.state.rows = [{ ...native("c1", "s".repeat(40_000)), metadata: { recent: "t".repeat(1_200_000) } },
    { ...assistant("reasoning-only"), content: [{ type: "reasoning", text: "r".repeat(40_000) }] }]
  for (let build = 0; build < 3; build++) {
    await h.controller.onContext({ ...event(), messages: projectHistory(h.state.rows).messages })
    await h.controller.onIdle("s")
    // Repeated builds of unchanged rows must not compound: the marker keeps the
    // same values, and no compaction is ever requested without a prompt.
    assert.deepEqual(await h.store.getDeferredCompaction(), { checkpoint: "c1", after: "reasoning-only", tokens: 320_000, threshold: 200_000 })
    assert.equal(h.state.compact, 0)
  }
  const status = await h.controller.memoryStatus("s")
  assert.equal(status.retained, 320_000)
  assert.equal(status.growth.tokens, 10_000, "a replayed reasoning part is retained conversation, not free")
  await h.controller.onPrompt(prompt())
  assert.equal(h.state.compact, 1, "the overdue safeguard admits at the next prompt; the loop guard is the prompt gate, not undercounting")
})

test("automatic bounds honor model input limits and the last request's explicit output reserve", async () => {
  for (const separateInput of [false, true]) {
    const h = wideHarness({ idle: false })
    if (separateInput) h.state.models[0].limit.input = 180_000
    h.state.rows = [user("small", "current work")]
    await h.controller.onContext({ ...event(), options: separateInput ? {} : { maxTokens: 870_000 }, messages: projectHistory(h.state.rows).messages })
    const status = await h.controller.memoryStatus("s")
    assert.equal(status.budget, 178_976)
    assert.equal(status.budgetBounds.ceiling, status.request.ceiling)
  }
})

test("the default idle path shares the live soft threshold instead of imposing an independent 25k cut", async () => {
  const h = harness()
  h.state.rows = [assistant("a", "x".repeat(120_000))]
  await idle(h)
  assert.equal(await h.store.getDeferredCompaction(), undefined, "30k does not trip the old default idle threshold")
  h.state.rows.push(assistant("final", "y".repeat(100_000)))
  await h.controller.onIdle("s")
  const marker = await h.store.getDeferredCompaction()
  assert.equal(marker.tokens, 55_000)
  assert.equal(marker.threshold, 50_000)
})

test("default idle scheduling includes the native tail and final output, then defers admission until the next prompt", async () => {
  const h = wideHarness()
  h.state.rows = [{ ...native("c1", "s".repeat(40_000)), metadata: { recent: "t".repeat(600_000) } }, user("u", "x".repeat(140_000))]
  await idle(h)
  assert.equal(await h.store.getDeferredCompaction(), undefined, "195k retained is below the 200k safeguard")
  h.state.rows.push(assistant("final", "y".repeat(80_000)))
  await h.controller.onIdle("s")
  assert.deepEqual(await h.store.getDeferredCompaction(), { checkpoint: "c1", after: "final", tokens: 215_000, threshold: 200_000 })
  assert.equal(h.state.compact, 0, "idle never requests a summary")
  await h.controller.dispose()
  const reloaded = createController(h.ctx)
  try {
    await reloaded.onPrompt(prompt())
    assert.equal(h.state.compact, 1, "the retained-scope marker survives a controller reload")
  } finally { await reloaded.dispose() }
})

test("direct row recall forwards native media, not just episode-level recall", async () => {
  const h = harness()
  const result = await compactRows(h, [{ ...user("msg_media", "inspect the diagram"), files: [
    { mime: "image/png", name: "diagram.png", data: "AAAA" },
  ] }, running("c1")])
  h.state.rows = [completed("c1", result)]
  for (const id of ["msg_media", "E1 layer tools"]) {
    const content = await h.controller.recall("s", { id })
    assert.ok(Array.isArray(content), id)
    assert.ok(content.some((part) => part.type === "file" && part.uri === "data:image/png;base64,AAAA" && part.mime === "image/png"), id)
  }
})

test("search labels retained branch originals outside the active episode chain", async () => {
  const h = harness()
  const first = await compactRows(h, [user("u1", "active work"), { id: "a1", type: "assistant", content: [
    { type: "tool", id: "active-call", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: "active_original_needle" }] } },
  ] }, running("c1")])
  await compactRows(h, [completed("c1", first), user("u2", "later reverted"), { id: "a2", type: "assistant", content: [
    { type: "tool", id: "reverted-call", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: "reverted_original_needle" }] } },
  ] }, { id: "reverted-shell", type: "shell", command: "build", output: { output: "reverted_shell_needle" } }, running("c2")])
  h.state.rows = [completed("c1", first), user("live", "continue the earlier branch")]
  assert.doesNotMatch(await h.controller.recall("s", { query: "active_original_needle", layer: "tools" }), /outside the active/)
  for (const query of ["reverted_original_needle", "reverted_shell_needle"]) {
    assert.match(await h.controller.recall("s", { query, layer: "tools" }), /outside the active episode chain; may be from a reverted branch/)
  }
  assert.match(await h.controller.recall("s", { id: "reverted-call" }), /reverted_original_needle/, "the original remains fetchable")
  for (const page of [Number.MAX_SAFE_INTEGER + 1, Infinity, NaN]) {
    assert.match(await h.controller.recall("s", { query: "active", page }), /positive safe integer/)
  }
})

// A row archived whole, as before 0.35, with its original under calls/.
const legacy = (id) => ({ id, type: "assistant", content: [
  { type: "tool", id: `${id}/call`, name: "read", state: { status: "completed", input: { path: id }, content: [{ type: "text", text: "o".repeat(100) }] } },
] })
const plantLegacy = (h, row) => {
  h.storage.values.set(`sessions/s/rows/${encodeURIComponent(row.id)}`, JSON.stringify(row))
  const [call] = rowCalls(row)
  h.storage.values.set(`sessions/s/calls/${encodeURIComponent(call.id)}`, JSON.stringify(call))
}
// The sweep's scans are the only ones that page a session's rows by 200.
const sweepScans = (h) => {
  const scans = []
  const scan = h.storage.scan.bind(h.storage)
  h.storage.scan = async (query) => { scans.push(query); return scan(query) }
  return () => scans.filter((query) => query.limit === 200).length
}
const idleCosts = async (h, sweeps, rounds) => {
  const perIdle = []
  for (let round = 0; round < rounds; round++) {
    h.storage.writes.length = 0
    const before = sweeps()
    await idle(h)
    perIdle.push([sweeps() - before, h.storage.writes.filter((write) => write.key.startsWith("sessions/s/rows/")).length])
  }
  return perIdle
}

test("a session's legacy whole rows are stripped at its own round end, a bounded number of pages each", async () => {
  const h = harness(), sweeps = sweepScans(h)
  for (let index = 0; index < 2_050; index++) plantLegacy(h, legacy(`old/${String(index).padStart(4, "0")}`))
  assert.deepEqual(await idleCosts(h, sweeps, 3), [[10, 2_000], [1, 50], [0, 0]], "ten pages, the rest, then nothing: a converged archive costs no scan")
  const rows = [...h.storage.values.entries()].filter(([key]) => key.startsWith("sessions/s/rows/")).map(([, value]) => JSON.parse(value))
  assert.equal(rows.length, 2_050)
  assert.ok(rows.every((row) => !("content" in row.content[0].state)), "every whole row is stripped")
  assert.equal([...h.storage.values.keys()].filter((key) => key.startsWith("sessions/s/calls/")).length, 2_050, "every original stays")
  // A restart forgets every cursor: the same archive is scanned once more before it converges again.
  const restarted = createController(h.ctx), rescans = []
  for (let round = 0; round < 3; round++) {
    h.storage.writes.length = 0
    const before = sweeps()
    await restarted.onIdle("s")
    await restarted.settled() // a round end returns once its sweep is queued
    rescans.push([sweeps() - before, h.storage.writes.filter((write) => write.key.startsWith("sessions/s/rows/")).length])
  }
  assert.deepEqual(rescans, [[10, 0], [1, 0], [0, 0]], "a restarted process rescans the whole archive in the same bounded passes, writes nothing, and then stops")
})

test("a pass spends its whole budget: whole rows strip wherever they sort, and a clean archive is confirmed in one round end", async () => {
  const h = harness(), sweeps = sweepScans(h)
  plantLegacy(h, legacy("a"))
  plantLegacy(h, legacy("z"))
  for (let index = 0; index < 400; index++) h.storage.values.set(`sessions/s/rows/c${String(index).padStart(3, "0")}`, JSON.stringify({ id: `c${index}`, type: "user", text: "clean" }))
  assert.deepEqual(await idleCosts(h, sweeps, 2), [[3, 2], [0, 0]], "three pages in one round end strip both whole rows; a confirmed archive is not scanned again")
})

test("a sweep in flight when its session is deleted writes nothing after the tombstone and warns nobody", async (t) => {
  const h = harness(), warnings = t.mock.method(console, "warn", () => {})
  plantLegacy(h, legacy("a"))
  const reached = deferred(), release = deferred(), get = h.storage.get.bind(h.storage)
  let reads = 0
  // The row's one read is the re-read under the lock, right before the write: the sweep hands over the value it scanned.
  h.storage.get = async (key) => {
    if (key === "sessions/s/rows/a" && ++reads === 1) { reached.resolve(); await release.promise }
    return get(key)
  }
  const pending = idle(h)
  await reached.promise
  const mark = h.storage.writes.length
  const deleted = h.controller.onDeleted("s")
  release.resolve()
  await Promise.all([pending, deleted])
  assert.ok(!h.storage.writes.slice(mark).some((write) => write.key.startsWith("sessions/s/")), "nothing lands in the archive of a deleted session")
  assert.ok(![...h.storage.values.keys()].some((key) => key.startsWith("sessions/s/")), "and the archive is cleared")
  assert.ok(!warnings.mock.calls.some((call) => String(call.arguments[0]).includes("legacy row sweep")), "an aborted sweep is not a failure")
})

test("a failing sweep page is reported once per session and retried at the next round end", async (t) => {
  const h = harness(), warnings = t.mock.method(console, "warn", () => {}), sweeps = sweepScans(h)
  plantLegacy(h, legacy("a"))
  const other = legacy("b")
  h.storage.values.set("sessions/t/rows/b", JSON.stringify(other))
  h.storage.values.set("sessions/t/calls/b%2Fcall", JSON.stringify(rowCalls(other)[0]))
  h.storage.fail = (key) => key.includes("/rows/")
  await idle(h)
  await idle(h)
  const reported = (id) => warnings.mock.calls.filter((call) => String(call.arguments[0]).includes(`legacy row sweep for ${id}`)).length
  assert.equal(reported("s"), 1, "one notice per session")
  assert.equal(sweeps(), 2, "each round end retries the page from its start")
  assert.match(h.storage.values.get("sessions/s/rows/a"), /"content":\[\{"type":"text"/, "a failed strip leaves the row whole")
  for (let round = 0; round < 2; round++) { await h.controller.onIdle("t"); await h.controller.settled() }
  assert.deepEqual([reported("s"), reported("t")], [1, 1], "another session's failure is reported once on its own, and neither repeats")
  h.storage.fail = () => false
  assert.deepEqual(await idleCosts(h, sweeps, 2), [[1, 1], [0, 0]], "the retry strips, and a converged archive is not scanned again")
  assert.deepEqual([reported("s"), reported("t")], [1, 1])
})

// A child forked from a parent whose archive still holds a whole row, as before 0.35 wrote it.
async function forkedChild() {
  const h = harness()
  const whole = { id: "a1", type: "assistant", content: [
    { type: "text", text: "parent step" },
    { type: "tool", id: "a1/call", name: "read", state: { status: "completed", input: { path: "x" }, content: [{ type: "text", text: "legacy output" }] } },
  ] }
  const first = await compactRows(h, [user("u1", "parent original uniqueparent"), whole, running("c1")])
  h.storage.values.set("sessions/s/rows/a1", JSON.stringify(whole)) // as before 0.35 archived it
  const checkpoint = completed("c1", first)
  const sessions = new Map([["s", [checkpoint]], ["c", [{ ...checkpoint, id: "copied-c1" }, user("c-u", "child-specific original")]]])
  const infos = new Map([["s", {}], ["c", { fork: { sessionID: "s", boundary: { type: "through", messageID: "c1" } } }]])
  h.ctx.session.context = async ({ sessionID }) => sessions.get(sessionID)
  h.ctx.session.get = async ({ sessionID }) => owned(infos.get(sessionID))
  return { h, sweeps: sweepScans(h) }
}

test("a fork from a legacy parent re-arms the child's sweep: imported whole rows strip at the child's own round end", async () => {
  const { h, sweeps } = await forkedChild()
  const idleChild = async () => { await h.controller.onIdle("c"); await setImmediate() }
  await idleChild()
  await idleChild()
  assert.equal(sweeps(), 1, "a child with nothing to strip converges after one scan")
  await h.controller.onFork("c")
  assert.match(h.storage.values.get("sessions/c/rows/a1"), /legacy output/, "the import copies the parent's rows as they are")
  await idleChild()
  assert.equal(sweeps(), 2, "the import re-armed the sweep")
  assert.doesNotMatch(h.storage.values.get("sessions/c/rows/a1"), /legacy output/, "the imported whole row is stripped at the child's round end")
  assert.match(h.storage.values.get("sessions/s/rows/a1"), /legacy output/, "the parent's archive is its own to strip")
  assert.equal(h.storage.values.get("sessions/c/calls/a1%2Fcall"), h.storage.values.get("sessions/s/calls/a1%2Fcall"), "the original came along")
})

test("a fork that lands while the child's sweep is in flight is not overtaken by it: the imported whole row still strips", async () => {
  const { h, sweeps } = await forkedChild()
  const reached = deferred(), release = deferred(), scan = h.storage.scan.bind(h.storage)
  let held = false
  h.storage.scan = async (query) => {
    const page = await scan(query)
    if (query.prefix === "sessions/c/rows/" && query.limit === 200 && !held) { held = true; reached.resolve(); await release.promise } // the child's page, read before the import
    return page
  }
  const inFlight = h.controller.onIdle("c")
  await reached.promise
  await h.controller.onFork("c")
  release.resolve()
  await Promise.all([inFlight, h.controller.settled()]) // a round end returns once its sweep is queued
  assert.match(h.storage.values.get("sessions/c/rows/a1"), /legacy output/, "the page in hand predates the import, so it reaches none of it")
  await h.controller.onIdle("c")
  await h.controller.settled()
  assert.equal(sweeps(), 2, "the next round end starts a fresh pass")
  assert.doesNotMatch(h.storage.values.get("sessions/c/rows/a1"), /legacy output/, "which strips the imported whole row")
})

test("a round end gives its sweep a quarter of a second between its pages: a page once begun always finishes, and none starts after the budget", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 })
  const planted = (count, cost) => {
    const h = harness(), sweeps = sweepScans(h)
    for (let index = 0; index < count; index++) plantLegacy(h, legacy(`old/${String(index).padStart(4, "0")}`))
    const set = h.storage.set.bind(h.storage)
    h.storage.set = async (key, value) => { await set(key, value); if (key.startsWith("sessions/s/rows/")) t.mock.timers.tick(cost) } // a strip costs `cost` ms here
    return { h, sweeps }
  }
  const anyWhole = (h) => [...h.storage.values.entries()].filter(([key]) => key.startsWith("sessions/s/rows/")).some(([, value]) => /"content":\[\{"type":"text"/.test(value))
  const slow = planted(250, 5) // the budget runs out a quarter into the first page
  assert.deepEqual(await idleCosts(slow.h, slow.sweeps, 3), [[1, 200], [1, 50], [0, 0]], "the clock is not asked within a page: all 200 rows strip although it ran out, no second page starts, and the next round end resumes exactly there")
  assert.ok(!anyWhole(slow.h), "no row was skipped")
  const quick = planted(450, 1) // the first page leaves time for the next
  assert.deepEqual(await idleCosts(quick.h, quick.sweeps, 3), [[2, 400], [1, 50], [0, 0]], "a page that leaves time starts the next, which finishes too")
  assert.ok(!anyWhole(quick.h))
})

test("a stall is reported once, and a page that then completes ends it: a later failure is a new stall", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 })
  const h = harness(), warnings = t.mock.method(console, "warn", () => {}), sweeps = sweepScans(h)
  for (let index = 0; index < 250; index++) plantLegacy(h, legacy(`old/${String(index).padStart(4, "0")}`))
  const set = h.storage.set.bind(h.storage)
  h.storage.set = async (key, value) => { await set(key, value); if (key.startsWith("sessions/s/rows/")) t.mock.timers.tick(5) } // a page outlasts the budget: one page per round end
  const reported = () => warnings.mock.calls.filter((call) => String(call.arguments[0]).includes("legacy row sweep for s")).length
  h.storage.fail = (key) => key.includes("/rows/")
  await idle(h)
  await idle(h)
  assert.equal(reported(), 1, "a page that keeps failing is reported once")
  h.storage.fail = () => false
  assert.deepEqual(await idleCosts(h, sweeps, 1), [[1, 200]], "the retry completes its page")
  assert.equal(reported(), 1)
  h.storage.fail = (key) => key.includes("/rows/")
  await idle(h)
  assert.equal(reported(), 2, "the failure after a completed page is a new stall")
  h.storage.fail = () => false
  assert.deepEqual(await idleCosts(h, sweeps, 2), [[1, 50], [0, 0]], "and the sweep still converges")
  assert.equal(reported(), 2)
})

test("a failed read is not bad data: the sweep stops at that row and returns to it at the next round end", async (t) => {
  const h = harness(), warnings = t.mock.method(console, "warn", () => {}), sweeps = sweepScans(h)
  plantLegacy(h, legacy("a"))
  plantLegacy(h, legacy("b"))
  const get = h.storage.get.bind(h.storage)
  let failing = true
  h.storage.get = async (key) => { if (failing && key === "sessions/s/calls/a%2Fcall") throw new Error("unreadable"); return get(key) }
  await idle(h)
  assert.equal(warnings.mock.calls.filter((call) => String(call.arguments[0]).includes("legacy row sweep")).length, 1, "reported once")
  assert.match(h.storage.values.get("sessions/s/rows/a"), /"content":\[\{"type":"text"/, "the row whose call could not be read stays whole")
  assert.match(h.storage.values.get("sessions/s/rows/b"), /"content":\[\{"type":"text"/, "the failure stops the page: the row after it is left for the retry")
  failing = false
  assert.deepEqual(await idleCosts(h, sweeps, 2), [[1, 2], [0, 0]], "the next round end returns to it: both rows strip, and the archive converges")
})

// A session's first sweep page: read, then held until released.
const heldPage = (h, prefix) => {
  const reached = deferred(), release = deferred(), scan = h.storage.scan.bind(h.storage)
  let once = true
  h.storage.scan = async (query) => {
    const page = await scan(query)
    if (once && query.prefix === prefix && query.limit === 200) { once = false; reached.resolve(); await release.promise }
    return page
  }
  return { reached, release }
}

test("a sweep runs off the event loop: another session's round end does not wait behind a held page", async () => {
  const h = harness(), sweeps = sweepScans(h), { reached, release } = heldPage(h, "sessions/t/rows/")
  const pending = h.controller.onIdle("t")
  await reached.promise
  let ended = false
  const other = h.controller.onIdle("s").then(() => { ended = true })
  await setImmediate()
  assert.equal(ended, true, "a round end returns once its sweep is queued, never behind another session's page")
  release.resolve()
  await Promise.all([pending, other, h.controller.settled()])
  assert.equal(sweeps(), 2, "and the queued sweep follows the held one")
})

test("a session deleted while its sweep is still queued is never scanned: its deletion voids the pass", async () => {
  const h = harness(), sweeps = sweepScans(h), { reached, release } = heldPage(h, "sessions/t/rows/")
  plantLegacy(h, legacy("a"))
  const pending = h.controller.onIdle("t")
  await reached.promise
  await h.controller.onIdle("s") // queued behind t's held page
  await h.controller.onDeleted("s")
  release.resolve()
  await Promise.all([pending, h.controller.settled()])
  assert.equal(sweeps(), 1, "only t's page was read: s's queued pass found its box gone")
})

test("disposal voids a sweep still queued: it scans nothing, neither during nor after the unload", async () => {
  const h = harness(), sweeps = sweepScans(h), { reached, release } = heldPage(h, "sessions/t/rows/")
  plantLegacy(h, legacy("a"))
  const pending = h.controller.onIdle("t")
  await reached.promise
  await h.controller.onIdle("s") // queued behind t's held page
  const disposed = h.controller.dispose()
  release.resolve()
  await Promise.all([pending, disposed])
  await setImmediate()
  assert.equal(sweeps(), 1, "only t's page was read: the pass queued for s found the plugin unloaded")
  assert.match(h.storage.values.get("sessions/s/rows/a"), /"content":\[\{"type":"text"/, "and the whole row is left for the next process to find")
})

test("an empty page that carries a cursor is not the end of the archive: the sweep follows it in the same round end", async () => {
  const h = harness(), sweeps = sweepScans(h)
  plantLegacy(h, legacy("m"))
  const scan = h.storage.scan.bind(h.storage)
  let sparse = true
  h.storage.scan = async (query) => query.prefix === "sessions/s/rows/" && query.limit === 200 && sparse ? (sparse = false, { entries: [], next: "sessions/s/rows/a" }) : scan(query)
  await idle(h)
  assert.doesNotMatch(h.storage.values.get("sessions/s/rows/m"), /"content":\[\{"type":"text"/, "the row behind the empty page strips")
  assert.deepEqual(await idleCosts(h, sweeps, 1), [[0, 0]], "and the archive converges")
})
