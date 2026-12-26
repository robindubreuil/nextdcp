import assert from "node:assert/strict"
import test from "node:test"
import { adoptNative, noted, renderHandoff, resolveMemory } from "../src/memory.ts"
import { createProjectStore, createStore, dropWriteJournal, dropWriteJournals, rowCalls, writeJournal } from "../src/store.ts"
import { renderWorking } from "../src/working.ts"

class MemoryStorage {
  values = new Map()
  writes = []
  scans = 0
  fail = () => false
  async get(key) { return this.values.get(key) }
  async remove(key) { this.values.delete(key) }
  async set(key, value) {
    this.writes.push({ key, value })
    if (this.fail(key, value)) throw new Error("injected storage failure")
    this.values.set(key, value)
  }
  async scan({ prefix, after, limit = 500 }) {
    this.scans++
    const keys = [...this.values.keys()].filter((key) => key.startsWith(prefix) && (after === undefined || key > after)).sort()
    const selected = keys.slice(0, limit)
    return { entries: selected.map((key) => ({ key, value: this.values.get(key) })), ...(keys.length > limit ? { next: selected.at(-1) } : {}) }
  }
}
/** Every record of a paged read, in the order the pages came. */
const collect = async (pages) => {
  const all = []
  for await (const page of pages) all.push(...page)
  return all
}

const rows = () => [
  { id: "old/checkpoint", type: "compaction", status: "completed", summary: "previous" },
  { id: "user/one", type: "user", text: "A question 🧠" },
  { id: "assistant", type: "assistant", content: [
    { type: "reasoning", text: "keep all row data" },
    { type: "tool", id: "read/1", name: "read", state: { status: "completed", input: { path: "src/x" }, content: [{ type: "text", text: "complete output\n".repeat(2_000) }] } },
    { type: "tool", id: "hosted%2", name: "search", executed: true, state: { status: "completed", input: { query: "q" }, content: [{ type: "text", text: "result" }, { type: "file", uri: "file:///x.png", mime: "image/png" }] } },
    { type: "tool", id: "failed", name: "read", state: { status: "error", input: { path: "bad" }, error: "failure", content: [{ type: "text", text: "details" }] } },
    { type: "tool", id: "running", name: "read", state: { status: "running", input: { path: "later" } } },
  ] },
  { id: "new/checkpoint", type: "compaction", status: "running" },
]

test("archive-first preparation saves the cut and completed parent and indexes complete, hosted, and failed calls", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "session/a%")
  const input = rows(), pending = await store.prepareArchive(input)
  assert.deepEqual(pending, { id: "new/checkpoint", parent: "old/checkpoint", rowIDs: ["user/one", "assistant"], archived: true })
  assert.deepEqual(await store.getPending("new/checkpoint"), pending)
  for (const row of input.slice(0, 2)) {
    assert.deepEqual(JSON.parse(await store.getRow(row.id)), row, "a row without a completed call is stored whole")
    assert.equal(await store.getRow(row.id), JSON.stringify(row), "rows are stored as compact JSON")
  }
  const archived = JSON.parse(await store.getRow("assistant"))
  assert.equal(await store.getRow("assistant"), JSON.stringify(archived), "a stripped row is stored as compact JSON")
  assert.deepEqual(archived.content[0], input[2].content[0], "reasoning stays")
  for (const index of [1, 2]) {
    const state = { ...input[2].content[index].state }
    delete state.content
    assert.deepEqual(archived.content[index], { ...input[2].content[index], state }, "a completed call's output is left to its call original")
  }
  assert.deepEqual(archived.content.slice(3), input[2].content.slice(3), "an error keeps its text; a running part is untouched")
  assert.deepEqual({ ...archived, content: input[2].content }, input[2], "every other field stays")
  assert.deepEqual(input[2].content[1].state.content, [{ type: "text", text: "complete output\n".repeat(2_000) }], "the caller's live row keeps its output for the handoff transcript")
  assert.deepEqual((await store.getCall("read/1")).input, { path: "src/x" })
  assert.equal((await store.getCall("read/1")).result.value, "complete output\n".repeat(2_000))
  assert.deepEqual((await store.getCall("hosted%2")).result, { type: "content", value: input[2].content[2].state.content })
  assert.deepEqual((await store.getCall("failed")).result, { type: "error", value: { error: "failure", content: [{ type: "text", text: "details" }] } })
  assert.equal(await store.getCall("running"), undefined)
  assert.equal((await store.getRows()).length, input.length - 1)
  assert.equal(await store.getRow("new/checkpoint"), undefined, "the running checkpoint is archived only once completed")
  assert.equal((await collect(store.callPages())).length, 3)
  const pendingWrites = kv.writes.filter(({ key }) => key.includes("/pending/"))
  assert.deepEqual(pendingWrites.map(({ value }) => JSON.parse(value).archived), [false, true])
  assert.equal(kv.writes.at(-1).key, pendingWrites[1].key)
  assert.equal(await createStore(kv, "session/a").getRow("user/one"), undefined)
  assert.equal(await createStore(kv, "session/a%").getCall("read/1").then((call) => call.name), "read")
})

test("an individual row failure leaves a gap but archives the other rows and calls", async () => {
  const kv = new MemoryStorage(), reports = [], store = createStore(kv, "s", (message) => reports.push(message))
  kv.fail = (key) => key.endsWith("/rows/assistant")
  const pending = await store.prepareArchive(rows())
  assert.equal(pending.archived, false)
  assert.deepEqual(await store.getPending("new/checkpoint"), pending)
  assert.equal(await store.getRow("assistant"), undefined)
  assert.ok(await store.getRow("user/one"))
  assert.ok(await store.getRow("old/checkpoint"))
  assert.equal((await store.getCall("read/1")).result.value, "complete output\n".repeat(2_000))
  assert.ok(reports.some((message) => message.includes("Unable to archive row assistant")))
  const adopted = adoptNative({ id: pending.id, type: "compaction", status: "completed", summary: "native summary" }, "E2", pending)
  assert.equal(adopted.parent, "old/checkpoint")
  assert.equal(adopted.episode.gap, true)
  assert.deepEqual(adopted.episode.rowIDs, ["user/one", "assistant"])
})

test("200 cumulative compactions write each historical raw row only once", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "linear"), history = []
  for (let i = 1; i <= 200; i++) {
    history.push({ id: `u${i}`, type: "user", text: "original ".repeat(1_250) }, { id: `c${i}`, type: "compaction", status: "running" })
    const pending = await store.prepareArchive(history)
    assert.deepEqual(pending.rowIDs, [`u${i}`])
    history[history.length - 1] = { ...history.at(-1), status: "completed", summary: `summary ${i}` }
  }
  const writes = kv.writes.filter(({ key }) => key.includes("/rows/"))
  assert.equal(writes.length, 399)
  assert.equal(new Set(writes.map(({ key }) => key)).size, writes.length)
  const writtenBytes = writes.reduce((sum, { value }) => sum + Buffer.byteLength(value), 0)
  const storedBytes = [...kv.values].filter(([key]) => key.includes("/rows/")).reduce((sum, [, value]) => sum + Buffer.byteLength(value), 0)
  assert.equal(writtenBytes, storedBytes, "no cumulative raw-archive write amplification")
})

test("fork import copies only its branch, reserves IDs, and survives parent deletion", async () => {
  const kv = new MemoryStorage(), parent = createStore(kv, "parent"), child = createStore(kv, "child")
  const c1 = { id: "c1", type: "compaction", status: "completed", summary: "first" }
  const c2 = { id: "c2", type: "compaction", status: "completed", summary: "second" }
  const live = { id: "live", type: "assistant", content: [{ type: "tool", id: "live-call", name: "read", state: { status: "completed", input: { path: "original" }, content: [{ type: "text", text: "full output" }] } }] }
  await parent.archiveRows([{ id: "u1", type: "user", text: "first original" }, c1, { id: "u2", type: "user", text: "second original" }, c2, live, { id: "other", type: "user", text: "unrelated branch" }])
  await parent.saveCheckpoint({ id: "c1", parent: null, episode: { id: "E7", summary: "first", rowIDs: ["u1"] }, users: [{ id: "u1", text: "first original" }] })
  await parent.saveCheckpoint({ id: "c2", parent: "c1", episode: { id: "E8", summary: "second", rowIDs: ["u2"] }, users: [{ id: "u2", text: "second original" }] })
  await parent.saveCheckpoint({ id: "other-cp", parent: "c1", episode: { id: "E9", summary: "unrelated", rowIDs: ["other"] } })
  const call = await parent.getCall("live-call")
  await parent.saveCall({ id: "unreferenced", name: "read", input: { path: "no" }, result: { type: "text", value: "no" } })
  await child.inherit("parent", [c2, live])
  const memory = resolveMemory("c2", await child.chain("c2"))
  assert.deepEqual(memory.episodes.map((episode) => episode.id), ["E7", "E8"])
  assert.ok(memory.catalog.has("E7") && memory.catalog.has("E8"))
  assert.deepEqual(memory.users, [{ id: "u1", text: "first original" }, { id: "u2", text: "second original" }], "recorded user sources ride along with the copied records")
  assert.equal(memory.usersComplete, true)
  assert.equal(JSON.parse(await child.getRow("u1")).text, "first original")
  assert.equal(await child.getRow("other"), undefined)
  assert.equal(await child.getCheckpoint("other-cp"), undefined)
  assert.equal(await child.getCall("unreferenced"), undefined, "calls outside the branch are not copied")
  assert.deepEqual(await child.getCall("live-call"), call)
  assert.equal(await child.nextEpisode(), "E9", "seed from imported IDs even without an existing counter")
  const writes = kv.writes.length
  await child.inherit("parent", [c2, live])
  assert.equal(kv.writes.length, writes, "completed imports are not repeated")
  await parent.clear()
  const reloaded = createStore(kv, "child")
  assert.equal(await reloaded.hasInherited(), true)
  assert.equal(JSON.parse(await reloaded.getRow("u2")).text, "second original")
  const grandchild = createStore(kv, "grandchild")
  await grandchild.inherit("child", [c2, live])
  assert.equal(JSON.parse(await grandchild.getRow("u1")).text, "first original")
  assert.equal(await grandchild.nextEpisode(), "E10")
})

test("fork imports are retryable, serialized, and do not commit after a failed copy", async () => {
  const kv = new MemoryStorage(), parent = createStore(kv, "p"), child = createStore(kv, "c")
  const cp = { id: "cp", type: "compaction", status: "completed", summary: "summary" }
  await parent.archiveRows([{ id: "u", type: "user", text: "original" }, cp])
  await parent.saveCheckpoint({ id: "cp", parent: null, episode: { id: "E1", summary: "summary", rowIDs: ["u"] } })
  kv.fail = (key) => key === "sessions/c/rows/u"
  await assert.rejects(child.inherit("p", [cp]), /injected/)
  assert.equal(await child.hasInherited(), false)
  assert.deepEqual(writeJournal("c").ids, ["r cp"], "an inherited row is journaled once landed; a failed copy is not")
  kv.fail = () => false
  await Promise.all([child.inherit("p", [cp]), child.inherit("p", [cp])])
  assert.equal(await child.hasInherited(), true)
  assert.deepEqual(writeJournal("c").ids, ["r cp", "r u"])
  assert.equal(JSON.parse(await child.getRow("u")).text, "original")
  assert.equal(await child.nextEpisode(), "E2")
})

test("fork snapshots use ordered archive cuts, not the parent's latest checkpoint or row-ID order", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "snapshots")
  const u1 = { id: "z-first", type: "user", text: "first" }, u2 = { id: "a-next", type: "user", text: "next" }
  const c1 = { id: "c1", type: "compaction", status: "completed", summary: "first" }
  await store.prepareArchive([u1, { id: "c1", type: "compaction", status: "running" }])
  await store.prepareArchive([c1, u2, { id: "c2", type: "compaction", status: "running" }])
  const live = [{ id: "c2", type: "compaction", status: "completed", summary: "second" }]
  for (const [messageID, type, ids] of [
    ["z-first", "before", []], ["z-first", "through", ["z-first"]],
    ["c1", "before", ["z-first"]], ["c1", "through", ["z-first", "c1"]],
    ["a-next", "before", ["c1"]], ["a-next", "through", ["c1", "a-next"]],
    ["c2", "through", ["c2"]],
  ]) assert.deepEqual((await store.forkSnapshot({ messageID, type }, live)).map((row) => row.id), ids)
  await assert.rejects(store.forkSnapshot({ messageID: "unknown", type: "through" }, live), /Fork boundary/)
})

test("a staged cut's kept tail follows its span in fork snapshots and is imported with its chain", async () => {
  const kv = new MemoryStorage(), parent = createStore(kv, "parent"), child = createStore(kv, "child")
  const u1 = { id: "u1", type: "user", text: "first" }, work = { id: "call-row", type: "assistant", content: [{ type: "text", text: "the staged episode's work" }] }
  const step = { id: "kept-1", type: "assistant", content: [{ type: "text", text: "tail work" }] }, said = { id: "kept-2", type: "user", text: "said beside the staged summary" }
  const c1 = { id: "c1", type: "compaction", status: "completed", summary: "first" }
  const history = [u1, work, step, said, { ...c1, status: "running" }]
  const pending = await parent.prepareArchive(history, ["u1", "call-row"], ["kept-1", "kept-2"])
  assert.deepEqual(pending, { id: "c1", parent: null, rowIDs: ["u1", "call-row"], archived: true, kept: ["kept-1", "kept-2"] })
  assert.equal(JSON.parse(await parent.getRow("kept-2")).text, "said beside the staged summary", "archived raw at the cut")
  await assert.rejects(parent.prepareArchive(history, ["u1", "call-row"], ["kept-1"]), /Compaction boundary changed/)
  await parent.saveCheckpoint({ id: "c1", parent: null, episode: { id: "E1", summary: "first", rowIDs: ["u1", "call-row"] } })
  for (const [messageID, type, ids] of [
    ["call-row", "through", ["u1", "call-row"]],
    ["kept-1", "before", ["u1", "call-row"]], ["kept-1", "through", ["u1", "call-row", "kept-1"]],
    ["kept-2", "through", ["u1", "call-row", "kept-1", "kept-2"]],
    ["c1", "through", ["u1", "call-row", "kept-1", "kept-2", "c1"]],
  ]) assert.deepEqual((await parent.forkSnapshot({ messageID, type }, [])).map((row) => row.id), ids, `${type} ${messageID}`)
  kv.values.set("sessions/parent/pending/c1", JSON.stringify({ ...pending, kept: [7] }))
  await assert.rejects(parent.forkSnapshot({ messageID: "kept-1", type: "through" }, []), /Invalid archived fork boundary/)
  kv.values.set("sessions/parent/pending/c1", JSON.stringify(pending))

  await child.inherit("parent", [c1], [c1])
  assert.deepEqual(await child.getPending("c1"), pending, "the staging rides with the chain")
  for (const id of ["u1", "call-row", "kept-1", "kept-2"]) assert.equal(JSON.parse(await child.getRow(id)).id, id, `${id} is copied under its id`)
  assert.deepEqual(resolveMemory("c1", await child.chain("c1")).episodes.map((episode) => episode.id), ["E1"])
})

test("a kept tail's user sources ride with the staged cut and with the episode that owns them, each once in memory", () => {
  const first = { id: "u1", text: "work before the staged boundary" }, tail = { id: "u2", text: "said beside the staged summary" }
  const staged = { id: "c1", parent: null, episode: { id: "E1", summary: "first", rowIDs: ["u1"] }, users: [first, tail] }
  const owner = { id: "c2", parent: "c1", episode: { id: "E2", summary: "second", rowIDs: ["u2"] }, users: [tail] }
  assert.deepEqual(resolveMemory("c2", new Map([["c1", staged], ["c2", owner]])).users, [first, tail])
  assert.deepEqual(resolveMemory("c1", new Map([["c1", staged]])).users, [first, tail])
})

test("a hidden native checkpoint retains its original summary without fabricating raw rows", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "hidden-native")
  const pending = await store.prepareArchive([{ id: "u1", type: "user", text: "original" }, { id: "c1", type: "compaction", status: "running" }])
  const row = { id: "c1", type: "compaction", status: "completed", summary: "Unadorned native summary" }
  await store.saveCheckpoint(adoptNative(row, "E1", pending))
  const snapshot = await store.forkSnapshot({ messageID: "c1", type: "through" }, [])
  assert.equal(snapshot.at(-1).summary, row.summary)
  assert.equal(await store.getRow("c1"), undefined, "Matching metadata is not an original transcript row")
})

test("a hidden structured checkpoint is re-rendered from its record alone, the cut's findings included", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "hidden-structured")
  const working = { objective: "Ship it", constraints: [], state: ["Sealed"], next: ["Release"], references: [] }
  const note = 'Dropped at the cut: reference "E9" (not an archived episode id).'
  const pending = await store.prepareArchive([{ id: "u1", type: "user", text: "original" }, { id: "c1", type: "compaction", status: "running" }])
  const episode = { id: "E1", summary: "Title: Sealed\nNote body.", rowIDs: pending.rowIDs }
  await store.saveCheckpoint({ id: "c1", parent: pending.parent, episode, working, note })
  const snapshot = await store.forkSnapshot({ messageID: "c1", type: "through" }, [])
  assert.deepEqual(snapshot.map((row) => row.id), ["u1", "c1"], "the archived span precedes the re-rendered checkpoint")
  const state = renderWorking(working, "E1", false, "Note body.")
  assert.equal(snapshot.at(-1).summary, `${state}\n\nLast cut: ${note}`)
  assert.equal(noted(state, note), snapshot.at(-1).summary)
  assert.match(snapshot.at(-1).summary, /Conclusions of the last cut \(E1\):\nNote body\./, "the last cut's conclusions ride with the state")
})

test("the first complete original wins; conflicting rewrites are logged and rejected", async () => {
  const kv = new MemoryStorage(), reports = []
  const report = (message) => reports.push(message)
  const a = createStore(kv, "s", report), b = createStore(kv, "s", report)
  const original = { id: "call/1", name: "read", input: { path: "x", content: "i".repeat(4_000) }, result: { type: "text", value: "o".repeat(20_000) } }
  await Promise.all([a.saveCall(original), b.saveCall(original)])
  assert.equal(await a.saveCall(original), true, "an identical rewrite is idempotent")
  assert.deepEqual(await a.getCall("call/1"), original)
  assert.deepEqual(await collect(b.callPages()), [original])
  assert.equal(await a.saveCall({ ...original, name: "write" }), false)
  assert.equal(await a.saveCall({ ...original, input: { path: "other" } }), false)
  assert.equal(await a.saveCall({ ...original, result: { type: "text", value: "different original" } }), false)
  assert.equal(reports.filter((message) => message.includes("Conflicting archived tool call id")).length, 3)
  assert.deepEqual(await a.getCall("call/1"), original)
})

// A row archived whole, as before 0.35 every row with a completed call was.
const legacyRow = (id, calls = [`${id}/call`]) => ({ id, type: "assistant", content: calls.map((call) => ({
  type: "tool", id: call, name: "read", state: { status: "completed", input: { path: "src/x" }, content: [{ type: "text", text: "complete output\n".repeat(2_000) }] },
})) })
const plant = (kv, id, value) => kv.set(`sessions/s/rows/${encodeURIComponent(id)}`, typeof value === "string" ? value : JSON.stringify(value))
const scanned = (kv, id) => kv.values.get(`sessions/s/rows/${encodeURIComponent(id)}`) // what a sweep hands compactRow
const callKey = (id) => `sessions/s/calls/${encodeURIComponent(`${id}/call`)}`
const rowWrites = (kv) => kv.writes.filter((write) => write.key.startsWith("sessions/s/rows/"))

test("a legacy whole row is stripped once every one of its calls holds that output, and kept otherwise", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "s", () => {})
  const whole = legacyRow("e"), [call] = rowCalls(whole), partial = legacyRow("d", ["d/one", "d/two"])
  assert.equal(await store.compactRow("missing", undefined), "kept")
  for (const id of ["a", "b", "c", "e"]) await plant(kv, id, legacyRow(id))
  await plant(kv, "d", partial)
  await store.saveCall({ ...rowCalls(legacyRow("b"))[0], name: "write" })
  await store.saveCall(rowCalls(partial)[0])
  for (const bad of ["{not json", JSON.stringify({ id: "c/call", name: 7 })]) {
    await kv.set(callKey("c"), bad)
    assert.equal(await store.compactRow("c", scanned(kv, "c")), "kept", "an unreadable call record keeps the row whole")
  }
  kv.writes.length = 0
  assert.equal(await store.compactRow("a", scanned(kv, "a")), "kept", "without its call the row keeps the only copy of the output")
  assert.equal(await store.compactRow("b", scanned(kv, "b")), "kept", "a conflicting call keeps the row whole")
  assert.equal(await store.compactRow("d", scanned(kv, "d")), "kept", "one unarchived call keeps every output of its row")
  assert.equal(kv.writes.length, 0, "a kept row is never written")
  await store.saveCall(call)
  kv.writes.length = 0
  assert.equal(await store.compactRow("e", scanned(kv, "e")), "stripped")
  const stored = await store.getRow("e")
  assert.deepEqual(JSON.parse(stored), { ...whole, content: [{ ...whole.content[0], state: { status: "completed", input: { path: "src/x" } } }] })
  assert.equal(stored, JSON.stringify(JSON.parse(stored)), "a stripped row is stored as compact JSON")
  assert.deepEqual(kv.writes.map((write) => write.key), ["sessions/s/rows/e"], "the strip writes the row and nothing else")
  assert.equal(await store.compactRow("e", scanned(kv, "e")), "clean")
  assert.deepEqual(await store.getCall(call.id), call, "the call is untouched")
  await plant(kv, "f", { ...whole, id: "other" })
  await plant(kv, "g", "{not json")
  await plant(kv, "h", "[1]")
  await plant(kv, "i", "null")
  await plant(kv, "user", { id: "user", type: "user", text: "q" })
  kv.writes.length = 0
  for (const id of ["f", "g", "h", "i"]) assert.equal(await store.compactRow(id, scanned(kv, id)), "kept", `${id}: bad data never throws and never writes`)
  assert.equal(await store.compactRow("user", scanned(kv, "user")), "clean", "a row without a completed call has nothing to strip")
  assert.equal(await store.compactRow("e", { not: "text" }), "kept", "a row not stored as text is bad data too")
  assert.equal(kv.writes.length, 0, "kept and clean rows are never written")
})

test("a checkpoint record is parsed once per storage: a read fills the cache, a save writes through it and replaces another storage's entry, a failed save changes nothing, the record is frozen, and dropped session state reads again", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "s", () => {})
  let reads = 0
  const get = kv.get.bind(kv)
  kv.get = async (key) => { if (key.includes("/checkpoints/")) reads++; return get(key) }
  const record = (id, parent, summary) => ({ id, parent, episode: { id: "E1", summary, rowIDs: [] } })
  kv.values.set("sessions/s/checkpoints/k1", JSON.stringify(record("k1", null, "Title: First")))
  assert.deepEqual(await store.chain("k1"), new Map([["k1", record("k1", null, "Title: First")]]))
  assert.equal(reads, 1, "read from storage once")
  await store.chain("k1")
  await store.getCheckpoint("k1")
  assert.equal(reads, 1, "then from the cache")
  await store.saveCheckpoint(record("k1", null, "Title: Rewritten"))
  assert.equal(reads, 1, "a save writes through and reads nothing")
  assert.equal((await store.getCheckpoint("k1")).episode.summary, "Title: Rewritten")
  assert.equal(JSON.parse(kv.values.get("sessions/s/checkpoints/k1")).episode.summary, "Title: Rewritten", "and storage holds it")
  // Another store over the session, as another host context is: it reads what was saved, and its save is seen here.
  const other = createStore(kv, "s", () => {})
  assert.equal((await other.getCheckpoint("k1")).episode.summary, "Title: Rewritten")
  await other.saveCheckpoint(record("k1", null, "Title: Other"))
  assert.equal((await store.getCheckpoint("k1")).episode.summary, "Title: Other")
  // A failed save lands nothing and leaves the cache as storage.
  kv.fail = (key) => key.includes("/checkpoints/")
  await assert.rejects(store.saveCheckpoint(record("k1", null, "Title: Failed")))
  kv.fail = () => false
  assert.equal((await store.getCheckpoint("k1")).episode.summary, "Title: Other")
  // The cache holds the record as stored, not the caller's object.
  const saved = record("k2", "k1", "Title: Child")
  await store.saveCheckpoint(saved)
  saved.episode.summary = "Title: Mutated"
  assert.equal((await store.getCheckpoint("k2")).episode.summary, "Title: Child")
  assert.deepEqual([...(await store.chain("k2")).keys()], ["k2", "k1"], "the parent comes from the cache")
  assert.equal(reads, 1, "nothing more was read")
  // A cached record is frozen all the way down: no reader changes what the others share.
  const held = await store.getCheckpoint("k2")
  assert.ok(Object.isFrozen(held) && Object.isFrozen(held.episode) && Object.isFrozen(held.episode.rowIDs))
  assert.throws(() => { held.episode.summary = "Title: Changed" }, TypeError)
  // Another storage under the same session id is another world: each store reads and saves its own records.
  const foreign = createStore(new MemoryStorage(), "s", () => {})
  assert.equal(await foreign.getCheckpoint("k2"), undefined, "nothing of this storage answers there")
  await foreign.saveCheckpoint(record("k2", null, "Title: Elsewhere"))
  assert.equal((await store.getCheckpoint("k2")).episode.summary, "Title: Child", "a save there replaces the entry, and this storage is read again")
  assert.equal((await foreign.getCheckpoint("k2")).episode.summary, "Title: Elsewhere")
  assert.equal(reads, 2)
  dropWriteJournal("s")
  assert.equal((await store.getCheckpoint("k2")).episode.summary, "Title: Child", "read again once the session's state is dropped, and this storage's own record")
  assert.equal(reads, 3)
})

test("a session's checkpoint cache holds its records only while the session is among the ones used most recently, and a chain past the character limit is read again", async () => {
  const kv = new MemoryStorage()
  let reads = 0
  const get = kv.get.bind(kv)
  kv.get = async (key) => { if (key.includes("/checkpoints/")) reads++; return get(key) }
  const record = (id, summary) => ({ id, parent: null, episode: { id: "E1", summary, rowIDs: [] } })
  // Nine sessions save one record each: the first is the one put out of the eight kept.
  const stores = Array.from({ length: 9 }, (_, at) => createStore(kv, `recent-${at}`, () => {}))
  for (const [at, store] of stores.entries()) await store.saveCheckpoint(record("k", `Title: ${at}`))
  assert.equal(reads, 0, "a save reads nothing")
  await Promise.all(stores.slice(1).map((store) => store.getCheckpoint("k")))
  assert.equal(reads, 0, "the eight used most recently are served from their caches")
  assert.equal((await stores[0].getCheckpoint("k")).episode.summary, "Title: 0")
  assert.equal(reads, 1, "the ninth back is read again, and is then the one used most recently")
  await stores[0].getCheckpoint("k")
  assert.equal(reads, 1)
  assert.equal((await stores[1].getCheckpoint("k")).episode.summary, "Title: 1")
  assert.equal(reads, 2, "so the next oldest leaves in its turn")
  // Two records of 17 million characters each do not fit the 32 million of one session.
  const large = new MemoryStorage()
  let bigReads = 0
  const largeGet = large.get.bind(large)
  large.get = async (key) => { if (key.includes("/checkpoints/")) bigReads++; return largeGet(key) }
  const big = createStore(large, "large-chain", () => {})
  await big.saveCheckpoint(record("one", "x".repeat(17_000_000)))
  await big.saveCheckpoint(record("two", "y".repeat(17_000_000)))
  await big.getCheckpoint("two")
  assert.equal(bigReads, 0, "the latest record is held")
  await big.getCheckpoint("one")
  assert.equal(bigReads, 1, "the other was evicted and is read again")
  await big.getCheckpoint("two")
  assert.equal(bigReads, 2, "and its read put the second out in turn")
  dropWriteJournals()
  await big.getCheckpoint("one")
  assert.equal(bigReads, 3, "with every session's state dropped, nothing is held")
  assert.equal((await stores[8].getCheckpoint("k")).episode.summary, "Title: 8")
  assert.equal(reads, 3)
})

test("the write journal names every landed archive write with its kind, in write order, and never a failed one", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "s", () => {})
  dropWriteJournal("s")
  kv.fail = (key) => key.endsWith("/rows/assistant")
  await store.prepareArchive(rows())
  assert.deepEqual(writeJournal("s"), { base: 0, ids: ["r old/checkpoint", "r user/one", "c read/1", "c hosted%2", "c failed"] }, "a row's calls land before it; a failed write leaves no mark")
  kv.fail = () => false
  await plant(kv, "legacy", legacyRow("legacy"))
  await store.saveCall(rowCalls(legacyRow("legacy"))[0])
  assert.equal(await store.compactRow("legacy", scanned(kv, "legacy")), "stripped")
  assert.equal(await store.compactRow("legacy", scanned(kv, "legacy")), "clean")
  assert.deepEqual(writeJournal("s").ids.slice(5), ["c legacy/call", "s legacy"], "a saved call and a strip are journaled; a clean row is not")
  const journal = writeJournal("s")
  journal.ids = Array.from({ length: 100_000 }, (_, i) => `r u${i}`)
  await store.archiveRows([{ id: "cap", type: "user", text: "x" }])
  assert.deepEqual(journal, { base: 100_000, ids: ["r cap"] }, "past the cap, the older marks fold into the base")
  await store.clear()
  assert.deepEqual(writeJournal("s"), { base: 0, ids: [] }, "clearing a session drops its journal")
})

test("a failed read is not bad data: it throws, so a sweep stops at the row and returns to it", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "s", () => {})
  const whole = legacyRow("a")
  await plant(kv, "a", whole)
  await store.saveCall(rowCalls(whole)[0])
  const get = kv.get.bind(kv)
  let failing = () => false
  kv.get = async (key) => { if (failing(key)) throw new Error("unreadable"); return get(key) }
  const raw = scanned(kv, "a")
  failing = (key) => key.includes("/calls/")
  await assert.rejects(store.compactRow("a", raw), /unreadable/, "a call that cannot be read back leaves the cursor waiting")
  failing = (key) => key.includes("/rows/")
  await assert.rejects(store.compactRow("a", raw), /unreadable/, "as does a row that cannot be read again before the write")
  failing = () => false
  kv.fail = (key) => key.includes("/rows/")
  await assert.rejects(store.compactRow("a", raw), /injected storage failure/, "and so does a write that fails")
  assert.equal(scanned(kv, "a"), JSON.stringify(whole), "the row is exactly as it was")
})

test("a legacy row re-archived while its strip was being checked is left to the newer copy", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "s", () => {})
  const whole = legacyRow("a"), [call] = rowCalls(whole)
  await plant(kv, "a", whole)
  await store.saveCall(call)
  const get = kv.get.bind(kv)
  let reads = 0
  kv.get = async (key) => key === "sessions/s/rows/a" && ++reads === 1 ? JSON.stringify({ ...whole, again: "archived" }) : get(key)
  assert.equal(await store.compactRow("a", scanned(kv, "a")), "kept")
  assert.equal(reads, 1, "the scanned row is read once more under the lock, right before the write")
  assert.equal(rowWrites(kv).length, 1, "only the plant: nothing lands over the newer copy")
})

test("a strip in flight never lands over a newer archive of the same row", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "s", () => {})
  const whole = legacyRow("a"), [call] = rowCalls(whole)
  await plant(kv, "a", whole)
  await store.saveCall(call)
  let release, reached
  const gate = new Promise((resolve) => { release = resolve }), atGate = new Promise((resolve) => { reached = resolve })
  const get = kv.get.bind(kv)
  kv.get = async (key) => { if (key.includes("/calls/")) { reached(); await gate } return get(key) }
  const strip = store.compactRow("a", scanned(kv, "a"))
  await atGate
  const later = { type: "tool", id: "a/later", name: "read", state: { status: "completed", input: { path: "y" }, content: [{ type: "text", text: "later output" }] } }
  const newer = { ...whole, content: [...whole.content, later] }
  const archive = store.archiveRows([newer])
  release()
  assert.equal(await archive, true)
  assert.equal(await strip, "stripped", "the strip saw the very copy it had checked")
  const stored = JSON.parse(await store.getRow("a"))
  assert.deepEqual(stored.content.map((part) => part.id), ["a/call", "a/later"], "the newer archive won")
  assert.ok(stored.content.every((part) => !("content" in part.state)), "and it carries no output copy")
  assert.deepEqual(await store.getCall("a/later"), rowCalls(newer)[1])
  assert.deepEqual(await store.getCall(call.id), call, "the earlier call is intact")
})

test("a sweep compacts a session's whole rows page by page in key order and reports where it stopped", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "s", () => {}), base = "sessions/s/rows/"
  for (const id of ["a", "c", "e"]) {
    const row = legacyRow(id)
    await plant(kv, id, row)
    assert.equal(await store.saveCall(rowCalls(row)[0]), true)
  }
  for (const id of ["b", "d"]) await plant(kv, id, { id, type: "user", text: "clean" })
  kv.values.set(`${base}~%E0%A4%A`, "not json")
  kv.writes.length = 0
  assert.deepEqual(await store.sweepRows(undefined, 2), { next: `${base}b`, stripped: 1 })
  assert.deepEqual(await store.sweepRows(`${base}b`, 2), { next: `${base}d`, stripped: 1 })
  assert.deepEqual(await store.sweepRows(`${base}d`, 2), { next: undefined, stripped: 1 }, "a short final page carries no cursor")
  assert.equal(await store.sweepRows(`${base}~%E0%A4%A`, 2), null, "nothing left to sweep")
  assert.equal(kv.values.get(`${base}~%E0%A4%A`), "not json", "a key this plugin never wrote is left alone")
  assert.equal(rowWrites(kv).length, 3, "each whole row was written exactly once")
  assert.deepEqual(await store.sweepRows(undefined, 2), { next: `${base}b`, stripped: 0 }, "a converged archive strips nothing")
  assert.equal(await createStore(kv, "other").sweepRows(undefined, 2), null, "one session's sweep never sees another's rows")
  const scan = kv.scan.bind(kv)
  kv.scan = async (query) => ({ entries: [{ key: `${base}a`, value: "{}" }], next: query.after })
  await assert.rejects(store.sweepRows(`${base}a`, 2), /did not advance/)
  kv.scan = async () => ({ entries: [], next: `${base}m` })
  assert.deepEqual(await store.sweepRows(undefined, 2), { next: `${base}m`, stripped: 0 }, "an empty page with a cursor has more behind it: the sweep follows it instead of ending the archive")
  kv.scan = async () => ({ entries: [{ key: "sessions/other/rows/x", value: "{}" }] })
  await assert.rejects(store.sweepRows(undefined, 2), /Invalid storage scan entry/)
  kv.scan = scan
  await plant(kv, "a", legacyRow("a"))
  const controller = new AbortController(), get = kv.get.bind(kv), halt = () => controller.signal.aborted
  kv.get = async (key) => { if (key.includes("/calls/")) controller.abort(); return get(key) }
  assert.deepEqual(await store.sweepRows(undefined, 2, halt), { next: `${base}a`, stripped: 1 }, "an abort lets the row in flight finish and stops before the next one")
  assert.equal(await store.sweepRows(`${base}~%E0%A4%A`, 2, () => true), null)
  await plant(kv, "a", legacyRow("a"))
  assert.deepEqual(await store.sweepRows(undefined, 2, () => true), { next: `${base}a`, stripped: 1 }, "told to stop beforehand, a page still reaches and finishes its first row: a pass always advances")
  let reads = 0
  kv.get = async (key) => { reads++; return get(key) }
  assert.deepEqual(await store.sweepRows(undefined, 200), { next: undefined, stripped: 0 })
  assert.equal(reads, 0, "a row with nothing to strip costs no read: the scanned value is the row")
  await plant(kv, "a", legacyRow("a"))
  kv.get = async (key) => { if (key.includes("/calls/")) throw new Error("unreadable"); return get(key) }
  await assert.rejects(store.sweepRows(undefined, 2), /unreadable/, "a failed read stops the page and reaches the caller, whose cursor stays put")
  assert.equal(scanned(kv, "a"), JSON.stringify(legacyRow("a")), "the row is whole still")
})

test("empty tool content and bad calls do not block later calls or rows", async () => {
  const kv = new MemoryStorage(), reports = [], store = createStore(kv, "s", (message) => reports.push(message))
  const tool = (id, input, content) => ({ type: "tool", id, name: "read", state: { status: "completed", input, content } })
  const items = [
    { id: "first", type: "assistant", content: [tool("empty", {}, []), tool("bad", { value: 1n }, []), tool("later", {}, [{ type: "text", text: "still saved" }])] },
    { id: "second", type: "assistant", content: [tool("empty", { conflict: true }, [{ type: "text", text: "wrong" }]), tool("last", {}, [])] },
    { id: "after", type: "user", text: "after the bad items" },
  ]
  assert.equal(await store.archiveRows(items), false)
  assert.deepEqual((await store.getCall("empty")).result, { type: "text", value: "" })
  assert.equal((await store.getCall("later")).result.value, "still saved")
  assert.deepEqual((await store.getCall("last")).result, { type: "text", value: "" })
  assert.ok(await store.getRow("after"))
  assert.ok(reports.some((message) => message.includes("Unable to archive tool call bad")))
  assert.ok(reports.some((message) => message.includes("Conflicting archived tool call id empty")))
  assert.equal(await store.getRow("first"), undefined, "a row that cannot be encoded is not stored half way")
  assert.ok(reports.some((message) => message.includes("Unable to archive row first")))
  assert.deepEqual(JSON.parse(await store.getRow("second")), items[1], "a conflicting call keeps the row's own original")

  const refused = new MemoryStorage(), other = createStore(refused, "s")
  refused.fail = (key) => key.endsWith("/calls/empty")
  const kept = { id: "kept", type: "assistant", content: [tool("empty", {}, [{ type: "text", text: "only copy" }]), tool("fine", {}, [{ type: "text", text: "saved" }])] }
  assert.equal(await other.archiveRows([kept]), false)
  assert.deepEqual(JSON.parse(await other.getRow("kept")), kept, "a call the storage refuses leaves the row its only copy")
  assert.equal((await other.getCall("fine")).result.value, "saved")
})

test("episode IDs are monotonic under concurrent callers, isolated by session, and retryable", async () => {
  const kv = new MemoryStorage(), a = createStore(kv, "same"), b = createStore(kv, "same")
  let fail = true
  kv.fail = (key) => key.endsWith("/episode-counter") && fail
  await assert.rejects(a.nextEpisode(), /injected storage failure/)
  fail = false
  const ids = await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 ? a : b).nextEpisode()))
  assert.equal(new Set(ids).size, 30)
  assert.deepEqual(ids, Array.from({ length: 30 }, (_, i) => `E${i + 1}`))
  assert.equal(await createStore(kv, "other").nextEpisode(), "E1")
  assert.equal(await a.nextEpisode(), "E31")
})

test("write serialization spans host storage wrappers and reloaded modules", async () => {
  const kv = new MemoryStorage(), reports = []
  const wrapper = () => ({ get: kv.get.bind(kv), set: kv.set.bind(kv), remove: kv.remove.bind(kv), scan: kv.scan.bind(kv) })
  const reloaded = await import(`../src/store.ts?reload=${Date.now()}`)
  const a = createStore(wrapper(), "shared"), b = reloaded.createStore(wrapper(), "shared", (message) => reports.push(message))
  const ids = await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 ? a : b).nextEpisode()))
  assert.equal(new Set(ids).size, 30)
  const call = { id: "call", name: "read", input: {}, result: { type: "text", value: "first original" } }
  assert.deepEqual(await Promise.all([a.saveCall(call), b.saveCall({ ...call, result: { type: "text", value: "conflicting" } })]), [true, false])
  assert.equal((await b.getCall("call")).result.value, "first original")
  assert.equal(reports.length, 1)
})

test("checkpoint storage resolves only the selected branch and detects missing or cyclic chains", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "s")
  const record = (id, parent, episode) => ({ id, parent, episode: { id: episode, summary: episode, rowIDs: [id] } })
  await store.saveCheckpoint(record("c1", null, "E1"))
  await store.saveCheckpoint(record("c2", "c1", "E2"))
  await store.saveCheckpoint(record("c3", "c1", "E3"))
  assert.deepEqual(resolveMemory("c3", await store.chain("c3")).episodes.map((episode) => episode.id), ["E1", "E3"])
  await assert.rejects(store.chain("missing"), /Missing checkpoint/)
  await store.saveCheckpoint(record("loop", "loop", "E4"))
  await assert.rejects(store.chain("loop"), /Cyclic checkpoint/)
})

test("search scans all storage pages without crossing session boundaries", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "s")
  const bulk = Array.from({ length: 1_003 }, (_, i) => ({ id: `row-${String(i).padStart(4, "0")}`, type: "user", text: `content ${i}` }))
  await store.archiveRows(bulk)
  await createStore(kv, "s/other").archiveRows([{ id: "secret", type: "user", text: "other session" }])
  const archived = await store.getRows()
  assert.equal(archived.length, bulk.length)
  assert.equal(kv.scans, 3)
  assert.deepEqual(archived.map(({ id }) => id), bulk.map(({ id }) => id))
  assert.deepEqual(JSON.parse(archived.at(-1).text), bulk.at(-1))
})

test("row and call pages stream a page at a time, in key order, skipping what is unreadable", async () => {
  const kv = new MemoryStorage(), reports = [], store = createStore(kv, "s", (message) => reports.push(message))
  const scan = kv.scan.bind(kv)
  kv.scan = (options) => scan({ ...options, limit: 2 })
  await store.archiveRows(Array.from({ length: 5 }, (_, i) => ({ id: `row-${i}`, type: "user", text: `content ${i}` })))
  for (const n of [1, 2, 3]) await store.saveCall({ id: `call/${n}`, name: "read", input: {}, result: { type: "text", value: `output ${n}` } })
  kv.values.set("sessions/s/rows/bad", { not: "serialized" })
  kv.values.set("sessions/s/calls/bad", "not json")
  kv.scans = 0
  const written = kv.writes.length, rowPages = store.rowPages(), rows = []
  const page = async (pages) => { const next = await pages.next(); return next.done ? undefined : next.value }
  rows.push(...await page(rowPages))
  assert.equal(kv.scans, 1, "a page is scanned when it is asked for, not before")
  assert.deepEqual(rows.map(({ id }) => id), ["row-0"], "a page holds what one scan returned, less what is unreadable")
  rows.push(...await page(rowPages), ...await page(rowPages))
  assert.equal(await page(rowPages), undefined, "the last page ends the stream")
  assert.equal(kv.scans, 3, "no scan past the last page")
  assert.deepEqual(rows.map(({ id }) => id), ["row-0", "row-1", "row-2", "row-3", "row-4"], "key order, whatever the page size")
  assert.deepEqual(rows[3], { id: "row-3", text: JSON.stringify({ id: "row-3", type: "user", text: "content 3" }) })
  assert.deepEqual((await collect(store.callPages())).map(({ id }) => id), ["call/1", "call/2", "call/3"])
  assert.equal(reports.filter((message) => message.includes("unreadable archived row bad")).length, 1)
  assert.equal(reports.filter((message) => message.includes("unreadable archived call bad")).length, 1)
  assert.equal(kv.writes.length, written, "reading writes nothing")
})

test("exact corrupt records fail, while scans report and isolate unreadable originals", async () => {
  const kv = new MemoryStorage(), reports = [], store = createStore(kv, "s", (message) => reports.push(message))
  const good = { id: "good", name: "read", input: {}, result: { type: "text", value: "intact original" } }
  kv.values.set("sessions/s/calls/good", JSON.stringify(good))
  kv.values.set("sessions/s/calls/x", "not json")
  await assert.rejects(store.getCall("x"), /Invalid stored JSON/)
  assert.deepEqual(await collect(store.callPages()), [good])
  kv.values.set("sessions/s/calls/x", JSON.stringify({ id: "x", name: "read" }))
  await assert.rejects(store.getCall("x"), /Invalid archived call/)
  assert.deepEqual(await collect(store.callPages()), [good])
  kv.values.set("sessions/s/rows/bad", { not: "serialized" })
  kv.values.set("sessions/s/rows/good", JSON.stringify({ id: "good", type: "shell", command: "test" }))
  // The transcript render matches this prefix to show a gap instead of failing the build.
  await assert.rejects(store.getRow("bad"), /^Error: Invalid archived row: sessions\/s\/rows\/bad$/)
  assert.deepEqual((await store.getRows()).map(({ id }) => id), ["good"])
  assert.equal(reports.filter((message) => message.includes("unreadable archived call x")).length, 2)
  assert.ok(reports.some((message) => message.includes("unreadable archived row bad")))
  assert.equal(kv.writes.length, 0)
})

test("opaque prefix discovery scans matching keys without decoding unrelated payloads", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "s")
  kv.values.set("sessions/s/calls/call%2Fone", "not json")
  kv.values.set("sessions/s/calls/call%2Ftwo", "not json")
  kv.values.set("sessions/s/calls/unrelated", "not json")
  kv.values.set("sessions/s/rows/call%2Frow", "not json")
  kv.values.set("sessions/other/calls/call%2Fforeign", "not json")
  const prefixes = [], scan = kv.scan.bind(kv)
  kv.scan = async (options) => { prefixes.push(options.prefix); return scan(options) }
  assert.deepEqual((await store.matchingIDs("call/")).sort(), ["call/one", "call/row", "call/two"])
  assert.deepEqual(prefixes.sort(), ["sessions/s/calls/call%2F", "sessions/s/rows/call%2F"])
})

test("deferred compaction is durable, session-scoped, validated and removed with its session", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "s")
  const value = { checkpoint: null, after: "last-message", tokens: 25_001, threshold: 25_000 }
  assert.equal(await store.getDeferredCompaction(), undefined)
  await store.saveDeferredCompaction(value)
  assert.deepEqual(await createStore(kv, "s").getDeferredCompaction(), value)
  assert.equal(await createStore(kv, "other").getDeferredCompaction(), undefined)
  await store.clear()
  assert.equal(await store.getDeferredCompaction(), undefined)
  for (const invalid of [{}, { ...value, checkpoint: 1 }, { ...value, after: null }, { ...value, tokens: -1 }, { ...value, tokens: "25000" }]) {
    kv.values.set("sessions/s/deferred-compaction", JSON.stringify(invalid))
    await assert.rejects(store.getDeferredCompaction(), /Invalid deferred compaction/)
  }
})

test("a staged cut is durable, session-scoped, validated, replaced by a re-stage and removed with its session", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "s")
  const proposal = { checkpoint: null, evidence: [["call-1", "evidence"]], publication: { messageID: "assistant", id: "checkpoint-1" },
    handoff: { working: { next: ["Run the tests"] } }, steps: [], archiveStep: "call-1" }
  const hold = { boundary: "assistant", round: { busy: 1, idle: 2 }, at: 1_700_000_000_000, checkpoint: null, proposal }
  assert.equal(await store.getStagedCut(), undefined)
  await store.saveStagedCut(hold)
  assert.deepEqual(await createStore(kv, "s").getStagedCut(), hold, "a reload reads the staging back")
  assert.equal(await createStore(kv, "other").getStagedCut(), undefined, "one session's staging is not another's")
  const resumed = { ...hold, resumed: true }
  await store.saveStagedCut(resumed)
  assert.deepEqual(await createStore(kv, "s").getStagedCut(), resumed, "a later write replaces the record")
  await store.clearStagedCut()
  assert.equal(await store.getStagedCut(), undefined)
  assert.equal(kv.values.has("sessions/s/staged-cut"), false)
  const bare = { boundary: "assistant", round: { busy: 1 }, at: 1, checkpoint: null }
  for (const valid of [bare, { ...hold, checkpoint: "c1" }, { ...hold, proposal: { ...proposal, checkpoint: "c1", handoff: { working: { next: [] } } } }]) {
    await store.saveStagedCut(valid)
    assert.deepEqual(await store.getStagedCut(), valid)
  }
  for (const invalid of [null, [], "text", { ...hold, boundary: "" }, { ...hold, round: {} }, { ...hold, round: { busy: "1" } }, { ...hold, round: { busy: 1, idle: "2" } },
    { ...hold, at: "now" }, { ...hold, at: Infinity }, { ...hold, checkpoint: 7 }, { ...hold, proposal: null },
    { ...hold, proposal: { ...proposal, checkpoint: 1 } }, { ...hold, proposal: { ...proposal, evidence: "call-1" } }, { ...hold, proposal: { ...proposal, evidence: [["a"]] } },
    { ...hold, proposal: { ...proposal, publication: { messageID: "assistant" } } }, { ...hold, proposal: { ...proposal, handoff: { working: {} } } },
    { ...hold, proposal: { ...proposal, handoff: { working: { next: "Run the tests" } } } }, { ...hold, proposal: { ...proposal, steps: "archive" } }, { ...hold, proposal: { ...proposal, archiveStep: 1 } }]) {
    kv.values.set("sessions/s/staged-cut", JSON.stringify(invalid))
    await assert.rejects(store.getStagedCut(), /^Error: Invalid staged cut$/)
  }
  // Unreadable, or stored as something else than text: not a staging either.
  for (const raw of ["not json", "{", "", hold]) {
    kv.values.set("sessions/s/staged-cut", raw)
    await assert.rejects(createStore(kv, "s").getStagedCut(), /^Error: Invalid staged cut$/)
  }
  kv.values.set("sessions/s/staged-cut", JSON.stringify(hold))
  assert.deepEqual(await store.getStagedCut(), hold, "a valid record reads again after invalid ones")
  await store.clear()
  assert.equal(await createStore(kv, "s").getStagedCut(), undefined, "removed with its session")
})

test("the archived user sources backfill is durable, session-scoped, validated and removed with its session", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "s")
  const users = [{ id: "u1", text: "Keep it simple, KISS." }, { id: "call_q", text: "Selected option" }]
  assert.equal(await store.getUsersBackfill(), undefined)
  await store.saveUsersBackfill(users)
  assert.deepEqual(await createStore(kv, "s").getUsersBackfill(), users)
  assert.equal(kv.writes.at(-1).key, "sessions/s/users-backfill")
  assert.equal(await createStore(kv, "other").getUsersBackfill(), undefined)
  await store.clear()
  assert.equal(await store.getUsersBackfill(), undefined)
  for (const invalid of [{}, [null], [{ id: "u1" }], [{ id: 1, text: "x" }], [{ id: "u1", text: 2 }], "users"]) {
    kv.values.set("sessions/s/users-backfill", JSON.stringify(invalid))
    await assert.rejects(store.getUsersBackfill(), /Invalid archived user sources/)
  }
})

test("clear removes the whole session root, including keys written outside the store", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "s")
  await store.saveDeferredCompaction({ checkpoint: null, after: "m1", tokens: 25_001, threshold: 25_000 })
  kv.values.set("sessions/s/model", JSON.stringify({ mode: "specific" }))
  kv.values.set("sessions/s/model/warning", "stale warning")
  kv.values.set("sessions/s/unknown-future-key", "x")
  kv.values.set("sessions/other/rows/r9", "{}")
  await store.clear()
  assert.deepEqual([...kv.values.keys()], ["sessions/other/rows/r9"], "the session root is gone; other sessions survive")
})

// Graduation: episode notes outlive their session under their actual project ID.

test("graduatedNotes drops corrupt records and reads what graduate wrote", async () => {
  const kv = new MemoryStorage(), project = createProjectStore(kv, "test", () => {})
  assert.deepEqual(await project.graduatedNotes(), [])
  assert.equal(await project.graduate([{ note: "Title: Auth fix\nWork: rotated the client secret", end: 1_000 }, { note: "", end: 2_000 }], "ses_aaa"), 1, "empty notes never graduate")
  kv.values.set("projects/test/episodes/P9", "not json{")
  kv.values.set("projects/test/episodes/P10", JSON.stringify({ id: "P10", note: "valid note", session: "ses_bbb", end: 3_000 }))
  kv.values.set("projects/test/episodes/P11", JSON.stringify({ id: "P11", note: "no session", end: 3_000 }))
  const notes = await project.graduatedNotes()
  assert.deepEqual(notes.map(({ id }) => id).sort(), ["P1", "P10"], "corrupt records are skipped, valid ones kept")
})

test("graduate dedups exact text across sessions and sequences P<n> above the highest existing", async () => {
  const kv = new MemoryStorage(), project = createProjectStore(kv, "test", () => {})
  assert.equal(await project.graduate([{ note: "note one", end: 10 }, { note: "note one", end: 20 }], "ses_a"), 1, "an exact duplicate within one batch graduates once")
  assert.equal(await project.graduate([{ note: "note one", end: 30 }], "ses_b"), 0, "fork copies across sessions never graduate twice")
  assert.equal(await project.graduate([{ note: "note two", end: 40 }, { note: "note three", end: 50 }], "ses_b"), 2)
  const notes = await project.graduatedNotes()
  assert.deepEqual(notes.map(({ id, note, session }) => [id, note, session]).sort(([a], [b]) => a < b ? -1 : 1), [
    ["P1", "note one", "ses_a"],
    ["P2", "note two", "ses_b"],
    ["P3", "note three", "ses_b"],
  ])
  kv.values.set("projects/test/episodes/P40", JSON.stringify({ id: "P40", note: "planted high", session: "ses_z", end: 60 }))
  assert.equal(await project.graduate([{ note: "note four", end: 70 }], "ses_c"), 1)
  assert.ok(kv.values.has("projects/test/episodes/P41"), "numbering continues above the highest existing P<n>")
})

test("graduate keeps the 200 most recent notes and removes overflow oldest first", async () => {
  const kv = new MemoryStorage(), project = createProjectStore(kv, "test", () => {})
  const batch = Array.from({ length: 205 }, (_, index) => ({ note: `note ${index}`, end: index }))
  assert.equal(await project.graduate(batch, "ses_a"), 205)
  const notes = await project.graduatedNotes()
  assert.equal(notes.length, 200, "the cap holds")
  assert.deepEqual(notes.map(({ end }) => end).sort((a, b) => a - b), Array.from({ length: 200 }, (_, index) => index + 5), "the five oldest were removed")
})

test("graduation storage failures report and never throw", async () => {
  const kv = new MemoryStorage(), reported = []
  const project = createProjectStore(kv, "test", (message) => reported.push(message))
  kv.fail = (key) => key.startsWith("projects/test/episodes/")
  assert.equal(await project.graduate([{ note: "note", end: 1 }], "ses_a"), 0)
  assert.equal(reported.length, 1)
  assert.ok(String(reported[0]).includes("graduate session notes"))
  kv.fail = () => false
  assert.equal(await project.graduate([{ note: "note", end: 1 }], "ses_a"), 1, "the next graduation self-heals")
})

test("episodeNotes returns every committed episode's note with an end-time fallback", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "session/s")
  const checkpoint = (id, summary) => ({ id, parent: null, rowIDs: [], episode: { id, summary, rowIDs: [] } })
  await store.saveCheckpoint(checkpoint("e1", "Title: First\nWork: one"))
  await store.saveCheckpoint(checkpoint("e2", "Title: Second\nWork: two"))
  await store.saveCheckpoint({ ...checkpoint("e3", "Title: Third\nWork: three"), episode: { id: "e3", summary: "Title: Third\nWork: three", rowIDs: [], end: 4_500 } })
  await kv.set("sessions/s/checkpoints/broken", "{not json")
  const before = Date.now()
  const notes = await store.episodeNotes()
  assert.deepEqual(notes.map(({ note }) => note).sort(), ["First\nWork: one", "Second\nWork: two", "Third\nWork: three"], "the Title: prefix is consumed, as in every other note surface")
  assert.equal(notes.find(({ note }) => note.includes("Third")).end, 4_500)
  assert.ok(notes.every(({ end }) => end === 4_500 || end >= before), "a missing end falls back to now")
})

test("actual-cut episode allocation rides the pending record and survives an archive retry", async () => {
  const kv = new MemoryStorage(), store = createStore(kv, "session/s")
  const pending = await store.prepareArchive(rows())
  assert.equal(pending.parent, "old/checkpoint")
  assert.equal(await store.nextEpisode(), "E1")
  await store.pendingEpisode(pending.id, "E1")
  assert.equal((await store.getPending(pending.id)).episode, "E1")
  assert.equal((await store.prepareArchive(rows())).episode, "E1", "an idempotent retry preserves its actual-cut allocation")
  const adopted = adoptNative({ id: pending.id, type: "compaction", status: "completed", summary: "Native summary" }, "E1", await store.getPending(pending.id))
  await store.saveCheckpoint(adopted)
  assert.equal(await store.nextEpisode(), "E2", "a committed episode id is never handed out again")
  assert.equal(await store.nextEpisode(), "E3", "a new cut allocates a fresh id")
  await store.pendingEpisode("missing", "E9")
  assert.equal(await store.getPending("missing"), undefined, "recording a reservation cannot invent a pending record")
})

test("graduated IDs stay monotonic when the highest ID is pruned or its write fails", async () => {
  const kv = new MemoryStorage(), project = createProjectStore(kv, "test", () => {})
  await project.graduate(Array.from({ length: 200 }, (_, index) => ({ note: `recent ${index}`, end: 1_000 + index })), "recent")
  await project.graduate([{ note: "late graduation of very old work", end: 1 }], "old")
  assert.equal(kv.values.has("projects/test/episodes/P201"), false, "the newest ID can have the oldest timestamp and be pruned")
  await project.graduate([{ note: "fresh work", end: 5_000 }], "fresh")
  assert.equal(kv.values.has("projects/test/episodes/P202"), true, "pruning cannot recycle the old address")
  kv.fail = (key) => key === "projects/test/episodes/P203"
  await project.graduate([{ note: "failed reservation", end: 6_000 }], "failed")
  kv.fail = () => false
  await project.graduate([{ note: "after failure", end: 7_000 }], "fresh")
  assert.equal(kv.values.has("projects/test/episodes/P204"), true, "a reserved ID survives a partial failure too")
  assert.equal(kv.values.get("projects/test/episodes-revision"), "204")
})
