import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import { anchored, LANGUAGE_FAILURE } from "../src/working.ts"
import { CONCLUSIONS_REQUIRED, CONCLUSIONS_REPAIR, captureEvidence, changedEvidence, decodeLists, dropBlankStrays, parseCheckpoint, placeWorking, stagedStep, stepFailure } from "../src/checkpoint.ts"
import { WHY } from "../src/outcome.ts"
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
/** The author's refusal carries its repair; parseHandoff alone throws it bare (working.test.mjs). */
// The repair names the resend itself, so no tail says "whole again": that tail sent the same edit back (0.59.0).
const OBJECTIVE_REQUIRED = /working\.objective is required because no prior working state can supply it: add working\.objective to this edit and send it again — the user's goal in one sentence; or send \{\} for compactor generation$/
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
  // Matched on the message: a regexp form reads String(error), which opens with "Error: ".
  assert.throws(() => parseCheckpoint(edit({ extra: true }), base, [], ids),
    (error) => error.message === "Invalid checkpoint edit schema: unknown field extra; working takes objective, replyLanguage, addRules (alias constraints), lanes, state, next, references")
  assert.throws(() => parseCheckpoint(edit({ state: "not a list" }), base, [], ids), /state must be a string list/)
  assert.throws(() => parseCheckpoint(edit({ objective: "Ship", constraints: [], state: "not a list", next: [], references: [] }), undefined, [], [], ids), /state must be a string list/)
  assert.throws(() => parseCheckpoint({ ...edit(), summary: "extra" }, base, [], ids), /unknown summary; expect archive, working, retire/)
  assert.throws(() => parseCheckpoint({ ...edit(), retire: "no" }, base, [], ids), /retire must be an array/)
  assert.equal(parseCheckpoint({ archive: "Sanitized outcome note without a title line." }, base, [], ids).archive, "Title: Sanitized outcome note without a title line.")
})

test("a stray key refuses the whole edit by name: its place, and where or how it was meant", () => {
  const refuses = (input, problem) => assert.throws(() => parseCheckpoint(input, base, [], ids),
    (error) => error.message === `Invalid checkpoint edit schema: ${problem}`, problem)
  // The tool's schema is open for this (prompts.test.mjs): closed, the host deleted a stray key unnamed.
  refuses({ archive: edit().archive, state: ["Misplaced"] }, "state is a working field: send it under working")
  refuses(edit({ ...working, archive: edit().archive }), "archive is a root key: send it beside working, not under it")
  refuses(edit({ ...working, retire: [] }), "retire is a root key: send it beside working, not under it")
  refuses(edit({ ...working, spilled: { file: "spill.md", batches: [] } }), "working.spilled is the tool's own, carried from the base: send the edit without it")
  refuses(edit({ ...working, lanes: [{ lane: "review", status: "done", progres: "half" }] }), "working.lanes[0]: unknown progres; expect lane, status, doneWhen, evidence")
  refuses(edit({ ...working, constraints: [{ rule: "A rule.", quote: "Preserve local changes.", replacs: ["old"] }] }), "constraints[0]: unknown replacs")
  refuses(edit({ ...working, references: [{ id: "E1", why: "Prior decision", becaus: "again" }] }), "references[0]: unknown becaus")
  // Everything it names is said at once, and the same entries without the stray key are admitted.
  refuses({ archive: edit().archive, objective: "Ship", lanes: [], summary: "x" }, "objective is a working field: send it under working; lanes is a working field: send it under working; unknown summary; expect archive, working, retire")
  const whole = edit({ ...working, lanes: [{ lane: "review", status: "done", doneWhen: "agreed", evidence: "E12" }],
    constraints: [{ rule: "A rule.", quote: "Preserve local changes.", replaces: [] }], references: [{ id: "E1", why: "Prior decision" }] })
  assert.deepEqual(parseCheckpoint(whole, base, [], ids).working.lanes, [{ lane: "review", status: "done", evidence: "E12" }], "admitted; a done lane reads its evidence alone")
  assert.deepEqual(parseCheckpoint({ ...edit(), retire: [] }, base, [], ids).working, { ...working, constraints: standing })
})

test("a root key near its name is read as it, and under working too, each read reported; a value that is not the key's own shape, a misplaced field or an unknown key still refuses by name", () => {
  const note = edit().archive
  const read = parseCheckpoint({ archiv: note, workin: { stte: ["Sealed"] } }, base, [], ids)
  assert.deepEqual(read.readAs, [["archiv", "archive"], ["workin", "working"], ["stte", "state"]], "the root first, then the working object, each in the order sent")
  assert.equal(read.archive, note)
  assert.deepEqual(read.working.state, ["Sealed"])
  assert.deepEqual(parseCheckpoint({ archive: note, retir: [{ constraint: "Preserve local changes.", quote: "Preserve local changes." }] }, base, [], ids).readAs, [["retir", "retire"]])
  assert.equal(parseCheckpoint(edit(), base, [], ids).readAs, undefined, "nothing read, nothing reported")
  const refuses = (input, problem) => assert.throws(() => parseCheckpoint(input, base, [], ids),
    (error) => error.message === `Invalid checkpoint edit schema: ${problem}`, problem)
  refuses({ archive: note, retir: "x" }, "unknown retir; expect archive, working, retire")
  refuses({ archive: note, retiredConstraints: [] }, "unknown retiredConstraints; expect archive, working, retire")
  refuses({ archive: note, state: ["Misplaced"] }, "state is a working field: send it under working")
  refuses({ archive: note, summary: "x" }, "unknown summary; expect archive, working, retire")
})

test("a working field sent at the root is placed under working and reported; one that working holds stays at the root, for the refusal that names both places", () => {
  const note = edit().archive, rule = "Never force-push the main branch."
  // The runtime places on the raw input, before the parse: a missing or null working is created.
  const placed = placeWorking({ archive: note, state: ["Placed"], next: [] })
  assert.deepEqual(placed, { input: { archive: note, working: { state: ["Placed"], next: [] } }, readAs: [["state", "working.state"], ["next", "working.next"]] })
  assert.deepEqual(placeWorking({ archive: note, working: null, next: ["Run"] }).input, { archive: note, working: { next: ["Run"] } })
  assert.deepEqual(placeWorking({ archive: note, working: { objective: "Ship" }, addRules: [rule] }).readAs, [["addRules", "working.addRules"]])
  assert.deepEqual(placeWorking({ archive: note, working: { objective: "Ship" }, constraints: [rule] }).readAs, [["constraints", "working.constraints"]], "under the alias as under the name")
  const twice = { ...edit({ state: ["Held"] }), state: ["Twice"] }
  assert.equal(placeWorking(twice).input, twice, "a field working already holds is not moved")
  assert.equal(placeWorking({ ...edit(working), constraints: [], addRules: [rule] }).readAs, undefined, "nor the rules under the name working holds")
  assert.equal(placeWorking({ ...edit(), working: "text", state: ["x"] }).readAs, undefined, "nor over a working that is no object")
  assert.deepEqual(parseCheckpoint(placed.input, base, [], ids).working.state, ["Placed"], "placed, the edit parses as if sent right")
  const twiceSent = "is sent at the root and under working: send it once, under working"
  for (const [input, problem] of [[twice, `state ${twiceSent}`], [{ ...edit(working), addRules: [rule] }, `addRules ${twiceSent}`],
    [{ ...edit(), working: "text", state: ["x"] }, "state is a working field: send it under working; working must be an object"]]) {
    assert.throws(() => parseCheckpoint(input, base, [], ids), (error) => error.message === `Invalid checkpoint edit schema: ${problem}`, problem)
  }
})

test("an unknown key that says nothing is dropped at every level of an edit and named; one with a value still refuses the whole edit", () => {
  const note = edit().archive, rule = "Never force-push the main branch."
  const sent = { archive: note, summary: null, working: { ...working, lannes: [], lanes: [{ lane: "review", status: "done", evidence: "E12", determined: [] }],
    constraints: [{ rule, quote: rule, replacs: null }], references: [...working.references, { id: "E2", why: "More", becaus: " " }] },
    retire: [{ constraint: "Never push.", quote: "some user words", mesageID: null }] }
  const swept = dropBlankStrays(sent)
  assert.deepEqual(swept.dropped, ["summary", "retire[0].mesageID", "working.lannes", "working.constraints[0].replacs", "working.references[1].becaus", "working.lanes[0].determined"]
    .map((place) => refusal("key", place, WHY.blank)), "the root, then working: each its own keys, then its entries")
  assert.deepEqual(swept.input, { archive: note, working: { objective: working.objective, state: working.state, next: working.next,
    lanes: [{ lane: "review", status: "done", evidence: "E12" }], constraints: [{ rule, quote: rule }], references: [...working.references, { id: "E2", why: "More" }] },
    retire: [{ constraint: "Never push.", quote: "some user words" }] })
  const parsed = parseCheckpoint(swept.input, base, [user("u1", rule)], ids)
  assert.deepEqual([parsed.working.lanes, parsed.working.constraints, parsed.working.references],
    [[{ lane: "review", status: "done", evidence: "E12" }], [...standing, stored(rule, "u1")], [...working.references, { id: "E2", why: "More" }]], "the edit is admitted without them")
  assert.deepEqual(parsed.refused.filter((item) => item.kind !== "retirement"), [], "what the sweep dropped is the caller's to name: the runtime's report")
  assert.deepEqual(dropBlankStrays(edit()).dropped, [], "nothing that says nothing, nothing dropped")
  assert.deepEqual(dropBlankStrays({ ...edit(), retire: null }), { input: { ...edit(), retire: null }, dropped: [] }, "a known key is no stray: a null retire is the parse's to refuse")
  assert.throws(() => parseCheckpoint({ ...swept.input, working: { ...swept.input.working, lannes: [{ lane: "review" }] } }, base, [user("u1", rule)], ids),
    (error) => error.message === "Invalid checkpoint edit schema: unknown field lannes; working takes objective, replyLanguage, addRules (alias constraints), lanes, state, next, references",
    "a stray with a value is lost on admission, so the edit is refused")
})

test("a list field sent as the JSON text of its list is read as the list — at the root, under working and in retire — each read named with its count; a text that is no list's stays as sent for the refusal", () => {
  const note = edit().archive
  const sent = { archive: note, retire: "[]", next: '["Run tests"]', working: { state: '["Sealed"]', lanes: "[]" } }
  const decoded = decodeLists(sent)
  assert.deepEqual(decoded.input, { archive: note, retire: [], next: ["Run tests"], working: { state: ["Sealed"], lanes: [] } })
  assert.deepEqual(decoded.reads, ["retire (0)", "next (1)", "state (1)", "lanes (0)"], "the root first, then working, each in the order sent")
  assert.equal(sent.next, '["Run tests"]', "the input sent is not written over")
  const { input } = placeWorking(dropBlankStrays(decoded.input).input)
  assert.deepEqual(parseCheckpoint(input, base, [], ids).working, { ...working, constraints: standing, state: ["Sealed"], next: ["Run tests"] }, "decoded, the edit parses as if sent right")
  // Decoded first, a blank stray inside a decoded lane is swept as an array's would be, not refused as an unknown key.
  const swept = dropBlankStrays(decodeLists({ archive: note, working: { lanes: '[{"lane":"review","status":"done","evidence":"E12","progres":""}]' } }).input)
  assert.deepEqual(swept.dropped, [refusal("key", "working.lanes[0].progres", WHY.blank)])
  assert.deepEqual(parseCheckpoint(swept.input, base, [], ids).working.lanes, [{ lane: "review", status: "done", evidence: "E12" }])
  // Never the archive, which is prose; the objective and the reply language are no lists; a blank is not a list's text.
  const stays = { archive: '["a note"]', working: { objective: '"Ship"', replyLanguage: '"fr"', state: '"one"', next: "{", references: "" } }
  assert.equal(decodeLists(stays).input, stays, "nothing decoded: the same object, for the named refusals")
  assert.deepEqual(decodeLists(stays).reads, [])
  assert.deepEqual(decodeLists({}), { input: {}, reads: [] })
  assert.equal(decodeLists({ archive: note, working: "text", state: '["x"]' }).input.working, "text", "a working that is no object is the refusal's to name")
})

test("a lane entry says its status by name: one left out, or one no table knows, is refused at its place; a misspelled key is named first, a synonym reads, a bare name stays pending", () => {
  const entry = (lane) => edit({ ...working, lanes: [{ lane: "review", ...lane }] })
  for (const [lane, problem] of [[{}, "status is missing"], [{ doneWhen: "agreed" }, "status is missing"], [{ status: null }, "status null is no status"],
    [{ status: " " }, 'status " " is no status'], [{ status: "archived" }, 'status "archived" is no status']]) {
    assert.throws(() => parseCheckpoint(entry(lane), base, [], ids),
      (error) => error.message === `Invalid checkpoint edit schema: working.lanes[0]: ${problem}; expect pending, active or done`, JSON.stringify(lane))
  }
  // A key near a lane's field is read as it and reported, as ever — the reason the host asks only for the name.
  const read = parseCheckpoint(entry({ staus: "done" }), base, [], ids)
  assert.deepEqual(read.working.lanes, [{ lane: "review", status: "done" }])
  assert.match(JSON.stringify(read.readAs), /^\[\["lanes\[0\]\.staus","status"\]\]$/)
  assert.deepEqual(parseCheckpoint(edit({ ...working, lanes: [{ lane: "review", status: "Completed", evidence: "E12" }, "polish"] }), base, [], ids).working.lanes,
    [{ lane: "review", status: "done", evidence: "E12" }, { lane: "polish", status: "pending" }])
})

test("a note written with a literal \\n and no line break of its own is read with line breaks, and the read is reported; a note with a line break of its own is kept as written", () => {
  const state = { working: { state: ["Sealed"] } }
  const read = parseCheckpoint({ archive: "Title: Literal breaks\\nConcluded: the sweep drops a blank stray.", ...state }, base, [], ids)
  assert.equal(read.archive, "Title: Literal breaks\nConcluded: the sweep drops a blank stray.")
  assert.deepEqual(read.readAs, [["\\n in the archive", "line breaks"]])
  const mixed = "Title: Mixed\\nSecond\\nThird\nA real break.", kept = parseCheckpoint({ archive: mixed, ...state }, base, [], ids)
  assert.deepEqual([kept.archive, kept.readAs], [mixed, undefined])
})

test("conclusions are required of a main author: no note or a bare title is refused by name, a one-line note is not", () => {
  const required = /an authored edit needs archive conclusions: 'Title: <name>' first line.*re-send with archive, or send \{\} for compactor generation/
  for (const [input, label] of [
    [{ working: { state: ["Sealed"] } }, "no note"],
    [{ archive: "Title: Ship canonical working-state edits", working: { state: ["Sealed"] } }, "a bare title"],
    [{ archive: "Title: 验证修复\n \n", working: { state: ["Sealed"] } }, "a title and blank lines"],
    [{ archive: "标题：验证修复", working: { state: ["Sealed"] } }, "a bare CJK title"],
  ]) {
    assert.throws(() => parseCheckpoint(input, base, [], ids), (error) => error.message === CONCLUSIONS_REQUIRED + CONCLUSIONS_REPAIR, label)
    assert.throws(() => parseCheckpoint(input, undefined, [], ids), (error) => error.message === CONCLUSIONS_REQUIRED + CONCLUSIONS_REPAIR, `${label}, without prior state`)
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

test("an edit sends its rules as addRules, the alias still reads, and either name at the root is the field misplaced", () => {
  const rule = "Never force-push the main branch.", users = [user("u1", rule)], kept = [...standing, stored(rule, "u1")]
  const added = parseCheckpoint(edit({ addRules: [{ rule, quote: rule }] }), base, users, ids)
  assert.deepEqual([added.working.constraints, added.refused], [kept, []])
  assert.deepEqual(parseCheckpoint(edit({ constraints: [{ rule, quote: rule }] }), base, users, ids).working.constraints, kept, "the record's name reads as the alias")
  assert.deepEqual(parseCheckpoint(edit({ addRules: [rule] }), base, users, ids).working.constraints, kept, "the user's own words, as a bare string")
  for (const name of ["addRules", "constraints"]) {
    assert.throws(() => parseCheckpoint({ ...edit(), [name]: [] }, base, [], ids),
      (error) => error.message === `Invalid checkpoint edit schema: ${name} is a working field: send it under working`)
  }
  assert.throws(() => parseCheckpoint(edit({ addRules: "not a list" }), base, [], ids), (error) => error.message === "Invalid checkpoint edit schema: addRules must be a list of rules {rule, quote?, replaces?, messageID?, sources?} or user quotes", "named as its author wrote it")
})

test("malformed main edits fail without coercion or ignored fields; an invented reference or an unprovable retirement is refused", () => {
  for (const input of [null, [], { keep: "obsolete API" }, { ...edit(), extra: true }, edit({ state: "not a list" }), edit({ state: [""] }),
    edit({ extra: true }), { ...edit(), retire: null }, { archive: 7, working: {} },
  ]) assert.throws(() => parseCheckpoint(input, base, [], ids), /Invalid checkpoint edit schema: /, JSON.stringify(input))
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
  assert.equal(changedEvidence(before, after, pub), undefined)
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

test("a step beside file edits is admitted and recorded; anything else beside the checkpoint is refused at staging, naming the call", () => {
  const call = { type: "tool", id: "edit-1", name: "edit", state: { status: "running", input: { path: "src/a.ts", oldString: "before", newString: "after" } } }
  const completed = { ...call, state: { ...call.state, status: "completed", content: [{ type: "text", text: "Applied" }] } }
  const beside = (...parts) => ({ ...own(), content: [...parts, ...own().content] })
  const hash = (input) => createHash("sha256").update(JSON.stringify(input)).digest("hex")
  const write = { type: "tool", id: "write-1", name: "write", state: { status: "pending", input: { path: "notes.md", content: "Kept" } } }
  assert.deepEqual(stagedStep([user("u1", "Request"), beside(call, write)], pub), { step: { messageID: "a2", id: "checkpoint-1", siblings: [
    { id: "edit-1", name: "edit", input: hash(call.state.input) }, { id: "write-1", name: "write", input: hash(write.state.input) }] } },
    "a running edit and a pending write are recorded by id, name and the input as stored")
  assert.deepEqual(stagedStep([beside({ type: "text", text: "Editing first" })], pub).step.siblings, [], "text and reasoning beside it are not calls")
  for (const [part, reason] of [
    [{ type: "tool", id: "sh", name: "bash", state: { status: "completed", input: { command: "ls" } } }, /^the bash beside it is not a file edit or write; send the checkpoint again as the only call of a step\.$/],
    [{ type: "tool", id: "rd", name: "read", state: { status: "completed", input: { path: "a.ts" } } }, /^the read beside it is not a file edit or write/],
    [{ ...call, state: { status: "running", input: '{"path":"src/a.ts"}' } }, /^the edit beside it is still streaming/, "a streaming part holds its input as text: refused, never hashed"],
    [{ ...call, state: { status: "completed", input: { filePath: "a.ts" } } }, /^the edit beside it is not a file edit or write/, "an edit without the built-in keys is another tool"],
    [{ ...completed, state: { ...completed.state, status: "error" } }, /^the edit beside it failed/],
    [{ ...own().content[1], id: "checkpoint-2" }, /^another checkpoint call shares this step/],
  ]) {
    const refused = stagedStep([user("u1", "Request"), beside(part)], pub)
    assert.deepEqual(Object.keys(refused), ["reason"], String(reason))
    assert.match(refused.reason, reason)
  }
  assert.deepEqual(stagedStep([user("u1", "Request")], pub), { reason: "its step is not in the transcript yet." })
  assert.deepEqual(stagedStep([own(), own()], pub), { reason: "its step is duplicated in the transcript." })
  const renamed = own()
  renamed.content[1].id = "other"
  assert.deepEqual(stagedStep([renamed], pub), { reason: "its publication could not be isolated in its step." })
})

test("at the cut every recorded step is judged: a completed edit passes, an errored, changed or missing one is named, an unrecorded call regenerates", () => {
  const fileEdit = (status = "completed", input = { path: "src/a.ts", oldString: "before", newString: "after" }) =>
    ({ type: "tool", id: "edit-1", name: "edit", state: { status, input, content: [{ type: "text", text: "Applied" }] } })
  /** A step as the cut finds it: the calls beside the checkpoint, then the completed checkpoint. */
  const stepRow = (messageID, id, ...parts) => ({ id: messageID, type: "assistant", content: [...parts,
    { type: "tool", id, name: "checkpoint_now", state: { status: "completed", input: edit() } }] })
  const second = { messageID: "a3", id: "checkpoint-2" }
  const later = stepRow("a3", "checkpoint-2", fileEdit())
  const [one, two] = [stagedStep([stepRow("a2", "checkpoint-1", fileEdit("running"))], pub).step, stagedStep([later], second).step]
  assert.equal(stepFailure([stepRow("a2", "checkpoint-1", fileEdit()), later], [one, two]), undefined, "each edit completed with the input it had")
  assert.match(stepFailure([stepRow("a2", "checkpoint-1", fileEdit("running")), later], [one, two]), /^step 1: the edit beside it did not complete$/)
  assert.match(stepFailure([stepRow("a2", "checkpoint-1", fileEdit("error")), later], [one, two]), /^step 1: the edit beside it failed$/)
  assert.match(stepFailure([stepRow("a3", "checkpoint-2", fileEdit("error"))], [two]), /^step 1: the edit beside it failed$/)
  assert.match(stepFailure([stepRow("a2", "checkpoint-1", fileEdit("completed", { path: "src/a.ts", oldString: "other", newString: "after" }))], [one]), /^step 1: the edit beside it changed$/)
  assert.match(stepFailure([stepRow("a2", "checkpoint-1"), later], [one, two]), /^step 1: the edit beside it is gone$/, "a missing one is named")
  assert.match(stepFailure([stepRow("a2", "checkpoint-1", fileEdit(), { type: "tool", id: "late", name: "read", state: { status: "completed", input: {} } })], [one]),
    /^step 1: its tool calls changed after staging$/, "a part that arrived after staging regenerates")
  const running = stepRow("a2", "checkpoint-1", fileEdit())
  running.content.at(-1).state.status = "running"
  assert.match(stepFailure([running], [one]), /^step 1: the checkpoint call did not complete successfully$/)
  assert.match(stepFailure([], [one]), /^step 1: its row is gone$/)
})

test("only the publication row is outside the evidence comparison", () => {
  const before = captureEvidence([user("u1", "Request")])
  assert.equal(changedEvidence(before, [user("u1", "Request")], pub), undefined, "the publication row did not exist at the authoring build")
  const row = own()
  row.content.push({ type: "tool", id: "edit-1", name: "edit", state: { status: "completed", input: { path: "a.ts" }, content: [{ type: "text", text: "Applied" }] } })
  assert.equal(changedEvidence(before, [user("u1", "Request"), row], pub), undefined, "its step is judged by stepFailure, not by hash")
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
