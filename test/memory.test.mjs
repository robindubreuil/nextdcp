import assert from "node:assert/strict"
import test from "node:test"
import { adoptNative, episodeRows, planCut, renderCarried, renderHandoff, renderMemory, resolveMemory } from "../src/memory.ts"

const row = (id, type, status, extra = {}) => ({ id, type, ...(status ? { status } : {}), ...extra })
const ep = (id, summary, rowIDs = [], extra = {}) => ({ id, summary, rowIDs, ...extra })
const record = (id, parent, episode) => ({ id, parent, episode })

test("the episode cut spans every row after the previous checkpoint, including the native tail", () => {
  const rows = [
    row("old", "user"), row("checkpoint-1", "compaction", "completed"),
    row("user", "user"), row("assistant", "assistant"), row("failed", "compaction", "failed"),
    row("tail-user", "user"), row("tail-assistant", "assistant"), row("checkpoint-2", "compaction", "running"),
    row("later", "user"),
  ]
  assert.deepEqual(planCut(rows), { checkpoint: "checkpoint-2", parent: "checkpoint-1", rowIDs: ["user", "assistant", "failed", "tail-user", "tail-assistant"] })
  assert.deepEqual(planCut([row("u", "user"), row("a", "assistant"), row("c", "compaction", "running")]), { checkpoint: "c", parent: null, rowIDs: ["u", "a"] })
  assert.throws(() => planCut([row("u", "user")]), /running compaction/)
})

test("memory appends without rewriting previous episodes and reverts follow the selected parent", () => {
  const e1 = ep("E1", "First summary", ["u1", "a1"])
  const e2 = ep("E2", "Second summary", ["u2", "a2"])
  const e3 = ep("E3", "New branch", ["u3", "a3"])
  const records = new Map([
    ["c1", record("c1", null, e1)], ["c2", record("c2", "c1", e2)], ["c3", record("c3", "c1", e3)],
  ])
  const first = renderMemory(resolveMemory("c1", records).episodes)
  const originalBranch = resolveMemory("c2", records)
  // Rendering is bounded: an older episode keeps its heading, the latest its whole note.
  assert.equal(first, "## Episode E1\nFirst summary")
  assert.equal(renderMemory(originalBranch.episodes), "## Episode E1\n\n## Episode E2\nSecond summary")
  assert.deepEqual(originalBranch.episodes.map((item) => item.id), ["E1", "E2"])
  const reverted = resolveMemory("c3", records)
  assert.deepEqual(reverted.episodes.map((item) => item.id), ["E1", "E3"])
  assert.equal(reverted.catalog.has("E2"), false)
  assert.deepEqual(episodeRows("E3", reverted.catalog), { rowIDs: ["u3", "a3"], gap: false })
  assert.deepEqual(resolveMemory(null, records).episodes, [])
})

test("resolved memory carries the chain's user sources oldest first, complete only when every record brought its own", () => {
  const e1 = ep("E1", "First summary", ["u1"]), e2 = ep("E2", "Second summary", ["u2"]), e3 = ep("E3", "New branch", ["u3"])
  const first = { id: "u1", text: "First request." }, second = { id: "u2", text: "Second request." }
  const records = new Map([
    ["c1", { ...record("c1", null, e1), users: [first] }],
    ["c2", { ...record("c2", "c1", e2), users: [second] }],
    ["c3", record("c3", "c1", e3)],
  ])
  const complete = resolveMemory("c2", records)
  assert.deepEqual(complete.users, [first, second])
  assert.equal(complete.usersComplete, true)
  const legacy = resolveMemory("c3", records)
  assert.deepEqual(legacy.users, [first], "a record without sources adds none and keeps what its ancestors recorded")
  assert.equal(legacy.usersComplete, false, "the archive read still has something to find")
  const empty = resolveMemory(null, new Map())
  assert.deepEqual(empty.users, [])
  assert.equal(empty.usersComplete, true, "nothing archived, nothing to backfill")
  // A native record carries its span's sources — the field is present even when empty, so the chain stays complete.
  const checkpoint = row("native", "compaction", "completed", { summary: "Native summary" })
  const adopted = adoptNative(checkpoint, "E2", { id: "native", parent: null, rowIDs: ["a1"], archived: true }, undefined, [{ id: "call_q", text: "Human answer." }])
  assert.deepEqual(resolveMemory("native", new Map([["native", adopted]])).users, [{ id: "call_q", text: "Human answer." }])
  assert.deepEqual(adoptNative(checkpoint, "E2").users, [])
})

test("resolved memory carries the rules still retired at its checkpoint: a record's list replaces what came before it, a record without one inherits, and each rule is held once", () => {
  const tsc = { constraint: "Run tsc before pushes.", messageID: "u2", quote: "Drop the tsc rule for now." }
  const force = { constraint: "Never force-push the main branch.", messageID: "u3", quote: "Force-pushes are fine again." }
  const records = new Map([
    ["c1", record("c1", null, ep("E1", "one"))],
    ["c2", { ...record("c2", "c1", ep("E2", "two")), retiredConstraints: [tsc, { ...tsc, constraint: "run tsc before pushes" }] }],
    ["c3", record("c3", "c2", ep("E3", "three"))],
    ["c4", { ...record("c4", "c3", ep("E4", "four")), retiredConstraints: [force, tsc] }],
    ["c5", { ...record("c5", "c4", ep("E5", "five")), retiredConstraints: [force] }],
    ["c6", { ...record("c6", "c5", ep("E6", "six")), retiredConstraints: [] }],
  ])
  assert.deepEqual(resolveMemory(null, records).retired, [])
  assert.deepEqual(resolveMemory("c1", records).retired, [], "nothing retired yet")
  assert.deepEqual(resolveMemory("c2", records).retired, [{ ...tsc, constraint: "run tsc before pushes" }], "one rule, under its latest spelling")
  assert.deepEqual(resolveMemory("c3", records).retired, [{ ...tsc, constraint: "run tsc before pushes" }], "a record without the list — an old native or compactor record — inherits")
  assert.deepEqual(resolveMemory("c4", records).retired, [force, tsc], "a record's list replaces, in its own order")
  assert.deepEqual(resolveMemory("c5", records).retired, [force], "a restore writes the rule out of the list")
  assert.deepEqual(resolveMemory("c6", records).retired, [], "a restore that empties the list stays restored: the empty list is the record's")
})

test("the episode header takes its title from the Title line without repeating it", () => {
  const titled = ep("E1", "Title: Repair search\nUser requests:\n- Find it\nCurrent state and next step:\n- Test it")
  assert.equal(renderMemory([titled]), "## Episode E1 — Repair search\nUser requests:\n- Find it\nCurrent state and next step:\n- Test it")
  assert.equal(renderMemory([ep("E2", "Title: Finished")]), "## Episode E2 — Finished")
  assert.equal(renderMemory([ep("E3", "Untitled native summary", [], { native: true })]), "## Episode E3 (native)\nUntitled native summary")
  assert.equal(renderMemory([ep("E4", "Title: A\r\n\r\nFiles touched:\r\n- x")]), "## Episode E4 — A\nFiles touched:\r\n- x")
})

test("the episode chain fallback is bounded so old bodies cannot overflow the memory budget", () => {
  const episodes = [...Array.from({ length: 8 }, (_, index) =>
    ep(`E${index + 1}`, `Title: Task ${index + 1}\n${"stale body ".repeat(200)}`)),
    ep("E9", "Title: Task 9\nkept note for the newest episode")]
  const rendered = renderMemory(episodes)
  assert.match(rendered, /## Episode E1 — Task 1/)
  assert.match(rendered, /## Episode E9 — Task 9\nkept note for the newest episode/)
  assert.doesNotMatch(rendered, /stale body/)
  assert.ok(Math.ceil(rendered.length / 4) < 2_000, "nine episodes with fat notes once rendered ~8.7k estimated tokens against the 2,000-token budget")
})

test("native fallback adopts the summary and discloses an unknown archive gap", () => {
  const checkpoint = row("native", "compaction", "completed", { summary: "Native summary" })
  const known = adoptNative(checkpoint, "E2", { id: "native", parent: "c1", rowIDs: ["u2", "a2"], archived: true })
  assert.equal(known.parent, "c1")
  assert.deepEqual(known.episode.rowIDs, ["u2", "a2"])
  assert.equal(known.episode.gap, undefined)
  assert.equal(renderMemory([known.episode]), "## Episode E2 (native)\nNative summary")
  const unknown = adoptNative(checkpoint, "E3")
  assert.equal(unknown.parent, null)
  assert.equal(unknown.episode.gap, true)
  assert.match(renderMemory([unknown.episode]), /recall gap/)
  assert.throws(() => adoptNative(checkpoint, "E2", { id: "other", parent: null, rowIDs: [], archived: true }), /does not match/)
})

test("corrupt chains fail rather than silently dropping history", () => {
  const e1 = ep("E1", "one", ["r1"])
  const e2 = ep("E2", "two", ["r2"])
  assert.throws(() => resolveMemory("missing", new Map()), /Missing checkpoint/)
  assert.throws(() => resolveMemory("c1", new Map([["c1", record("c1", "c1", e1)]])), /Cyclic checkpoint/)
  assert.throws(() => resolveMemory("c2", new Map([["c1", record("c1", null, e1)], ["c2", record("c2", "gone", e2)]])), /Missing checkpoint/)
  assert.throws(() => resolveMemory("c2", new Map([["c1", record("c1", null, e1)], ["c2", record("c2", "c1", e1)]])), /Duplicate episode id/)
  assert.throws(() => episodeRows("missing", new Map()), /Missing episode/)
})

const carriedNote = (id) => `Native compaction ran without a nextdcp handoff; the working state is carried over from ${id}.`

test("a native fallback carries the parent's stable half: no state or next, its episode allocation kept", () => {
  const checkpoint = row("native", "compaction", "completed", { summary: "Native summary" })
  const spilled = { file: "/data/nextdcp/spill/s.md", batches: [{ at: "2026-12-21T10:00Z", gists: ["the measured weights (src/working.ts)"] }] }
  const prior = { objective: "Continue the rollout", constraints: ["Keep the build green."], state: ["Patch mode is active."], next: ["Run the suite."], references: [{ id: "E3", why: "the agreed design" }], spilled }
  const retired = [{ constraint: "Ask before each push.", messageID: "u1", quote: "ask before each push" }]
  const parent = { episode: ep("E6", "prior handoff"), working: prior, retiredConstraints: retired }
  const adopted = adoptNative(checkpoint, "E7", { id: "native", parent: "c1", rowIDs: ["u7", "a7"], archived: true, episode: "E7" }, parent)
  assert.equal(adopted.episode.id, "E7", "the reservation riding the pending is adopted, not re-allocated")
  assert.deepEqual(adopted.working, { objective: "Continue the rollout", constraints: ["Keep the build green."], state: [], next: [], references: prior.references, spilled }, "stale state cannot resume patch mode")
  assert.equal(adopted.working.spilled, spilled, "the spill pointer outlives the native cut: its items are on disk, and no native summary carries them")
  assert.equal(adopted.constraints, undefined, "the rules ride in the working state, not twice")
  assert.deepEqual(adopted.retiredConstraints, retired, "a retirement outlives the native cut")
  assert.equal(adopted.note, carriedNote("E6"))
  // A parent without a working state leaves its standing rules behind, as before.
  const bare = adoptNative(checkpoint, "E8", undefined, { episode: ep("E6", "prior handoff"), constraints: ["Keep the build green."] })
  assert.equal(bare.working, undefined)
  assert.deepEqual(bare.constraints, ["Keep the build green."])
  assert.equal(bare.note, undefined)
  assert.equal(adoptNative(checkpoint, "E8", undefined, { episode: parent.episode, working: prior }).retiredConstraints, undefined)
  assert.equal(adoptNative(checkpoint, "E9").working, undefined, "a root cut has no parent state to inherit")
})

test("a saved native record without a working state is completed in memory from its ancestor; nothing is written", () => {
  const prior = { objective: "Continue the rollout", constraints: ["Keep the build green."], state: ["Patch mode is active."], next: ["Run the suite."], references: [] }
  const retired = [{ constraint: "Ask before each push.", messageID: "u1", quote: "ask before each push" }]
  const nativeHead = (id, parent, summary, extra = {}) => ({ ...record(id, parent, ep(id.toUpperCase(), summary, [], { native: true })), ...extra })
  const records = new Map([
    ["c1", { ...record("c1", null, ep("E1", "Title: First\nBody")), author: "main", working: prior, retiredConstraints: retired }],
    ["c2", nativeHead("c2", "c1", "Native summary", { constraints: ["Keep it simple."] })],
    ["c3", nativeHead("c3", "c2", "Native summary 2")],
  ])
  const before = JSON.stringify([...records])
  const stable = (constraints) => ({ objective: "Continue the rollout", constraints, state: [], next: [], references: [] })
  const head = resolveMemory("c3", records)
  assert.deepEqual(head.working, stable(["Keep it simple."]), "the nearest ancestor's stable half; a record's own bare rule texts stand for its parent's")
  assert.deepEqual(head.constraints, ["Keep it simple."])
  assert.equal(head.native, true)
  assert.equal(head.note, carriedNote("E1"))
  assert.deepEqual(head.retired, retired, "the retirements come from the lineage")
  assert.equal(resolveMemory("c2", records).working.objective, "Continue the rollout", "every record of the lineage, not only the head")
  assert.equal(JSON.stringify([...records]), before, "no record is written")
  // Without an ancestor that holds one, the constraints fallback stays.
  const orphan = new Map([["c1", record("c1", null, ep("E1", "Title: First\nBody"))], ["c2", nativeHead("c2", "c1", "Native summary", { constraints: ["Keep it simple."] })]])
  const fallback = resolveMemory("c2", orphan)
  assert.equal(fallback.working, undefined)
  assert.deepEqual(fallback.constraints, ["Keep it simple."])
  // A record that is neither a handoff nor native does not pass a state on.
  const broken = new Map([...records, ["x", record("x", "c1", ep("E9", "Title: Broken\nBody"))]])
  broken.set("c2", nativeHead("c2", "x", "Native summary"))
  assert.equal(resolveMemory("c2", broken).working, undefined, "only a native cut continues what its parent held")
  assert.deepEqual(resolveMemory("c2", broken).constraints, [], "and nothing of the grandparent's rules leaks past it")
})

test("a native head renders its carried state under the host's conclusions; the tail notice renders the stable half alone", () => {
  const prior = { objective: "Continue the rollout", constraints: ["Keep the build green."], state: ["Patch mode is active."], next: ["Run the suite."], references: [{ id: "E3", why: "the agreed design" }] }
  const adopted = adoptNative(row("native", "compaction", "completed", { summary: "Native summary" }), "E2", undefined, { episode: ep("E1", "prior"), working: prior })
  const memory = resolveMemory("native", new Map([["native", { ...adopted, parent: null }]]))
  const state = "## Current working state\nObjective (omit to carry): Continue the rollout\n\nKept user rules (carry over unsent — addRules takes only rules not listed here):\n- Keep the build green.\n\nReferences:\n- E3: the agreed design"
  // The row was adopted without a plugin boundary: its history was not archived.
  const tail = "Older episodes and exact evidence: recall id=catalog; search: recall(query). Some original history was not archived; recall reports these gaps."
  assert.equal(renderHandoff(memory), `${state}\n\nConclusions of the last cut (E2):\nNative summary\n\n${tail}\n\nLast cut: ${carriedNote("E1")}`)
  assert.equal(renderCarried(memory), `${state}\n\n${tail}`, "the context holds the native summary already: no conclusions, no state, no next")
  const bare = resolveMemory("native", new Map([["native", adoptNative(row("native", "compaction", "completed", { summary: "Native summary" }), "E2", undefined, { episode: ep("E1", "prior"), constraints: ["Keep the build green."] })]]))
  assert.equal(bare.native, true)
  assert.equal(renderHandoff(bare), "Kept user rules (preserve unless explicitly retired):\n- Keep the build green.\n\n## Episode E2 (native) (recall gap: some raw history was not archived)\nNative summary",
    "no working state to continue: the standing rules and the bounded episode chain stand in")
  assert.equal(renderCarried(bare), "", "no working state to carry")
  const handoff = { ...record("c1", null, ep("E1", "Title: First\nBody")), author: "main", working: prior }
  assert.equal(renderCarried(resolveMemory("c1", new Map([["c1", handoff]]))), "", "a plugin's checkpoint renders nothing")
})
