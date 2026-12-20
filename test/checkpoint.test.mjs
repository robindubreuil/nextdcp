import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { anchored, LANGUAGE_FAILURE } from "../src/working.ts"
import { CONCLUSIONS_REQUIRED, captureEvidence, changedEvidence, parseCheckpoint } from "../src/checkpoint.ts"
import { questionRow } from "./support/question.ts"

const working = { objective: "Ship canonical working-state edits", constraints: ["Preserve local changes."],
  state: ["Seed state"], next: ["Run tests"], references: [{ id: "E1", why: "Prior decision" }] }
const ids = new Set(["E1", "E2"])
const edit = (fields = {}) => ({ archive: "Title: Direct edit\nVerified progress.", working: fields })
/** The state an edit continues: a structured checkpoint, or only a native checkpoint's rules. */
const base = { working }
const native = { constraints: working.constraints }
/** A stored rule: the formulation the next context reads, the user's pinned words, their message. */
const stored = (rule, messageID = "") => ({ rule, quote: rule, messageID })
const standing = [stored("Preserve local changes.")]
const refusal = (kind, value, reason) => ({ kind, value, reason })
/** A rule no user message proves and no standing rule repeats: dropped, and a user instruction may be going out. */
const lost = (kind, value, reason) => ({ ...refusal(kind, value, reason), lost: true })
const UNQUOTED = "not a quote from a user message, and no standing rule matches it: send a rule in your own words as {rule, quote}"
const NOT_FOUND = "quote not found in a user message of this cut"
const OBJECTIVE_REQUIRED = /working\.objective is required because no prior working state can supply it/
const pub = { messageID: "a2", id: "checkpoint-1" }
const own = () => ({ id: pub.messageID, type: "assistant", content: [{ type: "text", text: "At a safe boundary." },
  { type: "tool", id: pub.id, name: "checkpoint_now", state: { status: "completed", input: edit(), content: [{ type: "text", text: "Requested" }] } }] })
const user = (id, text) => ({ id, type: "user", text })
const tool = () => ({ id: "a1", type: "assistant", content: [{ type: "tool", id: "call-read", name: "read", executed: false,
  state: { status: "completed", input: { time: 1, tokens: 2 }, content: [{ type: "text", text: "Original tool evidence" }] } }] })

test("minimal edits carry forward fields, replace lists, and use the latest merged state", () => {
  const first = parseCheckpoint(edit({ state: ["New verified state"], next: [] }), base, [], ids)
  assert.deepEqual(first.working, { ...working, constraints: standing, state: ["New verified state"], next: [] })
  const latest = { working: first.working }
  assert.deepEqual(parseCheckpoint(edit({ objective: "New objective" }), latest, [], ids).working, { ...first.working, objective: "New objective" })
  assert.deepEqual(parseCheckpoint({ archive: edit().archive }, latest, [], ids).working, first.working, "an archive-only edit can retain a current state")
  assert.deepEqual(parseCheckpoint(edit(null), latest, [], ids).working, first.working, "a null working field is an omission")
  const resent = parseCheckpoint(edit(first.working), latest, [], ids)
  assert.deepEqual(resent.working, first.working, "re-sending the whole state, standing rules included, changes nothing")
  assert.deepEqual(resent.refused, [])
})

test("a main author can seed a full state, but cannot apply a partial edit to an unstructured checkpoint", () => {
  assert.deepEqual(parseCheckpoint(edit(working), undefined, [user("u1", working.constraints[0])], ids).working,
    { ...working, constraints: [stored("Preserve local changes.", "u1")] })
  assert.throws(() => parseCheckpoint({ archive: edit().archive }, undefined, [], [], ids), OBJECTIVE_REQUIRED)
  assert.throws(() => parseCheckpoint(edit({ next: [] }), native, [], ids), OBJECTIVE_REQUIRED, "a native checkpoint's rules supply no objective")
  const protectedSeed = parseCheckpoint(edit({ ...working, constraints: [] }), native, [], ids)
  assert.deepEqual(protectedSeed.working.constraints, standing, "native fallback's surviving constraints remain protected")
})

test("a first seed needs only the objective; a malformed field still fails closed", () => {
  assert.deepEqual(parseCheckpoint(edit({ objective: "Ship" }), undefined, [], [], ids).working,
    { objective: "Ship", constraints: [], state: [], next: [], references: [] })
  assert.throws(() => parseCheckpoint(edit({ objective: "Ship", references: null }), undefined, [], [], ids), /references must be a list of \{id, why\} pairs/)
})

test("rejections name the defect and the repair so a model recovers in one call", () => {
  assert.throws(() => parseCheckpoint(edit({ extra: true }), base, [], ids), /unknown field extra/)
  assert.throws(() => parseCheckpoint(edit({ state: "not a list" }), base, [], ids), /state must be a string list/)
  assert.throws(() => parseCheckpoint(edit({ objective: "Ship", constraints: [], state: "not a list", next: [], references: [] }), undefined, [], [], ids), /state must be a string list/)
  assert.throws(() => parseCheckpoint({ ...edit(), summary: "extra" }, base, [], ids), /unknown summary; expect archive, working, retire/)
  assert.throws(() => parseCheckpoint({ ...edit(), retire: "no" }, base, [], ids), /retire must be an array/)
  assert.equal(parseCheckpoint({ archive: "Sanitized outcome note without a title line." }, base, [], ids).archive, "Title: Sanitized outcome note without a title line.")
})

test("conclusions are required of a main author: no note or a bare title is refused by name, a one-line note is not", () => {
  const required = /an authored edit needs archive conclusions: 'Title: <name>' first line.*re-send with archive, or send \{\} for compactor generation/
  for (const [input, label] of [
    [{ working: { state: ["Sealed"] } }, "no note"],
    [{ archive: "Title: Ship canonical working-state edits", working: { state: ["Sealed"] } }, "a bare title"],
    [{ archive: "Title: 验证修复\n \n", working: { state: ["Sealed"] } }, "a title and blank lines"],
    [{ archive: "标题：验证修复", working: { state: ["Sealed"] } }, "a bare CJK title"],
  ]) {
    assert.throws(() => parseCheckpoint(input, base, [], ids), (error) => error.message === CONCLUSIONS_REQUIRED, label)
    assert.throws(() => parseCheckpoint(input, undefined, [], ids), (error) => error.message === CONCLUSIONS_REQUIRED, `${label}, without prior state`)
  }
  // The conclusions are whatever follows the Title line; an untitled note is all conclusions.
  assert.equal(parseCheckpoint({ archive: "Race in cancel(): the flag is cleared before the await.", working: { state: ["Sealed"] } }, base, [], ids).archive,
    "Title: Race in cancel(): the flag is cleared before the await.")
  assert.deepEqual(parseCheckpoint({ archive: "Title: 验证修复\n继续验证修复结果。", working: { state: ["Sealed"] } }, base, [], ids).working.state, ["Sealed"])
})

test("a main-authored seed is refused for a note or prose not in English, whatever the archive or a native summary holds, which grants no withdrawal either", () => {
  const input = { archive: "Title: 验证修复\n继续验证修复结果。", working: { ...working, objective: "调查并修复对话层污染问题" } }
  const quote = "You may now discard my local changes."
  const archived = [{ id: "old", text: "调查并修复对话层污染问题。" }]
  for (const sources of [[], archived]) {
    const parsed = parseCheckpoint(input, native, [], ids, sources)
    assert.equal(parsed.archive, input.archive, "the note is kept as written: the flag carries the finding")
    assert.throws(() => anchored(parsed), (error) => error.message === `${LANGUAGE_FAILURE} (not in English: the note, objective)`)
  }
  const refused = parseCheckpoint({ ...input, retire: [{ constraint: working.constraints[0], quote }] }, native, [], ids, archived)
  assert.deepEqual(refused.working.constraints, standing, "the rule stays")
  assert.deepEqual(refused.refused, [refusal("retirement", working.constraints[0], NOT_FOUND)])
})

test("constraint omission is not retirement; a withdrawal needs a new-user quote for a standing rule, once", () => {
  assert.deepEqual(parseCheckpoint(edit({ constraints: ["New standing rule"] }), base, [user("u1", "New standing rule")], ids).working.constraints,
    [...standing, stored("New standing rule", "u1")])
  const quote = "You may now discard my local changes."
  const input = { ...edit({ constraints: [] }), retire: [{ constraint: working.constraints[0], quote }] }
  const parsed = parseCheckpoint(input, base, [user("new", quote)], ids)
  assert.deepEqual(parsed.working.constraints, [])
  assert.deepEqual(parsed.retiredConstraints, [{ constraint: working.constraints[0], quote, messageID: "new" }])
  for (const users of [[], [{ id: "tool", type: "assistant", text: quote }], [user("new", "Do not discard anything.")]]) {
    const refused = parseCheckpoint(input, base, users, ids)
    assert.deepEqual(refused.working.constraints, standing, "the rule stays")
    assert.deepEqual(refused.refused, [refusal("retirement", working.constraints[0], NOT_FOUND)])
  }
  const invented = parseCheckpoint({ ...input, retire: [{ ...input.retire[0], constraint: "Invented old rule" }] }, base, [user("new", quote)], ids)
  assert.deepEqual(invented.refused, [refusal("retirement", "Invented old rule", "not a current standing rule")])
  const twice = parseCheckpoint({ ...input, retire: [...input.retire, ...input.retire] }, base, [user("new", quote)], ids)
  assert.deepEqual(twice.working.constraints, [])
  assert.deepEqual(twice.refused, [refusal("retirement", working.constraints[0], "retired more than once in this handoff")])
})

test("malformed main edits fail without coercion or ignored fields; an invented reference or an unprovable retirement is refused", () => {
  for (const input of [null, [], { keep: "obsolete API" }, { ...edit(), extra: true }, edit({ state: "not a list" }), edit({ state: [""] }),
    edit({ extra: true }), { ...edit(), retire: null }, { archive: 7, working: {} },
  ]) assert.throws(() => parseCheckpoint(input, base, [], ids), /Invalid checkpoint edit schema|invalid handoff schema/)
  const invented = parseCheckpoint(edit({ references: [{ id: "E999", why: "Invented" }] }), base, [], ids)
  assert.deepEqual(invented.working.references, [])
  assert.deepEqual(invented.refused, [refusal("reference", "E999", "not an archived episode id")])
  const spoof = parseCheckpoint({ ...edit(), retire: [{ constraint: working.constraints[0], quote: "yes", messageID: "spoof" }] }, base, [], ids)
  assert.deepEqual(spoof.working.constraints, standing)
  assert.deepEqual(spoof.refused, [refusal("retirement", working.constraints[0], NOT_FOUND)])
})

test("semantic fences ignore billing, reasoning, timing and non-evidence controls", () => {
  const rows = [user("u1", "Request"), tool()]
  const before = captureEvidence(rows)
  const after = structuredClone(rows)
  after[0].time = { created: 3 }
  after[0].metadata = { request: "transport-only" }
  after[1].tokens = { input: 50_000, output: 100 }
  after[1].cost = 12
  after[1].time = { created: 4, completed: 8 }
  after[1].content[0].time = { start: 5, end: 9 }
  after[1].content[0].state.metadata = { title: "transport" }
  after[1].content.push({ type: "reasoning", text: "Not retained evidence" })
  after.push({ id: "idle", type: "idle" }, { id: "failed", type: "compaction", status: "failed" }, own(), { id: "cut", type: "compaction", status: "running" })
  assert.equal(changedEvidence(before, after, pub, true), undefined)
})

test("semantic fences detect new, changed, removed, duplicated and reordered evidence", () => {
  const rows = [user("u1", "Request"), tool()], before = captureEvidence(rows)
  for (const mutate of [
    (rows) => rows.push(user("u2", "Late constraint")),
    (rows) => { rows[0].text = "Changed request" },
    (rows) => { rows[1].content[0].state.content[0].text = "Changed result" },
    (rows) => { rows[1].content[0].state.input.time++ },
    (rows) => { rows[1].content[0].state.input.tokens++ },
    (rows) => { rows[1].content[0].state.status = "error" },
    (rows) => { rows[0].files = [{ uri: "data:image/png;base64,changed" }] },
    (rows) => rows.shift(), (rows) => rows.reverse(), (rows) => rows.push(structuredClone(rows[0])),
  ]) {
    const changed = structuredClone(rows)
    mutate(changed)
    assert.match(changedEvidence(before, [...changed, own()], pub), /evidence changed/)
  }
})

test("only the proposal's sole publication is excluded, and it must succeed before commit", () => {
  const before = captureEvidence([user("u1", "Request")])
  assert.match(changedEvidence(before, [user("u1", "Request")], pub), /only tool/)
  const row = own()
  row.content.push({ type: "tool", id: "other", name: "read", state: { status: "completed", input: {} } })
  assert.match(changedEvidence(before, [user("u1", "Request"), row], pub), /only tool/)
  const pending = own()
  pending.content[1].state.status = "running"
  assert.equal(changedEvidence(before, [user("u1", "Request"), pending], pub), undefined, "admission may see its own running tool")
  assert.match(changedEvidence(before, [user("u1", "Request"), pending], pub, true), /did not complete/)
  assert.match(changedEvidence(before, [user("u1", "Request"), own(), own()], pub, true), /only tool/)
  const checkpoint = { id: "cp", type: "compaction", status: "completed", summary: "Current state", metadata: { recent: "Native tail" } }
  const changed = structuredClone(checkpoint)
  changed.metadata.recent = "Changed native tail"
  assert.match(changedEvidence(captureEvidence([checkpoint]), [changed, own()], pub), /evidence changed/)
})

test("direct edits cannot promote host rules or assistant plans into protected user constraints", () => {
  const constraint = "Never start a subagent."
  const input = edit({ constraints: [constraint] })
  for (const users of [[], [user("u", "Review this code.")], [{ id: "s", type: "system", text: constraint }]]) {
    const refused = parseCheckpoint(input, base, users, ids)
    assert.deepEqual(refused.working.constraints, standing, "a refused rule leaves the standing ones unchanged")
    assert.deepEqual(refused.refused, [lost("constraint", constraint, UNQUOTED)])
  }
  assert.deepEqual(parseCheckpoint(input, base, [user("u", constraint)], ids).working.constraints, [...standing, stored(constraint, "u")])
  assert.deepEqual(parseCheckpoint(edit({ constraints: [] }), base, [], ids).working.constraints, standing,
    "legacy and already-validated rules are not silently discarded")
})

test("an explicit user correction can remove a misattributed legacy rule without dropping other instructions", () => {
  const mistaken = "Use the elevation helper for administrator tasks."
  const previous = { working: { ...working, constraints: [...working.constraints, mistaken] } }
  const quote = "That elevation rule came from AGENTS.md, not me; remove it from my remembered constraints."
  const input = { ...edit(), retire: [{ constraint: mistaken, quote }] }
  const result = parseCheckpoint(input, previous, [user("correction", quote)], ids)
  assert.deepEqual(result.working.constraints, standing)
  assert.deepEqual(result.retiredConstraints, [{ constraint: mistaken, quote, messageID: "correction" }])
  assert.deepEqual(parseCheckpoint(input, previous, [{ id: "tool", type: "assistant", text: quote }], ids).refused,
    [refusal("retirement", mistaken, NOT_FOUND)])
})

test("direct edits share question-answer proof for new constraints and retirement", () => {
  const quote = "don't hesitate to search for insights online whenever useful."
  const correction = "You may now discard my local changes."
  const rows = [questionRow([[quote], [correction]])]
  const input = { ...edit({ constraints: [quote] }), retire: [{ constraint: working.constraints[0], quote: correction }] }
  const result = parseCheckpoint(input, base, rows, ids)
  assert.deepEqual(result.working.constraints, [stored(quote, "call_question")])
  assert.deepEqual(result.retiredConstraints, [{ constraint: working.constraints[0], quote: correction, messageID: "call_question" }])
  const seed = parseCheckpoint(edit({ ...working, constraints: [quote] }), undefined, rows, ids)
  assert.deepEqual(seed.working.constraints, [stored(quote, "call_question")])
  rows[0].content[0].name = "read"
  assert.deepEqual(parseCheckpoint(input, base, rows, ids).refused, [refusal("retirement", working.constraints[0], NOT_FOUND), lost("constraint", quote, UNQUOTED)])
})

test("a main edit's quote is a locator pinned to the exact user span", () => {
  const span = "Keep the \u201cplugin\u201d safe."
  const parsed = parseCheckpoint(edit({ constraints: ['Keep the "plugin" safe.'] }), base, [user("u1", `Note: ${span}`)], ids)
  assert.deepEqual(parsed.working.constraints, [...standing, stored(span, "u1")])
})

test("a main edit's rule may quote an archived user source, pinned to its sentence; a retirement may not", () => {
  const rule = "8000rpm seems safer as a target to handle."
  const archived = [{ id: "old", text: `I looked at the numbers. ${rule}` }]
  const input = edit({ constraints: ["8000rpm safer target"] })
  assert.deepEqual(parseCheckpoint(input, base, [user("u", "Continue.")], ids, archived).working.constraints, [...standing, stored(rule, "old")])
  assert.deepEqual(parseCheckpoint(input, base, [], ids).refused, [lost("constraint", "8000rpm safer target", UNQUOTED)], "without the archive the same quote is refused")
  const retirement = { ...edit(), retire: [{ constraint: working.constraints[0], quote: rule }] }
  assert.deepEqual(parseCheckpoint(retirement, base, [], ids, archived).refused, [refusal("retirement", working.constraints[0], NOT_FOUND)])
})

test("semantic fences include structured human answers, even if the rendered question result is unchanged", () => {
  const rows = [user("u1", "Request"), questionRow([["One", "Two"], ["Three"]])]
  const before = captureEvidence(rows)
  for (const mutate of [
    (part) => { part.state.metadata.answers[0][0] = "Changed answer" },
    (part) => { part.state.metadata.answers[0].push("Another answer") },
    (part) => { part.state.metadata.answers = [["One"], ["Two", "Three"]] },
    (part) => { delete part.state.metadata.answers },
  ]) {
    const changed = structuredClone(rows)
    mutate(changed[1].content[0])
    assert.match(changedEvidence(before, [...changed, own()], pub), /evidence changed/)
  }
  const bookkeeping = structuredClone(rows)
  bookkeeping[1].content[0].state.metadata.title = "UI-only title"
  assert.equal(changedEvidence(before, [...bookkeeping, own()], pub), undefined)
})

// Structural replicas of 16 checkpoint_now payloads captured from a GLM session
// on 0.17.0 (debug bundle ses_e0108e5bbffeCpNFu6FvJyRb8N): keys, list lengths and
// Title-line presence preserved, all prose replaced. Each entry pins the exact
// outcome without a prior state (fresh) and on a structured checkpoint, so the
// admitted shapes stay admitted. Since conclusions became required, the one
// note-less edit (row 511) is refused by name like any other; every note-bearing
// shape parses as it did.
const fixtures = JSON.parse(readFileSync(new URL("./fixtures/glm-0.17.0-checkpoint-inputs.json", import.meta.url), "utf8"))

test("captured GLM checkpoint payloads keep their exact outcomes fresh and on a structured checkpoint", () => {
  const previous = { working: { objective: "o", constraints: ["c"], state: ["s"], next: ["n"], references: [] } }
  const users = [{ id: "u1", type: "user", text: fixtures.flatMap((fixture) => fixture.input.working?.constraints ?? []).join("\n") }]
  for (const fixture of fixtures) {
    for (const label of ["fresh", "structured"]) {
      if (fixture[label] === "generation") {
        assert.deepEqual(fixture.input, {}, `row ${fixture.row}: empty input routes to compactor generation`)
        continue
      }
      try {
        parseCheckpoint(fixture.input, label === "structured" ? previous : undefined, users, ids)
        assert.equal(fixture[label], "ok", `row ${fixture.row} ${label} parsed but a rejection was expected`)
      } catch (error) {
        assert.equal(error.message, fixture[label], `row ${fixture.row} ${label}`)
      }
    }
  }
})
