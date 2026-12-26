import assert from "node:assert/strict"
import test from "node:test"
import { anchored, budgetFailure, episodeNote, handoffShell, heavySections, heaviestLine, LANGUAGE_FAILURE, laneBoundary, laneFindings, laneLine, lanesOf, measureWorking, nearDuplicates, needsArchive, NOTE_LEVER, noteFailure, noteLanding, noteRetry, parseHandoff, QUEUED, readAsNote, refusedNote, renderWorking, rewordOf, RESEND, RESEND_NOTE, retryClause, RULE_LEVERS, rulesOver, sameLane, sectionAdvice, withRefusalsOf } from "../src/working.ts"
import { renderHandoff, resolveMemory, noted } from "../src/memory.ts"
import { tokens } from "../src/tokens.ts"
import { runsOf } from "../src/words.ts"
import { questionRow } from "./support/question.ts"

const constraint = "Do not disturb the active plugin."
const working = (extra = {}) => ({ objective: "Implement bounded working memory", constraints: [],
  state: ["Development is isolated."], next: ["Run isolated tests."], references: [], ...extra })
const constrained = () => working({ constraints: [constraint] })
const raw = (extra = {}) => JSON.stringify({ archive: "Title: Working-memory redesign\nsrc/working.ts details.", working: working(), retiredConstraints: [], ...extra })
const ids = new Set(["E1", "E2"])
/** The state a handoff continues, in a checkpoint record's shape: a structured
 *  checkpoint's working state, or only the rules a native checkpoint left. */
const structured = (memory) => ({ working: memory })
const native = (constraints) => ({ constraints })
const user = (id, text) => ({ id, type: "user", text })
/** A rule no message proves is `lost` when dropped — unless a standing rule repeats it, which a test passes `false` for. */
const refusal = (kind, value, reason, lost = kind === "constraint" && /^(not a quote from a user message, and|quote not found in a user message|no quote:)/.test(reason)) =>
  ({ kind, value, reason, ...(lost ? { lost: true } : {}) })
const UNQUOTED = "not a quote from a user message, and no standing rule matches it: send a rule in your own words as {rule, quote}"
const NOT_FOUND = "quote not found in a user message of this cut"
/** A quote that repeats a standing rule's wording locates only where the user wrote exactly that. */
const ECHO = "it repeats a standing rule's wording — quote the user's own words"
const MALFORMED = "malformed: a retirement takes {constraint, quote} strings, quote non-empty, optional messageID"
const MALFORMED_RULES = "constraints must be a list of rules {rule, quote?, replaces?, messageID?, sources?} or user quotes"
/** A stored rule: the formulation the next context reads, the user's pinned words, their message. */
const stored = (rule, messageID = "") => ({ rule, quote: rule, messageID })

test("a valid handoff keeps the working state and the archive's conclusions apart", () => {
  const parsed = parseHandoff(raw(), undefined, [], ids)
  assert.deepEqual(parsed.working, working())
  assert.deepEqual(parsed.refused, [])
  const rendered = measureWorking(parsed.working, "E2").rendered
  assert.match(rendered, /Implement bounded working memory/)
  assert.doesNotMatch(rendered, /src\/working.ts/)
  assert.ok(rendered.length < 1_000)
  assert.match(measureWorking(parsed.working, "E2", false, episodeNote(parsed.archive).body).rendered, /Conclusions of the last cut \(E2\):\nsrc\/working\.ts details\./)
})

test("the handoff carries the last cut's conclusions — its Title line only names the episode — then one pointer to everything older", () => {
  const pointer = /\n\nOlder episodes and exact evidence: recall id=catalog; search: recall\(query\)\.$/
  const parsed = parseHandoff(raw({ archive: "Title: Recall fixes\nWorking-memory redesign; src/working.ts." }), undefined, [], ids)
  const rendered = measureWorking(parsed.working, "E2", false, episodeNote(parsed.archive).body).rendered
  assert.match(rendered, /\n\nConclusions of the last cut \(E2\):\nWorking-memory redesign; src\/working\.ts\.\n\nOlder episodes and exact evidence: recall id=catalog; search: recall\(query\)\.$/)
  assert.doesNotMatch(rendered, /Recall fixes/, "the Title line is a label, not a conclusion")
  assert.match(measureWorking(working(), "E2").rendered, pointer, "without conclusions the pointer alone remains")
  assert.doesNotMatch(measureWorking(working(), "E2", false, episodeNote("Title: E2").body).rendered, /Conclusions/, "a note reduced to its name carries nothing")
  const records = new Map([["c1", { id: "c1", parent: null, episode: { id: "E1", summary: "Title: Recall fixes\ncold note body", rowIDs: [] }, working: working() }]])
  const handoff = renderHandoff(resolveMemory("c1", records))
  assert.match(handoff, /Conclusions of the last cut \(E1\):\ncold note body\n\nOlder episodes and exact evidence/)
  assert.doesNotMatch(handoff, /Recall fixes|Archive through/)
})

test("standing constraints survive omission; an unquoted new rule is refused and named, never fatal", () => {
  const base = structured(constrained())
  const kept = parseHandoff(raw(), base, [], ids)
  assert.deepEqual(kept.working.constraints, [stored(constraint)])
  assert.deepEqual(kept.refused, [])
  const response = raw({ working: working({ constraints: ["Keep the plugin safe."] }) })
  const refused = parseHandoff(response, base, [], ids)
  assert.deepEqual(refused.working.constraints, [stored(constraint)], "a refused rule leaves the standing ones unchanged")
  assert.deepEqual(refused.refused, [refusal("constraint", "Keep the plugin safe.", UNQUOTED)])
  assert.equal(refusedNote(refused.refused), `constraint "Keep the plugin safe." (${UNQUOTED})`)
  assert.equal(refusedNote([]), "")
  assert.deepEqual(parseHandoff(response, base, [user("u2", "Keep the plugin safe.")], ids).working.constraints, [stored(constraint), stored("Keep the plugin safe.", "u2")])
})

test("only an exact quote from a new user row withdraws a constraint; a failed withdrawal is refused and named, never fatal; a retired rule re-sent is refused", () => {
  const retirement = { constraint, messageID: "u2", quote: "You may now replace the active plugin." }
  const response = raw({ working: working({ constraints: [] }), retiredConstraints: [retirement] })
  const base = structured(constrained())
  const users = [user("u2", `Finished testing. ${retirement.quote}`)]
  const parsed = parseHandoff(response, base, users, ids)
  assert.deepEqual(parsed.working.constraints, [])
  assert.deepEqual(parsed.retiredConstraints, [retirement])
  for (const invalid of [[], [{ ...users[0], type: "assistant" }], [{ ...users[0], id: "old" }], [{ ...users[0], text: "not a matching quote" }]]) {
    const refused = parseHandoff(response, base, invalid, ids)
    assert.deepEqual(refused.working.constraints, [stored(constraint)], "the rule stays")
    assert.deepEqual(refused.retiredConstraints, [])
    assert.deepEqual(refused.refused, [refusal("retirement", constraint, NOT_FOUND)])
  }
  for (const fields of [working({ constraints: [constraint] }), { constraints: [constraint.slice(0, -1)] }]) {
    const resent = parseHandoff(raw({ working: fields, retiredConstraints: [retirement] }), base, users, ids)
    assert.deepEqual(resent.working.constraints, [])
    assert.deepEqual(resent.refused, [refusal("constraint", fields.constraints[0], "retired in this handoff, so not kept")])
  }
  assert.deepEqual(parseHandoff(raw({ retiredConstraints: [retirement] }), undefined, users, ids).refused,
    [refusal("retirement", constraint, "not a current standing rule")], "without a standing rule there is nothing to withdraw")
  const twice = parseHandoff(raw({ retiredConstraints: [retirement, retirement] }), base, users, ids)
  assert.deepEqual(twice.retiredConstraints, [retirement])
  assert.deepEqual(twice.refused, [refusal("retirement", constraint, "retired more than once in this handoff")])
  const malformed = parseHandoff(raw({ retiredConstraints: [{ constraint: 7, quote: "x" }, "junk", { constraint, quote: "" }] }), base, users, ids)
  assert.deepEqual(malformed.working.constraints, [stored(constraint)])
  assert.deepEqual(malformed.refused, [refusal("retirement", '{"constraint":7,"quote":"x"}', MALFORMED), refusal("retirement", '"junk"', MALFORMED),
    refusal("retirement", constraint, MALFORMED)])
  assert.equal(refusedNote(malformed.refused), `retirement "{"constraint":7,"quote":"x"}" (${MALFORMED}); retirement ""junk"" (${MALFORMED}); retirement "${constraint}" (${MALFORMED})`)
})

test("an untitled note is labelled by its opening line, kept whole; a Title line is canonicalized whatever its casing", () => {
  const note = (archive) => parseHandoff(raw({ archive }), undefined, [], ids).archive
  assert.equal(note("Working-memory redesign; src/working.ts."), "Title: Working-memory redesign; src/working.ts.")
  assert.equal(note("title: lowercase\nBody."), "Title: lowercase\nBody.")
  assert.equal(note("TITLE: Shouty\nBody."), "Title: Shouty\nBody.")
  assert.equal(note("Title:tight\nBody."), "Title: tight\nBody.")
  assert.equal(note("Title:\nBody."), "Title:\nBody.", "a bare label names nothing; the note stays as written")
  const long = "x".repeat(4_001)
  assert.deepEqual(episodeNote(note(`${long}\nBody.`)), { title: `${"x".repeat(100)}…`, body: `${long}\nBody.` })
  const opening = "This first sentence is long enough that the title rule should prefer it as the episode label here. And the rest of the line follows."
  assert.deepEqual(episodeNote(note(`${opening}\nBody.`)), { title: "This first sentence is long enough that the title rule should prefer it as the episode label here.", body: `${opening}\nBody.` })
})

test("a note not in English prose is flagged whatever the user wrote, in any script; a Title line in either language is canonicalized; the refusal is named", () => {
  const drift = (archive, users = [], base, archived = []) => parseHandoff(raw({ archive }), base, users, ids, archived).noteDrift === true
  const archive = "Title: 修复会话标签\n调查并修复了对话层污染问题。"
  assert.ok(drift(archive) && drift("标题：修复会话标签\n正文内容。"), "the note is English whatever the user writes")
  assert.ok(drift("Title: Проверка\nПродолжаем проверку.", [user("u1", "Продолжай проверку.")]), "Cyrillic drift is drift, and a Cyrillic user message authorizes nothing")
  assert.ok(drift("Title: تحقق\nاستمر في التحقق."), "Arabic too")
  const cjk = [user("u1", "请调查并修复对话层污染问题。")]
  assert.equal(parseHandoff(raw({ archive }), undefined, cjk, ids).archive, archive, "the note is kept as written for the repair: the flag carries the finding")
  for (const label of ["标题：修复会话标签", "标题: 修复会话标签", "title: 修复会话标签"]) {
    assert.equal(parseHandoff(raw({ archive: `${label}\n正文内容。` }), undefined, cjk, ids).archive, "Title: 修复会话标签\n正文内容。", label)
  }
  assert.equal(drift(archive, [user("u1", "Please continue.")], undefined, cjk), true, "an archived user message authorizes nothing either")
  assert.equal(needsArchive(parseHandoff(raw({ archive }), undefined, [], ids)), false, "the note's language asks the archive for nothing")
  assert.equal(parseHandoff(raw({ archive: "Title: 让部署流程支持v2.0回滚" }), structured(working()), [], ids).noteDrift, true, "a token holding a non-Latin letter is prose, never a path")
  assert.throws(() => anchored(parseHandoff(raw({ archive }), undefined, cjk, ids)), (error) => error.message === `${LANGUAGE_FAILURE} (not in English: the note)`)
})

test("prose a handoff sends in another script is drift by field; quotes, a bare-string pin, carried text, identifiers and the reply language never count", () => {
  const fields = (input, base = structured(working()), rows = []) => parseHandoff(raw({ archive: "Title: Ship", ...input }), base, rows, ids).proseDrift
  assert.deepEqual(fields({ working: working({ state: ["已验证问题"], next: ["继续测试"] }) }), ["state", "next"])
  assert.deepEqual(fields({ working: working({ lanes: ["测试部署"], references: [{ id: "E1", why: "设计决策" }] }) }), ["lanes", "references"])
  const proposed = parseHandoff(raw({ archive: "Title: Ship", working: working({ objective: "调查并修复对话层污染问题" }) }), structured(working()), [], ids)
  assert.deepEqual([proposed.proseDrift, proposed.proposed], [["objective"], { objective: "调查并修复对话层污染问题" }], "sent under generation it is a proposal, and is judged all the same")
  assert.deepEqual(fields({ working: working({ constraints: [{ rule: "保持简洁可靠", quote: "请保持简洁可靠" }] }) }, structured(working()), [user("u1", "请保持简洁可靠")]), ["constraints"],
    "a formulated rule is the author's words")
  assert.equal(fields({ working: working({ constraints: ["请保持简洁可靠"] }) }, structured(working()), [user("u1", "请保持简洁可靠")]), undefined, "a bare-string pin is the user's own words")
  const prior = structured(working({ objective: "调查并修复对话层污染问题", lanes: [{ lane: "测试部署", status: "active" }], state: ["已验证问题"], next: ["继续测试"],
    constraints: ["请保持简洁可靠"], references: [{ id: "E1", why: "设计决策" }] }))
  assert.equal(fields({ working: {} }, prior), undefined, "carried text is the main model's to rewrite")
  assert.equal(fields({ working: { ...working(), next: ["Deploy `生产环境` config, then verify src/release/deploy.ts."] } }), undefined, "a code span and a path are evidence, whatever they name")
  assert.equal(fields({ working: working({ replyLanguage: "简体中文" }) }), undefined, "the reply language names a language and is never judged")
})

test("a native summary proves no withdrawal: an archived message proves a rule, never its retirement — and no note's language", () => {
  const archive = "Title: 验证修复\n继续验证修复结果。"
  const quote = "You may now replace the active plugin."
  const base = native([constraint]), archived = [{ id: "old", text: "调查并修复对话层污染问题。" }]
  const kept = parseHandoff(raw({ archive, working: working({ constraints: [] }) }), base, [], ids, archived)
  assert.equal(kept.noteDrift, true, "the archived message anchors no language")
  assert.deepEqual(kept.working.constraints, [stored(constraint)], "the rules a native checkpoint left are the standing rules")
  const refused = parseHandoff(raw({ archive, working: working({ constraints: [] }), retiredConstraints: [{ constraint, messageID: "native", quote }] }), base, [], ids, archived)
  assert.deepEqual(refused.working.constraints, [stored(constraint)])
  assert.deepEqual(refused.refused, [refusal("retirement", constraint, NOT_FOUND)], "an archived message proves a rule, never its withdrawal")
})

test("identifiers, code spans and fullwidth punctuation in an English note do not count as prose drift", () => {
  for (const archive of [
    "Title: Export fixes\nUpdated src/非常に長い日本語の識別子.ts and verified the exported symbol.",
    "Title: Export fixes\nPreserved `非常に長い日本語の識別子` exactly in the generated declaration.",
    "Title: Export fixes\nVerified exports（including the public entrypoint）.",
    "Title: Race in cancel()\nThe flag α is cleared in `设置` before the await, for every β branch.",
  ]) assert.equal(parseHandoff(raw({ archive }), structured(working()), [], ids).noteDrift, undefined, archive)
})

test("the reply language is the main model's, like the objective: carried when omitted, filled from unset by a generated handoff, replaced or cleared by an edit", () => {
  const reply = (input, base, replace = false) => parseHandoff(raw({ archive: "Title: Ship", working: input }), base, [], ids, [], replace).working.replyLanguage
  const unset = structured(working()), set = structured(working({ replyLanguage: "简体中文" }))
  assert.equal(reply({ ...working(), replyLanguage: "简体中文" }, unset), "简体中文", "a generated handoff fills it from unset")
  assert.equal(reply({ ...working(), replyLanguage: "日本語" }, set), "简体中文", "and otherwise keeps the standing one")
  assert.equal(reply({ ...working(), replyLanguage: "" }, set), "简体中文", "blank clears nothing under generation")
  assert.equal(reply({ ...working(), replyLanguage: "English" }, unset), undefined, "English is no reply language")
  assert.equal(reply({ ...working(), replyLanguage: "日本語" }, set, true), "日本語", "an edit replaces it")
  for (const blank of ["", "  ", "ENGLISH"]) {
    assert.equal(reply({ ...working(), replyLanguage: blank }, set, true), undefined, "an edit's blank or english clears it")
  }
  assert.equal(reply({ ...working(), replyLanguage: " 简体中文 " }, unset), "简体中文", "trimmed")
  assert.equal(reply({}, set), "简体中文", "carried when omitted")
  assert.throws(() => reply({ ...working(), replyLanguage: 5 }, unset, true), /replyLanguage must be text/, "its shape is text: anything else fails the handoff by name")
})

test("the ceiling measures the author's state: the kept rules ride whole, counted apart, and the overage report is exact and canonical", () => {
  const value = constrained({ references: [{ id: "E1", why: "Earlier design decision" }] })
  const rendered = renderWorking(value, "E2", true)
  const { size, rules } = measureWorking(value, "E2", true)
  assert.equal(size, Math.round(renderWorking({ ...value, constraints: [] }, "E2", true).length / 4), "the author's own: headings, references and gap notices included, the kept rules' block out")
  assert.equal(rules, tokens(block(RULES_HEADING, [constraint])), "the rules as rendered, their heading included")
  assert.ok(Math.abs(size + rules - Math.round(rendered.length / 4)) <= 1, "the two together are the block the next context reads, give or take the rounding")
  assert.equal(budgetFailure(size, size - 1), `Working state exceeds its budget (your content ~${size} > ${size - 1} estimated tokens, the kept rules counted apart); active rules were not truncated`)
})

test("the state renders from one table byte for byte, each of the author's sections is weighed on the bytes the next context reads, and a refusal names the heaviest of them — never the rules, never the archive note", () => {
  // 0.36.0: the heading over the kept rules says they are kept — the list format read as one to send back whole.
  const lane = { lane: "Design", status: "active", doneWhen: "reviews settle" }, pair = ["Ask before publishing.", "Ask before publishing anything."]
  assert.deepEqual(nearDuplicates(pair), [pair], "the fixture is a pair the digest would name")
  const value = working({ lanes: [lane], constraints: pair, references: [{ id: "E1", why: "Earlier design decision" }] })
  const note = episodeNote("Title: Recall fixes\nConclusions that matter.").body
  assert.equal(renderWorking(value, "E2", false, note), "## Current working state\nObjective (omit to carry): Implement bounded working memory\n\n" +
    "Lanes:\n- active: Design — done when: reviews settle\n\n" +
    "Kept user rules (carry over unsent — addRules takes only rules not listed here):\n- Ask before publishing.\n- Ask before publishing anything.\n\n" +
    "State:\n- Development is isolated.\n\nNext:\n- Run isolated tests.\n\nReferences:\n- E1: Earlier design decision\n\n" +
    "Conclusions of the last cut (E2):\nConclusions that matter.\n\nOlder episodes and exact evidence: recall id=catalog; search: recall(query).")
  const { rendered, size, rules, note: weighed, sections } = measureWorking(value, "E2", false, note)
  assert.equal(rendered, renderWorking(value, "E2", false, note), "the block the next context reads, rules and all")
  assert.equal(size, Math.round(renderWorking({ ...value, constraints: [] }, "E2", false).length / 4), "the author's size: the same state with no kept rules and no note")
  assert.equal(rules, tokens(block(RULES_HEADING, pair)), "the rules' block as rendered, its heading included")
  // 0.65.0: one ceiling, two documents. The note is weighed as the rules are — its block as rendered, heading
  // included — and is no part of the author's size: an author of the state cannot cut it, nor shorten it to fit.
  assert.equal(weighed, tokens("\n\nConclusions of the last cut (E2):\nConclusions that matter."), "the note's weight is its block as rendered, its heading included")
  assert.equal(measureWorking(value, "E2", false).note, 0, "no conclusions, no weight")
  assert.equal(episodeNote("Title: Recall fixes").body, "", "a title alone is no conclusions")
  assert.equal(measureWorking(value, "E2", false, episodeNote("Title: Recall fixes").body).note, 0, "no conclusions, no block: the cut's note weighs nothing")
  assert.ok(Math.abs(size + rules + weighed - Math.round(rendered.length / 4)) <= 1, "the three together are the block the next context reads, give or take the rounding")
  assert.deepEqual(sections, [
    { name: "lanes", size: tokens(block("Lanes", [laneLine(lane)])), holds: "1 lane" },
    { name: "state", size: tokens(block("State", ["Development is isolated."])), holds: "1 item" },
    { name: "next", size: tokens(block("Next", ["Run isolated tests."])), holds: "1 step" },
    { name: "references", size: tokens(block("References", ["E1: Earlier design decision"])), holds: "1 reference" },
  ], "every non-empty section in reading order, by the field's name; the rules and the archive note are apart and an empty list is no section")
  assert.deepEqual(measureWorking(working(), "E2").sections.map((section) => section.name), ["state", "next"], "no lanes, references or note: nothing weighed for them")
  assert.deepEqual(measureWorking(constrained(), "E2").sections.map((section) => section.name), ["state", "next"], "the rules are no section: however heavy, no line built on sections names them")
  // A list's weight is what its rendering costs: the list alone grows an empty state by its weight, give or take
  // the rounding of either. The note is no list and no section: a second document under the same ceiling.
  const empty = { ...working(), state: [], next: [] }, bare = measureWorking(empty, "E2").size
  assert.deepEqual(measureWorking(empty, "E2").sections, [], "no list, no section")
  assert.deepEqual(measureWorking(empty, "E2", false, note).sections, [], "nor does a note make one")
  for (const section of sections) {
    const alone = measureWorking({ ...empty, [section.name]: value[section.name] }, "E2")
    assert.ok(Math.abs(alone.size - bare - section.size) <= 1, `${section.name}: ${section.size} tokens are the bytes rendered (${alone.size - bare} added)`)
  }
  // The rules weigh on the rendered block alone: they move `rules`, never the author's size.
  const ruled = measureWorking({ ...empty, constraints: pair }, "E2")
  assert.equal(ruled.size, bare, "rules beside an empty state leave the author's size what it was")
  assert.equal(ruled.rules, tokens(block(RULES_HEADING, pair)))
  assert.equal(measureWorking(working(), "E2").rules, 0, "no rules, no weight")
  // The note weighs on its own: it moves `note`, never the author's size nor the rules'.
  const withState = { ...empty, state: value.state }, carried = measureWorking(withState, "E2")
  assert.equal(measureWorking(withState, "E2", false, note).size, carried.size, "a note beside a state leaves the author's size what it was")
  assert.equal(measureWorking(withState, "E2", false, note).rules, carried.rules)
  // Heavy is at least a twentieth of the budget — 100 at the default ceiling — heaviest first, at most three:
  // five sections clear the floor here and the two lightest of them go unnamed.
  const weigh = (name, size, holds = "") => ({ name, size, holds })
  assert.deepEqual(heavySections([weigh("b", 100), weigh("c", 99), weigh("f", 101), weigh("a", 300), weigh("e", 150), weigh("d", 200)], 2_000).map((section) => section.name), ["a", "d", "e"])
  assert.deepEqual(heavySections([weigh("c", 99)], 2_000), [], "under the floor nothing is named, at any budget")
  assert.deepEqual(heavySections([weigh("c", 6)], 100), [weigh("c", 6)], "the floor scales with the ceiling: at 100, five tokens are heavy")
  const noLever = weigh("constraints", 700, "16 rules"), state = weigh("state", 900, "31 items"), steps = weigh("next", 120, "4 steps"), lanes = weigh("lanes", 400, "4 lanes")
  const margin = "cut at least ~160, more rather than less"
  assert.equal(sectionAdvice(2_160, 2_000, [weigh("state", 40, "1 item")]), "", "nothing heavy: no advice, and both texts stay as they were")
  assert.equal(budgetFailure(2_160, 2_000, [weigh("state", 40, "1 item")]), "Working state exceeds its budget (your content ~2160 > 2000 estimated tokens, the kept rules counted apart); active rules were not truncated")
  assert.equal(budgetFailure(2_160, 2_000), "Working state exceeds its budget (your content ~2160 > 2000 estimated tokens, the kept rules counted apart); active rules were not truncated", "bare where no state is named")
  assert.equal(sectionAdvice(2_160, 2_000, [lanes, steps, state]), `${margin}; heaviest: state ~900 (31 items), lanes ~400 (4 lanes), next ~120 (4 steps)`,
    "three at most, heaviest first, each with what it holds")
  // One line for a refusal and a cut's note alike: the author's sections by weight alone. The rules ride outside
  // the ceiling — no section of the author's, so no line names them — and their levers are a finding of their own.
  // So does the archive note (0.65.0): a second document under the ceiling, however heavy, never a lever.
  assert.equal(heaviestLine([lanes, steps, state], 2_000), "heaviest: state ~900 (31 items), lanes ~400 (4 lanes), next ~120 (4 steps)")
  assert.ok(!measureWorking(value, "E2", false, "conclusion ".repeat(900)).sections.some((section) => /note|archive/.test(section.name)), "a note over its own ceiling is still no section of a refusal")
  assert.equal(heaviestLine([weigh("state", 40, "1 item")], 2_000), "", "nothing heavy: no line")
  assert.equal(rulesOver(700, 2_000), "", "rules under the ceiling: nothing to say")
  assert.equal(rulesOver(2_000, 2_000), "", "at the ceiling: under it, as every size is")
  assert.equal(rulesOver(2_100, 2_000), `The kept rules alone are ~2100 tokens, over the 2000 ceiling, and ride whole: ${RULE_LEVERS}`,
    "over the ceiling on their own: a finding with the two levers that exist, never a refusal")
  // The retry a size refusal names: the heaviest field the author shrinks alone — never the rules — at the
  // size it lands: the overshoot out, then half of it again or 200, whichever is larger, rounded down to tens.
  // A list lands at 100 at the least; under that the heavy ones are shortened together — unless together
  // they cannot cover it either, when the sentence stays what it was.
  const alone = (at, now, name = "state") => `send ${name} alone at ~${at} tokens or less (now ~${now}), leaving the other fields out — they carry from this edit: {"working":{"${name}":[…]}}`
  const together = (fields, call) => `no one field covers it: shorten ${fields} and send only those — the rest carry from this edit: ${call}`
  assert.equal(retryClause(2_160, 2_000, [weigh("state", 40, "1 item")]), RESEND, "no field heavy: the sentence as it was")
  assert.equal(retryClause(2_160, 2_000, [noLever]), RESEND, "a section with no call of its own is no lever, however heavy")
  assert.equal(retryClause(2_160, 2_000, [steps, state]), alone(540, 900), "the heaviest alone, with the overshoot and 200 out")
  assert.equal(retryClause(3_100, 2_000, [weigh("state", 3_000, "60 items")]), alone(1350, 3000), "a large overshoot keeps half of itself as the margin")
  assert.equal(retryClause(2_100, 2_000, [weigh("state", 400)]), alone(100, 400), "a landing of 100 is named")
  // A retry sent at the named size lands at the ceiling less the margin, so the author's count against the tool's is covered.
  for (const [size, sections] of [[2_160, [steps, state]], [3_100, [weigh("state", 3_000, "60 items")]], [2_105, [state]]]) {
    const landed = size - heavySections(sections, 2_000)[0].size + Number(/alone at ~(\d+)/.exec(retryClause(size, 2_000, sections))[1]), at = 2_000 - Math.max(200, (size - 2_000) / 2)
    assert.ok(landed <= at && landed > at - 10, `${size}: the retry lands at ${landed}, at ${at} less the rounding`)
  }
  assert.equal(retryClause(3_100, 2_000, [weigh("state", 1_500, "60 items"), lanes, weigh("next", 200, "5 steps")]),
    together("state, lanes and next", '{"working":{"state":[…],"lanes":[…],"next":[…]}}'),
    "under the floor the heavy ones are shortened together — by weight, at most three, no share among them, no second count")
  assert.equal(retryClause(4_746, 2_000, [weigh("state", 3_000, "60 items"), lanes, weigh("next", 200, "5 steps")]), RESEND,
    "levers that together cannot cover it: the sentence as it was — naming them would outlaw a lighter field that could")
  assert.equal(retryClause(2_100, 2_000, [weigh("state", 399)]), RESEND, "99 is under, and one lever cannot cover it")
  assert.equal(retryClause(2_100, 2_000, [weigh("state", 399), weigh("next", 300, "5 steps")]),
    together("state and next", '{"working":{"state":[…],"next":[…]}}'), "under the floor alone, covered together")
  // 0.65.0: the archive note is no lever of the state's — a second document under the same ceiling. Over on
  // its own beside a state that is over too, it rides every branch of the state's clause, to its own landing:
  // the one call repairs both. The caller passes it only when it is over.
  const ARCHIVE = '"archive":"Title: <name>\\n…"'
  assert.equal(retryClause(2_160, 2_000, [weigh("state", 40, "1 item")], 2_100), RESEND_NOTE, "no field heavy, the note over: the sentence's twin")
  assert.equal(retryClause(2_160, 2_000, [noLever], 2_100), RESEND_NOTE, "a section with no call of its own is no lever, the note or not")
  assert.equal(retryClause(2_100, 2_000, [weigh("state", 400)], 2_100),
    `send state and the archive alone — state at ~100 tokens or less (now ~400), the archive at ~1800 tokens or less (now ~2100) — leaving the other fields out — they carry from this edit: {"working":{"state":[…]},${ARCHIVE}}`,
    "a lever that fits: one call, both at their landings")
  assert.equal(retryClause(3_100, 2_000, [weigh("state", 1_500, "60 items"), lanes, weigh("next", 200, "5 steps")], 2_100),
    together("state, lanes, next and the archive", `{"working":{"state":[…],"lanes":[…],"next":[…]},${ARCHIVE}}`), "under the floor: shortened together, the archive among them")
  assert.equal(retryClause(4_746, 2_000, [weigh("state", 3_000, "60 items"), lanes, weigh("next", 200, "5 steps")], 2_100), RESEND_NOTE,
    "levers that together cannot cover it: the sentence as it was, the note's twin")
  // The note's own refusal and retry: the state fits, the note is over, and the one lever is its length.
  assert.equal(noteFailure(2_100, 2_000), `Archive note exceeds its ceiling (~2100 > 2000 estimated tokens, counted apart from the working state): ${NOTE_LEVER}; nothing was truncated`)
  for (const [over, target] of [[2_100, 1_800], [2_600, 1_700], [3_100, 1_450]]) {
    const landing = noteLanding(over, 2_000), at = 2_000 - Math.max(200, (over - 2_000) / 2)
    assert.ok(landing % 10 === 0 && landing <= at && landing > at - 10, `${over}: the note lands at ${landing}, at ${at} less the rounding`)
    assert.equal(noteRetry(over, 2_000), `send the archive alone at ~${landing} tokens or less (now ~${over}), leaving the other fields out — they carry from this edit: {${ARCHIVE}}`, `${over}: the archive alone, shorter`)
  }
  assert.equal(retryClause(2_100, 2_000, [weigh("lanes", 500, "2 lanes")]), alone(200, 500, "lanes"), "one of them, by name")
  assert.equal(budgetFailure(2_160, 2_000, [state]),
    `Working state exceeds its budget (your content ~2160 > 2000 estimated tokens, the kept rules counted apart): ${margin}; heaviest: state ~900 (31 items); active rules were not truncated`,
    "the rules are no section: a refusal names the author's sections alone")
  // A note that rides is counted apart in the same breath; over on its own too, and the one refusal names both.
  const withNote = "Working state exceeds its budget (your content ~2160 > 2000 estimated tokens, the kept rules and the archive note counted apart)"
  assert.equal(budgetFailure(2_160, 2_000, [state], 400), `${withNote}: ${margin}; heaviest: state ~900 (31 items); active rules were not truncated`, "a note under the ceiling rides apart: no lever, no second count")
  assert.equal(budgetFailure(2_160, 2_000, [state], 2_000), `${withNote}: ${margin}; heaviest: state ~900 (31 items); active rules were not truncated`, "at the ceiling: under it, as every size is")
  assert.equal(budgetFailure(2_160, 2_000, [state], 2_400), `${withNote}: ${margin}; heaviest: state ~900 (31 items); the archive note too, over on its own (~2400 > 2000); active rules were not truncated`)
  assert.equal(budgetFailure(2_160, 2_000, [], 2_400), `${withNote}; the archive note too, over on its own (~2400 > 2000); active rules were not truncated`, "no heavy section: both over, and still no lever named")
})

/** The bytes a list renders to, as the state's table writes them: heading, then a bullet a line. */
const block = (heading, lines) => `\n\n${heading}:\n${lines.map((line) => `- ${line}`).join("\n")}`
/** The heading over the kept rules: the block the ceiling counts apart, and every cut renders whole. */
const RULES_HEADING = "Kept user rules (carry over unsent — addRules takes only rules not listed here)"

test("malformed or incomplete responses fail closed without leaking output", () => {
  for (const response of ["", "not JSON secret-token", "{}", raw({ extra: "ignored?" }), raw({ archive: "" }), raw({ archive: "x", working: [] })]) {
    assert.throws(() => parseHandoff(response, undefined, [], ids), (error) => !error.message.includes("secret-token"))
  }
  for (const [invalid, problem] of [
    [null, "working must be an object"], [[], "working must be an object"],
    [{ ...working(), stray: "x" }, "unknown field stray; working takes objective, replyLanguage, addRules (alias constraints), lanes, state, next, references"],
    [{ ...working(), stray: "x", other: 1 }, "unknown fields stray, other; working takes objective, replyLanguage, addRules (alias constraints), lanes, state, next, references"],
    [working({ objective: "" }), "objective must be text"], [working({ state: [""] }), "state must be a string list"],
    [working({ constraints: "not a list" }), MALFORMED_RULES],
    // A list's first bad entry is named by its place and its own defect, never as the whole list.
    [working({ constraints: [{ rule: "A rule.", quote: "proof", replaces: "one rule, not a list" }] }), "constraints[0]: replaces must be a string list"],
    [working({ constraints: [{ rule: "A rule.", quote: "proof" }, { rule: "", quote: "proof" }] }), "constraints[1]: rule must be text"],
    [working({ constraints: [{ rule: "A rule.", quote: "proof", typo: 1 }] }), "constraints[0]: unknown typo"],
    [working({ constraints: [7] }), `constraints[0]: must be a rule {rule, quote?, replaces?, messageID?, sources?} or a user quote`],
    [working({ references: [{ id: "E1" }] }), "references[0]: why must be text"],
    [working({ references: [{ id: "E1", why: "Prior decision", note: "x" }] }), "references[0]: unknown note"],
  ]) {
    // A malformed present field fails the whole handoff; a prior state never patches it.
    assert.throws(() => parseHandoff(raw({ working: invalid }), structured(working()), [], ids),
      (error) => error.message.startsWith("Handoff has an invalid handoff schema: ") && error.message.endsWith(problem), problem)
  }
})

test("the rules field is read under the author's name — addRules beside its alias constraints, one list with the alias first — and a failure names the field as it was sent", () => {
  const green = "Keep the build green.", push = "Never force-push the main branch."
  const users = [user("u1", green), user("u2", push)], A = { rule: green, quote: green }, B = { rule: push, quote: push }
  const sent = (fields, base = undefined) => parseHandoff(raw({ working: working({ constraints: [], ...fields }) }), base, users, ids)
  assert.deepEqual(sent({ addRules: [A] }).working.constraints, [stored(green, "u1")], "the author's name alone admits")
  assert.deepEqual(sent({ addRules: [A], constraints: [B] }).working.constraints, [stored(push, "u2"), stored(green, "u1")], "sent together they are one list, the alias first")
  // A rule copied from the summary leads the list: judged a re-send, and the new rule after it still admits.
  const base = structured(working({ constraints: [stored(green, "u1")] }))
  const copied = sent({ constraints: [green], addRules: [B] }, base)
  assert.deepEqual(copied.working.constraints, [stored(green, "u1"), stored(push, "u2")])
  assert.deepEqual(copied.resent, [{ rule: green, standing: green }], "the copied rule is judged a re-send, not admitted twice")
  assert.deepEqual(copied.refused, [])
  assert.deepEqual(sent({ ...working(), constraints: undefined, addRules: [A] }).working.constraints, [stored(green, "u1")], "an absent alias is no field")
  for (const [fields, problem] of [
    [{ addRules: "not a list" }, "addRules must be a list of rules {rule, quote?, replaces?, messageID?, sources?} or user quotes"],
    [{ constraints: [A], addRules: "not a list" }, "addRules must be a list of rules {rule, quote?, replaces?, messageID?, sources?} or user quotes"],
    [{ addRules: [A], constraints: "not a list" }, "constraints must be a list of rules {rule, quote?, replaces?, messageID?, sources?} or user quotes"],
    // An entry is named by its own place in the list its author sent.
    [{ addRules: [A, { rule: "", quote: "x" }] }, "addRules[1]: rule must be text"],
    [{ constraints: [A], addRules: [{ rule: "", quote: "x" }] }, "addRules[0]: rule must be text"],
    [{ constraints: [{ rule: "", quote: "x" }], addRules: [A] }, "constraints[0]: rule must be text"],
  ]) {
    let message = ""
    assert.throws(() => sent(fields, structured(working())), (error) => { message = error.message; return true })
    assert.ok(message.startsWith("Handoff has an invalid handoff schema: ") && message.endsWith(problem), message)
  }
})

test("omitted fields carry forward and present lists replace; without a prior state they start empty", () => {
  const prior = working({ references: [{ id: "E1", why: "Earlier design decision" }] })
  const edit = (fields) => parseHandoff(raw({ working: fields }), structured(prior), [], ids).working
  assert.deepEqual(edit({}), prior, "an empty edit changes nothing but the note")
  assert.deepEqual(edit({ next: ["Ship it."], state: [] }), { ...prior, next: ["Ship it."], state: [] })
  assert.deepEqual(parseHandoff(raw({ working: { objective: "Only an objective" } }), undefined, [], ids).working,
    { objective: "Only an objective", constraints: [], state: [], next: [], references: [] })
  for (const base of [undefined, native([constraint])]) {
    // Bare to the end: the compactor retries itself, and the author's repair is appended in checkpoint.ts.
    const required = /Handoff has an invalid handoff schema: working\.objective is required because no prior working state can supply it$/
    assert.throws(() => parseHandoff(raw({ working: {} }), base, [], ids), required)
  }
})

const lane = (name, status = "pending", extra = {}) => ({ lane: name, status, ...extra })
/** A handoff sending lanes over `prior`: generated ones merge, a main-authored edit (`replace`) replaces. */
const laneEdit = (lanes, prior = working(), replace = false) => parseHandoff(raw({ working: { lanes } }), structured(prior), [], ids, [], replace)

test("lanes are admitted one by one: a bare string is a pending lane, a status is read past case, separators and synonyms, and an unreadable or repeated lane is refused and named", () => {
  const sent = ["Docs", { lane: "Design", status: "In Progress" }, { lane: "Build", status: "COMPLETED", evidence: "6bca214" }, { lane: "Review", status: "blocked" }, null, 7, { status: "active" }, { lane: "Design", status: "done" }]
  const parsed = laneEdit(sent, undefined)
  assert.deepEqual(parsed.working.lanes, [lane("Docs"), lane("Design", "active"), lane("Build", "done", { evidence: "6bca214" }), lane("Review")],
    "the vocabulary every other plan tool trained into models is read; an unknown status is the safer error, pending")
  assert.deepEqual(parsed.refused, [refusal("lane", "null", "no lane name"), refusal("lane", "7", "no lane name"), refusal("lane", '{"status":"active"}', "no lane name"),
    refusal("lane", "Design", "a second entry for the same lane")])
  assert.equal(refusedNote(parsed.refused), 'lane "null" (no lane name); lane "7" (no lane name); lane "{"status":"active"}" (no lane name); lane "Design" (a second entry for the same lane)')
  assert.deepEqual(lanesOf(parsed.working), parsed.working.lanes)
  assert.deepEqual(lanesOf(working()), [], "a record written before lanes existed has none")
  assert.throws(() => parseHandoff(raw({ working: working({ lanes: "Design" }) }), undefined, [], ids),
    /^Error: Handoff has an invalid handoff schema: lanes must be a list of lanes \{lane, status: pending\|active\|done, doneWhen\?, evidence\?\} or of lane names$/, "only a field that is no list fails the handoff")
  // A key near an entry's key is read as it under either author, the read reported by its place.
  const typoed = [lane("Design", "active"), { lane: "Build", status: "done", evidenc: "6bca214" }]
  assert.deepEqual(laneEdit(typoed).working.lanes, [lane("Design", "active"), lane("Build", "done", { evidence: "6bca214" })], "generated: the misspelled key is read")
  assert.deepEqual(laneEdit(typoed, working(), true).readAs, [["lanes[1].evidenc", "evidence"]], "an edit stages it too")
  // An edit is refused for an entry's true stray key, by its place: `done` and `name` sit near `lane`, and are never read into it.
  for (const stray of ["receipt", "done", "name"]) {
    assert.throws(() => laneEdit([{ lane: "Build", status: "done", [stray]: "6bca214" }], working(), true),
      (error) => error.message === `Handoff has an invalid handoff schema: working.lanes[0]: unknown ${stray}; expect lane, status, doneWhen, evidence`, stray)
  }
})

test("a key near a field's name is read as the field — itself past case and blank space, or the one key within two edits — and each read is reported; a value that is not the field's own shape stays for the refusal to name", () => {
  const near = (w) => parseHandoff(raw({ working: w }), structured(working()), [], ids, [], true)
  // Itself, past case and blank space.
  assert.deepEqual(near({ Objective: "Ship it.", Lanes: ["Design"], " Replylanguage ": "fr" }).readAs, [["Objective", "objective"], ["Lanes", "lanes"], [" Replylanguage ", "replyLanguage"]])
  assert.deepEqual([near({ Objective: "Ship it." }).working.objective, near({ Lanes: ["Design"] }).working.lanes, near({ Replylanguage: "fr" }).working.replyLanguage],
    ["Ship it.", [lane("Design")], "fr"])
  // The one key near it, in the order sent, each with its field; the rules under either of their names.
  const within = near({ objctive: "Ship it.", constrints: [constraint], stte: ["A fact."], refrences: [{ id: "E1", why: "Earlier design decision" }], lananes: ["Design"] })
  assert.deepEqual(within.readAs, [["objctive", "objective"], ["constrints", "constraints"], ["stte", "state"], ["refrences", "references"], ["lananes", "lanes"]])
  assert.equal(readAsNote(within.readAs), "objctive as objective; constrints as constraints; stte as state; refrences as references; lananes as lanes")
  assert.deepEqual([within.working.objective, within.working.state, within.working.references, within.working.lanes],
    ["Ship it.", ["A fact."], [{ id: "E1", why: "Earlier design decision" }], [lane("Design")]])
  assert.deepEqual(within.refused, [refusal("constraint", constraint, UNQUOTED)], "a rule under a misspelled key is judged as any other: unquoted, dropped and named")
  assert.deepEqual(near({ addruls: [constraint] }).readAs, [["addruls", "addRules"]])
  // Never read: the field itself is there, the value is blank, empty or not the field's shape, or the key is as near another field.
  const stays = (w, key) => assert.throws(() => near(w), (error) => error.message.endsWith(`unknown field ${key}; working takes objective, replyLanguage, addRules (alias constraints), lanes, state, next, references`), key)
  stays({ objective: "Ship it.", objctive: "Also this." }, "objctive")
  stays({ State: ["A fact."], state: ["Another."] }, "State")
  for (const value of ["", [], "text"]) stays({ stte: value }, "stte")
  stays({ refrences: [{ id: "E9" }] }, "refrences")
  stays({ constrints: [{ rul: "A rule." }] }, "constrints")
  stays({ lane: "Design" }, "lane")
  stays({ stxt: ["A fact."] }, "stxt")
  stays({ objctv: "Ship it." }, "objctv")
  stays({ stte: ["A fact."], stats: ["Another."] }, "stats")
  assert.deepEqual(near({ stxt: ["A fact."], next: ["Another."] }).readAs, [["stxt", "state"]], "with next sent, the tie is broken")
  // A compactor's shell, at each level that names strays: the root, the working object, a lane entry.
  const shell = (value) => parseHandoff(JSON.stringify(value), undefined, [], ids)
  const read = shell({ archiv: "Title: Working-memory redesign\nsrc/working.ts details.", workng: { objctive: "Ship it.", lanes: [{ Lane: "Build", Status: "done", Evidenc: "6bca214" }] } })
  assert.deepEqual(read.readAs, [["archiv", "archive"], ["workng", "working"], ["objctive", "objective"], ["lanes[0].Lane", "lane"], ["lanes[0].Status", "status"], ["lanes[0].Evidenc", "evidence"]])
  assert.deepEqual([read.archive, read.working.objective, read.working.lanes], ["Title: Working-memory redesign\nsrc/working.ts details.", "Ship it.", [lane("Build", "done", { evidence: "6bca214" })]])
  assert.throws(() => shell({ ...JSON.parse(raw()), retiredConstraint: [] }), /^Error: Handoff has an invalid handoff schema: unknown top-level retiredConstraint$/, "the shell's own stray, as ever")
  assert.equal(shell(JSON.parse(raw())).readAs, undefined, "nothing read, nothing reported")
})

test("a lane keeps its doneWhen until done and its evidence once done through a trimmed resend; each leaves with its status", () => {
  const prior = working({ lanes: [lane("Design", "active", { doneWhen: "both reviews are settled" }), lane("Build", "done", { evidence: "6bca214" })] })
  const settled = (lanes, replace = false) => laneEdit(lanes, prior, replace).working.lanes
  assert.deepEqual(settled([{ lane: "Design" }, { lane: "Build", status: "done" }]),
    [lane("Design", "pending", { doneWhen: "both reviews are settled" }), lane("Build", "done", { evidence: "6bca214" })], "a bare resend moves the status and nothing else")
  assert.deepEqual(settled([{ lane: "Design", status: "done", doneWhen: "read no more" }]), [lane("Design", "done")], "the commitment leaves with the status; an unnamed done lane goes")
  assert.deepEqual(settled([{ lane: "Build", status: "active", evidence: "a stale receipt" }]),
    [lane("Design", "active", { doneWhen: "both reviews are settled" }), lane("Build", "active")], "a lane reopened keeps no evidence")
  assert.deepEqual(settled([{ lane: "Docs", status: "done", doneWhen: "the README names lanes", evidence: "README L120" }, lane("Cuts", "active", { doneWhen: "the suite is green" })], true),
    [lane("Docs", "done", { evidence: "README L120" }), lane("Cuts", "active", { doneWhen: "the suite is green" })], "a new lane keeps both while written for its status")
})

test("a generated handoff only moves lanes between statuses while a main-authored edit replaces the list", () => {
  const prior = working({ lanes: [lane("Cuts", "done", { evidence: "6bca214" }), lane("Design", "active", { doneWhen: "reviews settled" }), lane("Docs", "pending")] })
  const edit = (lanes, replace = false) => laneEdit(lanes, prior, replace).working
  assert.deepEqual(edit([{ lane: "Design", status: "done", evidence: "reviews settled" }, { lane: "Build", status: "pending", doneWhen: "tests green" }]).lanes,
    [lane("Design", "done", { evidence: "reviews settled" }), lane("Docs"), lane("Build", "pending", { doneWhen: "tests green" })],
    "a named lane is updated, a new one appended, an unnamed open one kept and an unnamed done one pruned, in the prior order")
  assert.deepEqual(edit([]).lanes, [lane("Design", "active", { doneWhen: "reviews settled" }), lane("Docs")], "an empty list from a compactor drops no open lane")
  const replaced = [{ lane: "Design", status: "done", evidence: "reviews settled" }, { lane: "Build", status: "pending", doneWhen: "tests green" }]
  assert.deepEqual(edit(replaced, true).lanes, replaced, "a main-authored edit decides the list, its order included")
  assert.deepEqual(edit([], true), working(), "and can leave none: no key is written")
  assert.deepEqual(edit(undefined).lanes, prior.lanes, "an omitted field carries forward, under either author")
  assert.deepEqual(edit(undefined, true).lanes, prior.lanes)
})

test("a lane's name is read past case, spacing and a closing mark, so a resend never forks a lane; a merge keeps the spelling it was opened with", () => {
  const prior = working({ lanes: [lane("Design Review", "active", { doneWhen: "both reviews settle" })] })
  assert.deepEqual(laneEdit([{ lane: "design  review.", status: "done" }], prior).working.lanes, [lane("Design Review", "done")])
  assert.deepEqual(laneEdit([{ lane: "design review", status: "pending" }], prior).working.lanes,
    [lane("Design Review", "pending", { doneWhen: "both reviews settle" })], "the name it was opened with, the commitment it keeps")
  assert.deepEqual(laneEdit([{ lane: "design review", status: "active" }], prior, true).working.lanes,
    [lane("design review", "active", { doneWhen: "both reviews settle" })], "a main-authored edit's spelling stands")
  assert.deepEqual(laneEdit(["Docs", "docs ", { lane: "DOCS" }], undefined).refused,
    [refusal("lane", "docs", "a second entry for the same lane"), refusal("lane", "DOCS", "a second entry for the same lane")], "named as trimmed")
  assert.deepEqual(laneFindings(prior, { ...prior, lanes: [lane("design review", "active", { doneWhen: "both reviews settle" })] }), [], "a respelling leaves no lane behind")
  assert.deepEqual(laneEdit([{ lane: "Design", status: "done" }, { lane: "Design Review", status: "done" }], prior).working.lanes,
    [lane("Design Review", "done"), lane("Design", "done")], "only the same wording is the same lane")
})

test("a version is one word: a dot between two digits does not split it, so two lanes that share only a version are not one lane", () => {
  // Before 0.35.0 `0.34.4` lexed as `0 34 4` — a run of three ending both names, the loose join's own test.
  assert.equal(sameLane("Defect mining round 2 on 0.34.4", "Report and release 0.34.4"), false, "a round's first edit no longer folds into a round-1 lane by name")
  assert.equal(sameLane("Catalog as a hierarchy for 1.2.3", "Unrelated lane 1.2.3"), false, "an unrelated lane with the same version is not its predecessor")
  assert.equal(sameLane("Report and offer release", "Report and release 0.34.4"), false, "a rename this loose is not joined by a version either")
  assert.equal(sameLane("Report and offer release", "Report and release"), true, "the shorter name inside the longer's still joins")
})

test("the state renders its lanes second, one line each — status and name, then the commitment while open or the receipt once done — and no block without lanes", () => {
  const lanes = [lane("Cuts", "done", { evidence: "6bca214" }), lane("Design", "active", { doneWhen: "reviews settled" }), lane("Docs"), lane("Release", "done")]
  const rendered = renderWorking(working({ lanes, constraints: [constraint] }), "E2")
  assert.match(rendered, /^## Current working state\nObjective \(omit to carry\): Implement bounded working memory\n\nLanes:\n- done: Cuts — evidence: 6bca214\n- active: Design — done when: reviews settled\n- pending: Docs\n- done: Release\n\nKept user rules \(carry over unsent — addRules takes only rules not listed here\):\n- Do not disturb the active plugin\./)
  assert.ok(measureWorking(working({ lanes }), "E2").size > measureWorking(working(), "E2").size, "lanes count toward the budget")
  assert.doesNotMatch(renderWorking(working(), "E2"), /Lanes/, "a state without lanes renders no heading")
})

test("lane findings say what an edit did to the objective and the lanes, once; the boundary sentence names the state no next step continues from", () => {
  const before = working({ lanes: [lane("Cuts", "done", { evidence: "6bca214" }), lane("Design", "active", { doneWhen: "reviews settled" }), lane("Docs", "pending")] })
  const after = (objective, lanes) => ({ ...before, objective, lanes })
  assert.deepEqual(laneFindings(undefined, after("Ship it", [lane("Design", "done")])), ["Marked done without evidence: Design."], "a first state is checked, not compared")
  assert.deepEqual(laneFindings(before, after("Ship the polished Issue 2", [lane("Cuts", "done", { evidence: "6bca214" }), lane("Design", "done"), lane("Build")])),
    ["Objective reworded — was: \"Implement bounded working memory\". Its 1 open lane was kept.", "Open lanes that left the plan: Docs.", "Marked done without evidence: Design."])
  assert.deepEqual(laneFindings(before, after("Implement bounded working memory.", [lane("Cuts", "done", { evidence: "6bca214" }), lane("Design", "done", { evidence: "reviews settled" })])),
    ["Open lanes that left the plan: Docs."], "a closing mark is no rewording; a lane that left done took its proof with it")
  assert.deepEqual(laneFindings(before, after("Implement bounded working memory", [lane("Cuts", "done", { evidence: "6bca214" }), lane("Design", "active", { doneWhen: "reviews settled" }), lane("Docs")])),
    [], "an unchanged plan is no finding")
  const unproven = after("Implement bounded working memory", [lane("Cuts", "done", { evidence: "6bca214" }), lane("Docs", "done")])
  assert.deepEqual(laneFindings(before, unproven), ["Open lanes that left the plan: Design.", "Marked done without evidence: Docs."])
  assert.deepEqual(laneFindings(unproven, unproven), [], "a lane left done unproven is named where it happened, not at every cut after")
  const boundary = (lanes, next = ["Run isolated tests."]) => laneBoundary({ ...working(), lanes, next })
  assert.equal(boundary([]), "", "no open lane: nothing a next step continues")
  assert.equal(boundary([lane("Cuts", "done", { evidence: "6bca214" })]), "")
  assert.equal(boundary([lane("Docs"), lane("Build")]), "no lane is active while 2 lanes remain open")
  assert.equal(boundary([lane("Docs")]), "no lane is active while 1 lane remains open")
  assert.equal(boundary([lane("Docs"), lane("Design", "active")]), "")
  assert.equal(boundary([lane("Design", "active")]), "")
  assert.equal(boundary([lane("Design", "active")], []), "an active lane lists no next step")
  assert.equal(laneBoundary({ ...working(), next: [] }), "", "steps may run with no lane at all")
})

test("a reworded objective's change is an edit script of the words' runs, and the old wording whole when the script would print as long or there is no run", () => {
  // 0.62.0: the reader holds the new wording already, so a near reword says the words that moved and no more.
  assert.equal(rewordOf("Fix the build; then run the check;", "Fix the build; then run the check (done, commit 6c16c72);"), 'edits: gained "done, commit 6c16c72"')
  assert.equal(rewordOf("Ship Issue 2 fast", "Ship Issue 2"), 'edits: lost "fast"')
  // Left to right over the longest common subsequence, joined by semicolons; each run is quoted from its first
  // word to its last as written — case, spacing and a closing mark are below the comparison, not the print.
  assert.equal(rewordOf("Keep the audit quick and read every pair.", "keep the audit cheap;  read every reworded pair"), 'edits: "quick and" → "cheap"; gained "reworded"')
  assert.equal(rewordOf("check the build; then run the check for every pair in the audit", "check the build; then run the check for every pair in the audit (DONE, commit 6C16C72)"), 'edits: gained "DONE, commit 6C16C72"')
  // The shorter print, compared with the old wording whole as printed, a tie included: a short objective reads
  // better whole, and so does a restructuring.
  assert.equal(rewordOf("keep a end", "keep b end"), 'edits: "a" → "b"')
  assert.equal(rewordOf("eep a end", "eep b end"), 'was: "eep a end"')
  assert.equal(rewordOf("Ship Issue 2", "Ship Issue 2 fast"), 'was: "Ship Issue 2"')
  assert.equal(rewordOf("Implement bounded working memory", "Ship the polished Issue 2"), 'was: "Implement bounded working memory"')
  // No run to script — wordings equal past the normalisation, or nothing to quote — prints the old wording,
  // and so does a hunk holding a straight quote, which would end its quotation early.
  assert.equal(rewordOf("one keep two keep three keep four end", "ONE keep TWO keep THREE keep FOUR end"), 'was: "one keep two keep three keep four end"')
  assert.equal(rewordOf('Fix the build, then tell the user', 'Fix the build, then tell the user "it works", then run the check twice more'), 'was: "Fix the build, then tell the user"')
  assert.equal(rewordOf("Ship it", "ship  it."), 'was: "Ship it"')
  assert.equal(rewordOf("", "Ship it"), 'was: ""')
})

test("runsOf names where two lists differ, left to right over their longest common subsequence: equal lists give none, a replacement is one run, and a run at either end is closed there", () => {
  assert.deepEqual(runsOf(["a", "b"], ["a", "b"]), [], "equal lists give no run")
  assert.deepEqual(runsOf([], ["a"]), [{ lost: [0, 0], gained: [0, 1] }])
  assert.deepEqual(runsOf(["a"], []), [{ lost: [0, 1], gained: [0, 0] }])
  assert.deepEqual(runsOf(["a", "b", "c"], ["a", "b"]), [{ lost: [2, 3], gained: [2, 2] }])
  assert.deepEqual(runsOf(["a", "b"], ["a", "b", "c"]), [{ lost: [2, 2], gained: [2, 3] }])
  assert.deepEqual(runsOf(["a", "b", "c", "d"], ["a", "x", "y", "d"]), [{ lost: [1, 3], gained: [1, 3] }])
  assert.deepEqual(runsOf(["a", "b", "a"], ["a", "a"]), [{ lost: [1, 2], gained: [1, 1] }])
  assert.deepEqual(runsOf([1, 2], [11, 20]), [{ lost: [0, 2], gained: [0, 2] }])
  assert.deepEqual(runsOf([1, 2], [11, 20], (x, y) => x % 2 === y % 2), [], "what counts as equal is the caller's")
})

test("a re-sent standing rule is that rule — exact, cut-down, case-folded or merged — and containment is word-aligned", () => {
  const other = "Never force-push the main branch."
  const base = structured(working({ constraints: [constraint, other] }))
  const resends = [constraint, "Do not disturb the active plugin", "do NOT disturb the active plugin", "disturb the active plugin", `${constraint} ${other}`]
  for (const resent of resends) for (const users of [[], [user("u2", `${constraint} ${other}`)]]) {
    const parsed = parseHandoff(raw({ working: working({ constraints: [resent] }) }), base, users, ids)
    assert.deepEqual(parsed.working.constraints, [stored(constraint), stored(other)], JSON.stringify(resent))
    assert.deepEqual(parsed.refused, [], JSON.stringify(resent))
  }
  const modules = "Use go modules for every service."
  assert.deepEqual(parseHandoff(raw({ working: working({ constraints: [modules] }) }), structured(working({ constraints: ["Use go"] })), [user("u1", modules)], ids).working.constraints,
    [stored("Use go"), stored(modules, "u1")], "'use go' does not swallow a quote that merely starts with it")
  // Text beyond a standing rule is new: kept when it is a quote, refused when it is not — never dropped silently.
  const more = `${constraint} Also never squash merges.`
  const extend = (users) => parseHandoff(raw({ working: working({ constraints: [more] }) }), structured(constrained()), users, ids)
  assert.deepEqual(extend([user("u1", more)]).working.constraints, [stored(constraint), stored(more, "u1")])
  assert.deepEqual(extend([]).working.constraints, [stored(constraint)])
  assert.deepEqual(extend([]).refused, [refusal("constraint", more, UNQUOTED)])
  // A quote that repeats a standing rule's wording is the author's memory, not the user's words: it
  // counts only where the user wrote exactly that, and its refusal says so.
  const mangled = (item) => parseHandoff(raw({ working: working({ constraints: [item] }) }), structured(constrained()), [], ids).refused
  assert.deepEqual(mangled("Do not disturb the active plu"), [refusal("constraint", "Do not disturb the active plu", `not a quote from a user message: ${ECHO}`)])
  assert.deepEqual(mangled("✅"), [refusal("constraint", "✅", UNQUOTED, false)], "no word of its own: nothing to lose, no repair asked for")
})

test("references name only archived episodes, at most three; a present list replaces and an omitted one carries forward", () => {
  const ref = (id, why = "why") => ({ id, why })
  const archived = new Set(["E1", "E2", "E3", "E4"])
  const parse = (references, base) => parseHandoff(raw({ working: working({ references }) }), base, [], archived)
  const four = parse(["E1", "E2", "E3", "E4"].map((id) => ref(id)), undefined)
  assert.deepEqual(four.working.references, [ref("E1"), ref("E2"), ref("E3")])
  assert.deepEqual(four.refused, [refusal("reference", "E4", "beyond the three references kept")])
  const stray = parse([ref("src/x.ts"), ref("call_1"), ref("E1"), ref("E1")], undefined)
  assert.deepEqual(stray.working.references, [ref("E1")], "duplicates collapse")
  assert.deepEqual(stray.refused, [refusal("reference", "src/x.ts", "not an archived episode id"), refusal("reference", "call_1", "not an archived episode id")])
  assert.equal(refusedNote(stray.refused), 'reference "src/x.ts" (not an archived episode id); reference "call_1" (not an archived episode id)')
  const prior = structured(working({ references: [ref("E1", "Earlier design decision")] }))
  assert.deepEqual(parse(undefined, prior).working.references, [ref("E1", "Earlier design decision")])
  assert.deepEqual(parse([], prior).working.references, [])
})

test("state resolution chooses the selected checkpoint, not a future or reverted handoff", () => {
  const first = { id: "c1", parent: null, episode: { id: "E1", summary: "cold first", rowIDs: [] }, working: working() }
  const second = { id: "c2", parent: "c1", episode: { id: "E2", summary: "cold second", rowIDs: [] }, working: working({ objective: "Later task" }) }
  const records = new Map([["c1", first], ["c2", second]])
  assert.match(renderHandoff(resolveMemory("c2", records)), /Later task/)
  const reverted = renderHandoff(resolveMemory("c1", records))
  assert.match(reverted, /Implement bounded working memory/)
  assert.match(reverted, /Conclusions of the last cut \(E1\):\ncold first/, "the selected checkpoint's own conclusions ride with it")
  assert.doesNotMatch(reverted, /Later task|cold second|E2/)
  delete first.working
  assert.match(renderHandoff(resolveMemory("c1", records)), /cold first/)
})

test("a cut's findings follow the working state: stored with the summary and re-rendered from the record alone", () => {
  const note = 'Dropped at the cut: constraint "Keep it safe." (not a quote from a user message, and no standing rule matches it: send a rule in your own words as {rule, quote}).'
  const record = { id: "c1", parent: null, episode: { id: "E1", summary: "Title: Recall fixes\ncold note body", rowIDs: [] }, working: working(), note }
  const records = new Map([["c1", record]])
  const memory = resolveMemory("c1", records)
  assert.equal(memory.note, note)
  const state = renderWorking(working(), "E1", false, "cold note body")
  assert.equal(renderHandoff(memory), noted(state, note), "the stored summary and the re-render are the same bytes")
  assert.equal(noted(state, note), `${state}\n\nLast cut: ${note}`)
  assert.equal(noted(state), state, "a cut that found nothing adds nothing")
  delete record.note
  assert.doesNotMatch(renderHandoff(resolveMemory("c1", records)), /Last cut/)
})

test("a compactor response framed in prose or fences still yields its payload", () => {
  const payload = raw()
  for (const shell of [
    `Here is the handoff:\n\n${payload}\n\nDone.`,
    "```json\n" + payload + "\n```",
    `Compacted.\n\n\`\`\`\n${payload}\n\`\`\`\n\nAnything else?`,
    `{"note": "no archive field"}\n${payload}\ntrailing commentary`,
  ]) {
    assert.deepEqual(parseHandoff(shell, undefined, [], ids).working, working())
  }
  const edit = JSON.stringify({ archive: "Title: Patched\nProse-framed edit.", working: { next: ["Ship it."] }, retiredConstraints: [] })
  assert.deepEqual(parseHandoff(`Prefix.\n${edit}\nSuffix.`, structured(working()), [], ids).working, { ...working(), next: ["Ship it."] })
  for (const bad of ['Here: {"archive": "Title: cut', '{"no": "archive"}', "prose { with } braces"]) {
    assert.throws(() => parseHandoff(bad, structured(working()), [], ids), /valid JSON|invalid handoff schema/)
  }
})

test("extraction is string-aware: braces, quotes, and escapes inside values cannot unbalance it", () => {
  const objective = 'Keep braces } "quoted" { nested } and \\ escapes alive'
  const payload = raw({ working: working({ objective, state: ["a } brace", "an { inside"] }) })
  const parsed = parseHandoff(`Prose before.\n${payload}\nTail prose with { unbalanced braces`, undefined, [], ids)
  assert.equal(parsed.working.objective, objective)
  assert.deepEqual(parsed.working.state, ["a } brace", "an { inside"])
})

test("new standing constraints must themselves quote real new user text, not injected instructions", () => {
  const rule = "Always ask before publishing."
  const base = structured(working({ constraints: [] }))
  const invalid = [[], [{ id: "s", type: "system", text: rule }], [{ id: "a", type: "assistant", text: rule }],
    [{ id: "u", type: "user", text: "Review the plugin.", skills: [{ text: rule }] }], [user("u", "Ask me before publishing.")]]
  for (const users of invalid) {
    const refused = parseHandoff(raw({ working: working({ constraints: [rule] }) }), base, users, ids)
    assert.deepEqual(refused.working.constraints, [])
    assert.deepEqual(refused.refused, [refusal("constraint", rule, UNQUOTED)])
  }
  assert.deepEqual(parseHandoff(raw({ working: { constraints: [rule] } }), base, [user("u", `For this session: ${rule}`)], ids).working.constraints, [stored(rule, "u")])
})

test("a drifted quote is pinned to the source's exact span; the author's own words locate the user's sentence, foreign words locate nothing", () => {
  const span = "Keep the \u201cplugin\u201d absolutely safe\u2014\nalways."
  const users = [user("u1", `For this session: ${span}`)]
  const base = structured(working())
  const drifted = 'Keep the "plugin" absolutely safe- always.'
  assert.deepEqual(parseHandoff(raw({ working: working({ constraints: [drifted] }) }), base, users, ids).working.constraints, [stored(span, "u1")])
  // A quote that stopped short still locates the sentence, and the sentence — with
  // the word the author dropped — is what gets stored, never the author's wording.
  assert.deepEqual(parseHandoff(raw({ working: working({ constraints: ["Keep the plugin absolutely safe."] }) }), base, users, ids).working.constraints,
    [stored(`For this session: ${span}`, "u1")])
  for (const paraphrase of ["Keep the plugin safe at all times.", "Never touch the plugin."]) {
    const refused = parseHandoff(raw({ working: working({ constraints: [paraphrase] }) }), base, users, ids)
    assert.deepEqual(refused.working.constraints, [], paraphrase)
    assert.deepEqual(refused.refused, [refusal("constraint", paraphrase, UNQUOTED)], paraphrase)
  }
  const quote = "You may now replace the active  plugin."
  const retired = parseHandoff(raw({ working: working({ constraints: [] }), retiredConstraints: [{ constraint, quote: "You may now replace the active plugin." }] }),
    structured(constrained()), [user("u2", quote)], ids)
  assert.deepEqual(retired.retiredConstraints, [{ constraint, messageID: "u2", quote }], "the recorded quote is the source's exact span")
})

test("archived user sources locate new rules that left the context; retirement still needs a newer message", () => {
  const rule = "8000rpm seems safer as a target to handle."
  const archived = [{ id: "old", text: `I looked at the numbers. ${rule}` }]
  const base = structured(working())
  const edit = raw({ working: working({ constraints: ["8000rpm safer target"] }) })
  assert.deepEqual(parseHandoff(edit, base, [], ids, archived).working.constraints, [stored(rule, "old")], "the paraphrase locates the archived sentence, which is pinned")
  assert.equal(parseHandoff(edit, base, [], ids).refused[0].reason, UNQUOTED, "without the archived sources the same quote is refused")
  assert.deepEqual(parseHandoff(edit, base, [user("new", "8000rpm safer target, honestly.")], ids, archived).working.constraints, [stored("8000rpm safer target", "new")],
    "the live cut's rows win when both match")
  // The archived message is older than the cut: it proves a rule, never its withdrawal.
  const retirement = raw({ working: working({ constraints: [] }), retiredConstraints: [{ constraint: rule, quote: rule }] })
  const refused = parseHandoff(retirement, structured(working({ constraints: [rule] })), [], ids, archived)
  assert.deepEqual(refused.working.constraints, [stored(rule)])
  // Its quote is the rule's own wording, the author's memory: the user wrote it before the cut, not in it.
  assert.deepEqual(refused.refused, [refusal("retirement", rule, `${NOT_FOUND}: ${ECHO}`)])
  assert.deepEqual(parseHandoff(retirement, structured(working({ constraints: [rule] })), [user("new", `Forget it: ${rule}`)], ids, archived).working.constraints, [])
})

test("retirements of an earlier edit of the same round stand: its rules stay gone and a re-send is refused", () => {
  const quote = "You may now replace the active plugin."
  const earlier = { constraint, messageID: "u2", quote }
  const base = { working: working({ constraints: ["Keep the build green."] }), retired: [earlier] }
  const users = [user("u2", quote), user("u3", "Keep the build green.")]
  const kept = parseHandoff(raw({ working: working({ constraints: [] }) }), base, users, ids)
  assert.deepEqual(kept.working.constraints, [stored("Keep the build green.")])
  assert.deepEqual(kept.retiredConstraints, [earlier], "the earlier withdrawal travels with the handoff")
  const resent = parseHandoff(raw({ working: working({ constraints: [constraint, "Keep the build green."] }) }), base, users, ids)
  assert.deepEqual(resent.refused, [refusal("constraint", constraint, "retired in this handoff, so not kept")])
  assert.deepEqual(resent.working.constraints, [stored("Keep the build green.")])
  const twice = parseHandoff(raw({ working: working({ constraints: [] }), retiredConstraints: [{ constraint, quote }] }), base, users, ids)
  assert.deepEqual(twice.working.constraints, [stored("Keep the build green.")])
  // 0.34.0: a retirement sent back for a rule the base already retired is skipped — neither refused nor repeated.
  assert.deepEqual(twice.refused, [], "a rule withdrawn earlier in the round, retired again on a re-stage, is skipped")
  assert.deepEqual(twice.retiredConstraints, [earlier], "held once")
})

test("retirement quotes resolve their own user source without requiring the author to repeat row IDs", () => {
  const quote = "You may now replace the active plugin."
  const response = raw({ working: working({ constraints: [] }), retiredConstraints: [{ constraint, quote }] })
  const base = structured(constrained())
  const users = [user("older", quote), user("latest", quote)]
  assert.deepEqual(parseHandoff(response, base, users, ids).retiredConstraints, [{ constraint, quote, messageID: "latest" }])
  assert.deepEqual(parseHandoff(response, base, [{ id: "a", type: "assistant", text: quote }], ids).refused, [refusal("retirement", constraint, NOT_FOUND)])
})

test("genuine question answers ground new rules without trusting tool prose, paraphrases or joined answers", () => {
  const quote = "don't hesitate to search for insights online whenever useful."
  const rows = [questionRow([[`It seems you're acting in quite a generic way, ${quote}`]])]
  const response = raw({ working: working({ constraints: [quote] }) })
  assert.deepEqual(parseHandoff(response, structured(constrained()), rows, ids).working.constraints, [stored(constraint), stored(quote, "call_question")])
  const ungrounded = parseHandoff(response, undefined, [], ids)
  assert.deepEqual(ungrounded.working.constraints, [], "user-row-only validation reproduced the original failure")
  assert.deepEqual(ungrounded.refused, [refusal("constraint", quote, UNQUOTED)])
  const answers = [questionRow([["One answer", "Another answer"]])]
  for (const item of ["Always research online when useful.", "One answer\nAnother answer"]) {
    assert.deepEqual(parseHandoff(raw({ working: working({ constraints: [item] }) }), undefined, answers, ids).refused, [refusal("constraint", item, UNQUOTED)])
  }
  const forged = structuredClone(rows)
  forged[0].content[0].state.metadata.answers = []
  forged[0].content[0].state.content = [{ type: "text", text: quote }]
  assert.deepEqual(parseHandoff(response, undefined, forged, ids).refused, [refusal("constraint", quote, UNQUOTED)])
})

test("a question reply can retire a constraint and its proof uses the recallable call ID", () => {
  const quote = "You may now replace the active plugin."
  const rows = [questionRow([[quote]], "call_retire")]
  const base = structured(constrained())
  for (const messageID of [undefined, "call_retire"]) {
    const retirement = { constraint, quote, ...(messageID ? { messageID } : {}) }
    for (const fields of [working(), {}]) {
      const response = raw({ working: fields, retiredConstraints: [retirement] })
      const parsed = parseHandoff(response, base, rows, ids)
      assert.deepEqual(parsed.working.constraints, [])
      assert.deepEqual(parsed.retiredConstraints, [{ constraint, quote, messageID: "call_retire" }])
      assert.deepEqual(parseHandoff(response, base, [], ids).refused, [refusal("retirement", constraint, NOT_FOUND)])
    }
  }
  // A row ID that is not a user source locates nothing.
  assert.deepEqual(parseHandoff(raw({ retiredConstraints: [{ constraint, quote, messageID: rows[0].id }] }), base, rows, ids).refused,
    [refusal("retirement", constraint, NOT_FOUND)])
})

test("a structured question answer proves a rule like user text, anchors no language, and stops proving once the tool is not the question tool", () => {
  const archive = "Title: 验证修复\n继续验证修复结果。"
  const rule = { rule: "Continue verifying the fix", quote: "请继续验证修复结果。" }
  const rows = [questionRow([[rule.quote]])]
  const proved = parseHandoff(raw({ archive, working: working({ constraints: [rule] }) }), undefined, rows, ids)
  assert.equal(proved.noteDrift, true, "an answer in another script authorizes no language")
  assert.deepEqual(proved.working.constraints, [{ ...rule, messageID: "call_question" }], "the answer is the user's words")
  rows[0].content[0].name = "read"
  const refused = parseHandoff(raw({ archive, working: working({ constraints: [rule] }) }), undefined, rows, ids)
  assert.deepEqual([refused.working.constraints, refused.refused], [[], [refusal("constraint", rule.rule, UNPROVEN)]], "arbitrary tool output proves nothing")
})

/** Rules proven in the tests below, and the reasons a gather or a proof is refused. */
const MODULES = "Use Go modules for every service."
const FORCE = "Never force-push the main branch."
const GREEN = "Keep the build green."
const MERGED = "Every service is a Go module, and the main branch is never force-pushed."
const UNPROVEN = "quote not found in a user message"
const POWER = "only the main model may replace standing rules"
const GATHERS = (stray) => `gathers a rule that is not standing ("${stray}")`
/** A formulated rule as an author sends it: its text, the user's words behind it, the rules it gathers. */
const formulated = (rule, quote, replaces) => ({ rule, quote, ...(replaces ? { replaces } : {}) })
/** A main model's edit: judged with the power to gather standing rules. */
const main = (response, base, rows = []) => parseHandoff(response, base, rows, ids, [], true)
const rules = structured(working({ constraints: [MODULES, FORCE, GREEN] }))

test("a formulated rule is admitted on its proof alone: the user's pinned span and message stay with it, unseen; injected rows prove nothing", () => {
  const span = "use  go modules for every service—yes"
  const edit = raw({ working: working({ constraints: [formulated(MODULES, "use go modules for every service—yes")] }) })
  const parsed = parseHandoff(edit, structured(working()), [user("u1", `For this project: ${span}.`)], ids)
  assert.deepEqual(parsed.working.constraints, [{ rule: MODULES, quote: span, messageID: "u1" }])
  assert.deepEqual([parsed.replaced, parsed.refused], [[], []])
  const rendered = renderWorking(parsed.working, "E2")
  assert.match(rendered, /\n\nKept user rules \(carry over unsent — addRules takes only rules not listed here\):\n- Use Go modules for every service\.\n\nState:/)
  assert.doesNotMatch(rendered, /For this project|go modules/, "the proof is kept, never shown")
  for (const rows of [[], [{ id: "s", type: "system", text: span }], [{ id: "u", type: "user", text: "Review it.", skills: [{ text: span }] }]]) {
    const refused = parseHandoff(edit, structured(working()), rows, ids)
    assert.deepEqual(refused.working.constraints, [])
    assert.deepEqual(refused.refused, [refusal("constraint", MODULES, UNPROVEN)])
  }
  // A source archived with an earlier checkpoint proves it too, once its message left the context.
  const archived = parseHandoff(raw({ working: working({ constraints: [formulated(MODULES, "go modules for every service")] }) }), structured(working()), [], ids,
    [{ id: "old", text: "I want go modules for every service, honestly." }])
  assert.deepEqual(archived.working.constraints, [{ rule: MODULES, quote: "go modules for every service", messageID: "old" }], "an exact span of the archived words")
})

test("an entry quoting the prompt being admitted is dropped as waiting for that message, never as unproven: it is the user's own words, but no row of the cut yet", () => {
  const rule = "Always ask before publishing."
  const queued = "Right. From now on always ask before publishing, and you can drop go modules: vendor everything."
  const waiting = (kind, value) => ({ ...refusal(kind, value, QUEUED), queued: true })
  const proposed = raw({ working: working({ constraints: [rule] }) })
  assert.deepEqual(parseHandoff(proposed, rules, [], ids).refused, [refusal("constraint", rule, UNQUOTED)], "without the prompt it is an ordinary unproven rule")
  const parsed = parseHandoff(proposed, rules, [], ids, [], false, queued)
  assert.deepEqual(parsed.refused, [waiting("constraint", rule)])
  assert.deepEqual(parsed.working.constraints, [stored(MODULES), stored(FORCE), stored(GREEN)], "dropped all the same: nothing is kept on trust")
  assert.equal(refusedNote(parsed.refused), `constraint "${rule}" (${QUEUED})`, "still named where the next context reads what the cut dropped")
  assert.equal(needsArchive(parsed), false, "a waiting rule asks for nothing: the archive cannot hold the message it quotes")
  assert.equal(needsArchive(parseHandoff(proposed, rules, [], ids)), true, "the same rule without the prompt asks for the archive, as any rule the rows do not prove")
  assert.deepEqual(parseHandoff(proposed, rules, [user("u9", rule)], ids).working.constraints, [stored(MODULES), stored(FORCE), stored(GREEN), stored(rule, "u9")],
    "once the message is a row of the cut, the same proposal is proven")
  // A formulated rule is located by its quote and named by its rule.
  const ask = formulated("Ask before publishing.", "always ask before publishing")
  const formulatedRule = raw({ working: working({ constraints: [ask] }) })
  assert.deepEqual(parseHandoff(formulatedRule, rules, [], ids).refused, [refusal("constraint", "Ask before publishing.", UNPROVEN)])
  assert.deepEqual(parseHandoff(formulatedRule, rules, [], ids, [], false, queued).refused, [waiting("constraint", "Ask before publishing.")])
  // A quote the prompt does not hold is an ordinary refusal.
  assert.deepEqual(parseHandoff(raw({ working: working({ constraints: ["Deploy on Fridays."] }) }), rules, [], ids, [], false, queued).refused,
    [refusal("constraint", "Deploy on Fridays.", UNQUOTED)])
  // A withdrawal quoting the prompt waits the same way: the rule stays.
  const retirement = raw({ retiredConstraints: [{ constraint: MODULES, quote: "you can drop go modules" }] })
  assert.deepEqual(parseHandoff(retirement, rules, [], ids).refused, [refusal("retirement", MODULES, NOT_FOUND)])
  const held = parseHandoff(retirement, rules, [], ids, [], false, queued)
  assert.deepEqual(held.refused, [waiting("retirement", MODULES)])
  assert.deepEqual([held.retiredConstraints, held.working.constraints], [[], [stored(MODULES), stored(FORCE), stored(GREEN)]])
  // A quote that echoes a standing rule's wording counts only where the user wrote exactly that.
  const echoRule = formulated("Force pushes need a review first.", "never force-push the main branch")
  const echoed = raw({ working: working({ constraints: [echoRule] }) })
  assert.deepEqual(parseHandoff(echoed, rules, [], ids, [], false, "Fine by me: NEVER  force-push the main branch.").refused,
    [waiting("constraint", "Force pushes need a review first.")], "case and typography folded, as for a row")
  assert.deepEqual(parseHandoff(echoed, rules, [], ids, [], false, "Fine by me: don't force push main.").refused,
    [refusal("constraint", "Force pushes need a review first.", `quote not found in a user message: ${ECHO}`)], "a paraphrase of the wording proves nothing, queued or not")
})

test("a rule that gathers nothing is proven by its own words where the user wrote them: with no quote, or a failed one, the user's sentence is its proof; opposite words prove nothing", () => {
  const rule = "Deploy on Fridays.", said = "From now on we deploy on Fridays, right after the build is green."
  const standing = [stored(MODULES), stored(FORCE), stored(GREEN)], proven = [...standing, { rule, quote: said, messageID: "u3" }]
  // No quote, a quote nobody wrote, a quote that drifted: the rule's words locate the sentence, which is pinned — never the author's text.
  for (const item of [{ rule }, formulated(rule, "words no user wrote"), formulated(rule, "deploy every friday going forward")]) {
    const parsed = parseHandoff(raw({ working: working({ constraints: [item] }) }), rules, [user("u3", said)], ids)
    assert.deepEqual(parsed.working.constraints, proven, JSON.stringify(item))
    assert.deepEqual([parsed.refused, parsed.resent], [[], undefined], JSON.stringify(item))
  }
  // The located sentence must agree with the rule on negation: the user said the opposite.
  const ask = "Ask before publishing."
  const opposite = parseHandoff(raw({ working: working({ constraints: [formulated(ask, "words no user wrote")] }) }), rules, [user("u4", "You don't need to ask before publishing.")], ids)
  assert.deepEqual(opposite.refused, [refusal("constraint", ask, UNPROVEN)])
  assert.deepEqual(opposite.working.constraints, standing)
  // Where they agree, the user's sentence is the proof.
  const release = "You don't need to ask before publishing."
  const negated = parseHandoff(raw({ working: working({ constraints: [formulated("Don't ask before publishing.", "words no user wrote")] }) }), rules, [user("u4", `${release} Just ship.`)], ids)
  assert.deepEqual(negated.working.constraints, [...standing, { rule: "Don't ask before publishing.", quote: release, messageID: "u4" }])
  assert.deepEqual(negated.refused, [])
  // The rule's words in the prompt being admitted are on their way in: dropped as waiting for it, never as lost.
  const waiting = parseHandoff(raw({ working: working({ constraints: [formulated(rule, "words no user wrote")] }) }), rules, [], ids, [], false, `Right: ${said}`)
  assert.deepEqual(waiting.refused, [{ ...refusal("constraint", rule, QUEUED), queued: true }])
  assert.deepEqual(waiting.working.constraints, standing)
  // A refinement gathers, and proves its quote: its own words locate nothing for it.
  const today = "Use Go modules for every service today"
  const refinement = main(raw({ working: working({ constraints: [formulated(today, "words no user wrote", [MODULES])] }) }), rules, [user("u5", "Please use go modules for every service today.")])
  assert.deepEqual(refinement.refused, [refusal("constraint", today, UNPROVEN, false)])
  assert.deepEqual([refinement.working.constraints, refinement.replaced], [standing, []])
})

test("gathering standing rules into one is the main model's call alone: a compactor's gather is refused by name and leaves every rule standing", () => {
  const merged = { rule: MERGED, quote: MERGED, messageID: "", replaces: [MODULES, FORCE] }
  const edit = raw({ working: working({ constraints: [formulated(MERGED, "words no user wrote", [MODULES, FORCE])] }) })
  // A merge of several stands as written, its own proof: a reformulation needs no
  // quote. What it gathers leaves the standing list; the formulation joins at its end.
  const gathered = main(edit, rules)
  assert.deepEqual(gathered.working.constraints, [stored(GREEN), merged])
  assert.deepEqual(gathered.replaced, [{ by: MERGED, old: MODULES }, { by: MERGED, old: FORCE }])
  assert.deepEqual(gathered.refused, [])
  const compactor = parseHandoff(edit, rules, [], ids)
  assert.deepEqual(compactor.working.constraints, [stored(MODULES), stored(FORCE), stored(GREEN)])
  assert.deepEqual([compactor.replaced, compactor.refused], [[], [refusal("constraint", MERGED, POWER)]])
})

test("a gather names standing rules only: a stray one refuses the whole entry by name, and a rule refused for its proof gathers nothing", () => {
  const stray = main(raw({ working: working({ constraints: [formulated(MERGED, "x", [MODULES, "Deploy on Fridays."])] }) }), rules)
  assert.deepEqual(stray.refused, [refusal("constraint", MERGED, GATHERS("Deploy on Fridays."))])
  assert.deepEqual(stray.working.constraints, [stored(MODULES), stored(FORCE), stored(GREEN)])
  assert.deepEqual(stray.replaced, [])
  // A reformulation of one rule is new: it proves its quote first, and only then gathers.
  const ONE = "Every service is a Go module."
  const edit = (quote) => raw({ working: working({ constraints: [formulated(ONE, quote, [MODULES])] }) })
  const unproven = main(edit("words no user wrote"), rules, [user("u9", "Something else entirely.")])
  assert.deepEqual(unproven.refused, [refusal("constraint", ONE, UNPROVEN)])
  assert.deepEqual(unproven.working.constraints, [stored(MODULES), stored(FORCE), stored(GREEN)])
  assert.deepEqual(unproven.replaced, [])
  const proven = main(edit(MODULES), rules, [user("u9", `From now on: ${MODULES} Please.`)])
  assert.deepEqual(proven.working.constraints, [stored(FORCE), stored(GREEN), { rule: ONE, quote: MODULES, messageID: "u9", replaces: [MODULES] }])
  assert.deepEqual(proven.replaced, [{ by: ONE, old: MODULES }])
  assert.deepEqual(proven.refused, [])
})

test("one standing rule named twice in a gather — under two spellings that resolve to it — is gathered once: no other rule leaves the list, and it is no merge of several", () => {
  const other = "Use go modules for every service"
  // A merge gathers each rule once, and what it did not name stays — the last one too.
  const merged = main(raw({ working: working({ constraints: [formulated(MERGED, "words no user wrote", [other, MODULES, FORCE])] }) }), rules)
  assert.deepEqual(merged.working.constraints, [stored(GREEN), { rule: MERGED, quote: MERGED, messageID: "", replaces: [MODULES, FORCE] }])
  assert.deepEqual([merged.replaced, merged.refused], [[{ by: MERGED, old: MODULES }, { by: MERGED, old: FORCE }], []])
  // One rule named twice is a refinement of one rule: it proves its quote like any other, and gathers nothing unproven.
  const ONE = "Every service is a Go module."
  const edit = (quote) => raw({ working: working({ constraints: [formulated(ONE, quote, [MODULES, other])] }) })
  const unproven = main(edit("words no user wrote"), rules, [user("u9", "Something else entirely.")])
  assert.deepEqual(unproven.refused, [refusal("constraint", ONE, UNPROVEN)])
  assert.deepEqual([unproven.working.constraints, unproven.replaced], [[stored(MODULES), stored(FORCE), stored(GREEN)], []])
  const proven = main(edit(MODULES), rules, [user("u9", `From now on: ${MODULES} Please.`)])
  assert.deepEqual(proven.working.constraints, [stored(FORCE), stored(GREEN), { rule: ONE, quote: MODULES, messageID: "u9", replaces: [MODULES] }])
  assert.deepEqual([proven.replaced, proven.refused], [[{ by: ONE, old: MODULES }], []])
})

test("a stored rule sent back with the rules it already gathered restates itself, whoever sends it; only a further gather needs the main model", () => {
  const merged = { rule: MERGED, quote: MERGED, messageID: "", replaces: [MODULES, FORCE] }
  const base = structured(working({ constraints: [merged, stored(GREEN)] }))
  const resent = raw({ working: working({ constraints: [merged, stored(GREEN)] }) })
  for (const replace of [false, true]) {
    const again = parseHandoff(resent, base, [], ids, [], replace)
    assert.deepEqual(again.working.constraints, [merged, stored(GREEN)], `replace = ${replace}`)
    assert.deepEqual([again.replaced, again.refused], [[], []], `replace = ${replace}`)
  }
  const further = raw({ working: working({ constraints: [{ ...merged, replaces: [MODULES, FORCE, GREEN] }] }) })
  const more = main(further, base)
  assert.deepEqual(more.working.constraints, [{ ...merged, replaces: [MODULES, FORCE, GREEN] }])
  assert.deepEqual(more.replaced, [{ by: MERGED, old: GREEN }])
  const compactor = parseHandoff(further, base, [], ids)
  assert.deepEqual(compactor.working.constraints, [merged, stored(GREEN)])
  assert.deepEqual([compactor.replaced, compactor.refused], [[], [refusal("constraint", MERGED, POWER)]])
})

test("a restatement changes nothing: the standing rule keeps its text and proof through a tidy, a cut-down or a re-send, gathering or not", () => {
  const kept = { rule: MODULES, quote: "go modules, for every service", messageID: "u5" }
  const base = structured(working({ constraints: [kept, stored(FORCE)] }))
  for (const [item, replace] of [[formulated("Use Go modules for every service", "x", [MODULES]), true], [formulated("Use Go modules", "x", [MODULES]), true],
    [formulated("Use Go modules for every service.", "x"), false], [formulated("go modules", "x"), false], [MODULES, false], ["Use go modules for every service", false]]) {
    const parsed = parseHandoff(raw({ working: working({ constraints: [item] }) }), base, [], ids, [], replace)
    assert.deepEqual(parsed.working.constraints, [kept, stored(FORCE)], JSON.stringify(item))
    assert.deepEqual([parsed.replaced, parsed.refused], [[], []], JSON.stringify(item))
  }
})

test("a merge of several standing rules stands as written — its own quote, no message — and without a gather it adds nothing", () => {
  const text = `${FORCE} ${GREEN}`
  const merged = main(raw({ working: working({ constraints: [formulated(text, "words no user wrote", [FORCE, GREEN])] }) }), rules)
  assert.deepEqual(merged.working.constraints, [stored(MODULES), { rule: text, quote: text, messageID: "", replaces: [FORCE, GREEN] }])
  assert.deepEqual(merged.replaced, [{ by: text, old: FORCE }, { by: text, old: GREEN }])
  assert.deepEqual(merged.refused, [])
  for (const item of [text, formulated(text, "x")]) {
    const nothing = parseHandoff(raw({ working: working({ constraints: [item] }) }), rules, [], ids)
    assert.deepEqual(nothing.working.constraints, [stored(MODULES), stored(FORCE), stored(GREEN)])
    assert.deepEqual([nothing.replaced, nothing.refused], [[], []])
  }
  // A rule extended by new words is new: it proves the new words, and only then gathers the rule it repeats.
  const extended = "Never force-push the main branch: open a pull request instead."
  const words = "open a pull request instead of pushing straight to main"
  const edit = raw({ working: working({ constraints: [formulated(extended, words, [FORCE])] }) })
  const users = [user("u6", `Please ${words}.`)]
  assert.deepEqual(main(edit, rules, users).working.constraints, [stored(MODULES), stored(GREEN), { rule: extended, quote: words, messageID: "u6", replaces: [FORCE] }])
  assert.deepEqual(main(edit, rules, users).replaced, [{ by: extended, old: FORCE }])
  const unproven = main(edit, rules)
  assert.deepEqual(unproven.refused, [refusal("constraint", extended, UNPROVEN)])
  assert.deepEqual([unproven.working.constraints, unproven.replaced], [[stored(MODULES), stored(FORCE), stored(GREEN)], []])
})

test("a reworded rule that adds no significant word is a standing rule again, whatever its proof: the standing text and proof stay, and the re-send is named", () => {
  const said = "the stash is user work, don't force-discard it"
  const kept = { rule: "Treat the 5 unpushed commits and the stash as potential user work; do not force-discard without confirmation.", quote: said, messageID: "u5" }
  const base = structured(working({ constraints: [kept, stored(GREEN)] }))
  const reworded = "Treat unpushed commits and the stash as user work; never force-discard without confirmation."
  // Any proof — none, an unrelated user sentence, the user's own words, a quote that locates nothing, the rule's own text.
  for (const [item, users] of [[reworded, []], [reworded, [user("u9", "Something else entirely.")]], [formulated(reworded, said), [user("u9", `Please: ${said}.`)]],
    [formulated(reworded, "words no user wrote"), []], [formulated(reworded, kept.rule), []]]) {
    const parsed = parseHandoff(raw({ working: working({ constraints: [item] }) }), base, users, ids)
    assert.deepEqual(parsed.working.constraints, [kept, stored(GREEN)], JSON.stringify(item))
    assert.deepEqual(parsed.refused, [], JSON.stringify(item))
    assert.deepEqual(parsed.resent, [{ rule: reworded, standing: kept.rule }], JSON.stringify(item))
  }
  // A word of its own — a condition — is a new rule, and proves its quote like one.
  const before = "Treat unpushed commits and the stash as user work before discarding anything."
  assert.deepEqual(parseHandoff(raw({ working: working({ constraints: [formulated(before, "words no user wrote")] }) }), base, [], ids).refused, [refusal("constraint", before, UNPROVEN)])
  assert.deepEqual(parseHandoff(raw({ working: working({ constraints: [before] }) }), base, [user("u9", "Something else entirely.")], ids).refused, [refusal("constraint", before, UNQUOTED)])
})

test("under the proof that proved a standing rule a formulation may also cut it down or extend it by two words; a longer or mixed one, or the same under another proof, is a new rule on its own proof", () => {
  const said = "keep it efficient, reliable, clean, tested, documented, portable, KISS"
  const kept = { rule: "Keep it efficient, reliable, clean, tested, documented, portable, KISS.", quote: said, messageID: "u5" }
  const base = structured(working({ constraints: [kept, stored(GREEN)] }))
  const users = [user("u5", `Please ${said}, always.`)]
  const edit = (rule, quote = said, rows = users, prior = base) => parseHandoff(raw({ working: working({ constraints: [formulated(rule, quote)] }) }), prior, rows, ids)
  // A cut-down below four fifths Dice, an extension by one word, by two: the rule again, under its own proof.
  // 0.34.0: an extension is a rewording — other words, possibly another rule — and its report says so.
  for (const [rule, reworded] of [["Keep it clean and KISS"], ["Keep the work efficient, reliable, clean, tested, documented, portable, KISS.", true], ["Keep today's work efficient, reliable, clean, tested, documented, portable, KISS", true]]) {
    const parsed = edit(rule)
    assert.deepEqual(parsed.working.constraints, [kept, stored(GREEN)], rule)
    assert.deepEqual(parsed.refused, [], rule)
    assert.deepEqual(parsed.resent, [reworded ? { rule, standing: kept.rule, reworded: true } : { rule, standing: kept.rule }], rule)
  }
  // Under another proof the same cut-down is new: it stands on the quote it proves, or is refused without one.
  const cut = "Keep it clean and KISS", elsewhere = structured(working({ constraints: [{ ...kept, messageID: "u7", quote: "efficient and clean wins" }, stored(GREEN)] }))
  assert.deepEqual(edit(cut, "words no user wrote", users, elsewhere).refused, [refusal("constraint", cut, UNPROVEN, false)], "its wording is the rule's: nothing is lost when it is dropped")
  assert.deepEqual(edit(cut, said, users, elsewhere).working.constraints, [{ ...kept, messageID: "u7", quote: "efficient and clean wins" }, stored(GREEN), { rule: cut, quote: said, messageID: "u5" }])
  // Three added words still pass four fifths Dice here, and are new anyway, whatever the proof: the one
  // that proved the rule, fresh user words, or none.
  const wider = "Keep today's PCB work efficient, reliable, clean, tested, documented, portable, KISS", fresh = "keep the PCB work clean"
  assert.deepEqual(edit(wider).working.constraints, [kept, stored(GREEN), { rule: wider, quote: said, messageID: "u5" }])
  assert.deepEqual(edit(wider, "words no user wrote").refused, [refusal("constraint", wider, UNPROVEN)])
  assert.deepEqual(edit(wider, fresh, [user("u6", `Please ${fresh}.`)]).working.constraints, [kept, stored(GREEN), { rule: wider, quote: fresh, messageID: "u6" }])
  // Adding two words and dropping one is a rewording on the rule's own proof (0.34.0): the rule again,
  // reported as reworded, with the way out. A scope word narrows or widens the rule: never a mere
  // extension, it stands beside the rule on the same proof.
  const mixed = "Keep the PCB work efficient, reliable, clean, tested, documented, portable."
  assert.deepEqual(edit(mixed).working.constraints, [kept, stored(GREEN)])
  assert.deepEqual(edit(mixed).resent, [{ rule: mixed, standing: kept.rule, reworded: true }])
  // A scope word narrows or widens the rule: never a mere extension, it stands beside the rule on the same proof.
  const scoped = `${kept.rule.slice(0, -1)} only`
  assert.deepEqual(edit(scoped).working.constraints, [kept, stored(GREEN), { rule: scoped, quote: said, messageID: "u5" }])
  assert.equal(edit(scoped).resent, undefined)
})

test("a formulation that drops a negation is never the rule again on another proof or on none — it stands on the user's new words, or is refused — and the proof that proved the rule cannot turn it around", () => {
  const said = "don't force-push to main, keep the history linear"
  const kept = { rule: "Do not force-push to main: the history must stay linear.", quote: said, messageID: "u5" }
  const base = structured(working({ constraints: [kept, stored(GREEN)] }))
  const flipped = "The history must stay linear; force-push to main."
  const edit = (item, rows) => parseHandoff(raw({ working: working({ constraints: [item] }) }), base, rows, ids)
  // Another proof: the user's new words stand beside the rule they reverse, in plain sight.
  const fresh = "force-push to main"
  const reversed = edit(formulated(flipped, fresh), [user("u9", `From now on, ${fresh}.`)])
  assert.deepEqual(reversed.working.constraints, [kept, stored(GREEN), { rule: flipped, quote: fresh, messageID: "u9" }])
  assert.equal(reversed.resent, undefined)
  // No proof: refused like any new rule — formulated, or bare, where its wording is the rule's.
  assert.deepEqual(edit(formulated(flipped, "words no user wrote"), []).refused, [refusal("constraint", flipped, UNPROVEN, false)])
  assert.deepEqual(edit(flipped, []).refused, [refusal("constraint", flipped, `not a quote from a user message: ${ECHO}`)])
  // The proof that proved the rule said the opposite: the formulation is that rule cut down, and the rule stays as it is.
  const same = edit(formulated(flipped, said), [user("u5", `Please ${said}.`)])
  assert.deepEqual(same.working.constraints, [kept, stored(GREEN)])
  assert.deepEqual(same.resent, [{ rule: flipped, standing: kept.rule }])
})

test("the near-duplicate pairs named to an author are rules that re-send each other whatever their proof, either way round, at most three and in list order — never a rule beside its reverse, a sibling or a numbered step", () => {
  const plain = "Always ask before publishing.", scoped = "Always ask before publishing to npm."
  // One rule's words are all in the other's — a narrowing or a cut-down.
  for (const pair of [[plain, scoped], [plain, "Always ask before anything is published."]]) for (const order of [pair, [...pair].reverse()]) {
    assert.deepEqual(nearDuplicates(order), [order], order.join(" | "))
    assert.deepEqual(nearDuplicates(order.map((rule) => stored(rule))), [order], "stored rules pair by their text")
  }
  // Each keeps a word of its own, or turns the other around: two rules, no pair.
  for (const pair of [["Never force-push the main branch.", "Force-push the main branch."], ["Never force-push the main branch.", "Never force-push the develop branch."],
    ["Release step 1 stays in the checklist.", "Release step 2 stays in the checklist."], ["Ask before publishing.", "Ask after publishing."], [plain, "Publish nothing."]]) {
    assert.deepEqual(nearDuplicates(pair), [], pair.join(" | "))
    assert.deepEqual(nearDuplicates([...pair].reverse()), [], pair.join(" | "))
  }
  // A pair is found in list order, the earlier rule first, and three are enough to name.
  const modules = "Use go modules.", cli = "Use go modules for the CLI.", simple = "Keep it simple.", kiss = "Keep it simple, KISS."
  assert.deepEqual(nearDuplicates([stored(plain), stored(simple), stored(scoped), stored(kiss)]), [[plain, scoped], [simple, kiss]])
  assert.deepEqual(nearDuplicates([stored(plain), stored(scoped), stored(simple), stored(kiss), stored(modules), stored(cli)]), [[plain, scoped], [simple, kiss], [modules, cli]])
  const asked = "Ask me first.", releases = "Ask me first for releases."
  assert.deepEqual(nearDuplicates([stored(plain), stored(scoped), stored(simple), stored(kiss), stored(modules), stored(cli), stored(asked), stored(releases)]),
    [[plain, scoped], [simple, kiss], [modules, cli]], "a fourth pair, later in the list, is not named")
  // One rule against four later ones: three pairs are still enough.
  const feeds = ["Always ask before publishing to npm.", "Always ask before publishing to git.", "Always ask before publishing to pypi.", "Always ask before publishing to homebrew."]
  assert.deepEqual(nearDuplicates([stored(plain), ...feeds.map(stored)]), feeds.slice(0, 3).map((feed) => [plain, feed]), "a fourth pair of the same rule is not named")
  assert.deepEqual(nearDuplicates([]), [])
})

test("a new formulation gathering one rule claims a refinement: it proves its quote first, in user words other than the proof that proved the gathered rule", () => {
  const ONE = "Every service is a Go module."
  // Without a quote it is neither a re-send nor proven: refused by name, and the rule it would gather still stands.
  const bare = main(raw({ working: working({ constraints: [{ rule: ONE, replaces: [MODULES] }] }) }), rules)
  assert.deepEqual(bare.refused, [refusal("constraint", ONE, "no quote: send the user's words that state the rule")])
  assert.deepEqual([bare.working.constraints, bare.replaced], [[stored(MODULES), stored(FORCE), stored(GREEN)], []])
  const said = "go modules for every service", today = "Use Go modules for every service today"
  const kept = { rule: MODULES, quote: said, messageID: "u5" }
  const base = structured(working({ constraints: [kept, stored(GREEN)] }))
  const edit = (quote, rows) => main(raw({ working: working({ constraints: [formulated(today, quote, [MODULES])] }) }), base, rows)
  // The words that proved the gathered rule prove that rule, not a refinement: the formulation is the rule again.
  const again = edit(said, [user("u5", `Please use ${said}.`)])
  assert.deepEqual(again.working.constraints, [kept, stored(GREEN)])
  assert.deepEqual([again.replaced, again.refused], [[], []])
  assert.deepEqual(again.resent, [{ rule: today, standing: MODULES, reworded: true }])
  // New user words make the refinement stand, carrying the proof of the rule it gathered.
  const refined = edit("go modules today as well", [user("u6", "From now on, go modules today as well.")])
  assert.deepEqual(refined.working.constraints, [stored(GREEN), { rule: today, quote: "go modules today as well", messageID: "u6", replaces: [MODULES], sources: [{ id: "u5", text: said }] }])
  assert.deepEqual([refined.replaced, refined.refused, refined.resent], [[{ by: today, old: MODULES }], [], undefined])
})

test("a record older than formulations still holds: bare strings render as rules and retire on proof, and a native record renders rule texts alone", () => {
  const merged = { rule: "Every service is a Go module.", quote: "Every service is a Go module.", messageID: "", replaces: [MODULES] }
  const records = new Map([["c1", { id: "c1", parent: null, episode: { id: "E1", summary: "cold note", rowIDs: [] }, ...native([FORCE, merged]) }]])
  assert.match(renderHandoff(resolveMemory("c1", records)), /^Kept user rules \(preserve unless explicitly retired\):\n- Never force-push the main branch\.\n- Every service is a Go module\.\n\n## Episode E1/)
  const release = "Force-pushes are fine again."
  const edit = (constraint) => raw({ working: working({ constraints: [] }), retiredConstraints: [{ constraint, quote: release }] })
  const users = [user("u2", release)]
  assert.deepEqual(parseHandoff(edit(FORCE), rules, users, ids).retiredConstraints, [{ constraint: FORCE, messageID: "u2", quote: release }])
  assert.deepEqual(parseHandoff(edit(merged.rule), structured(working({ constraints: [merged, stored(FORCE)] })), users, ids).working.constraints, [stored(FORCE)])
})

test("a handoff travels whole through its shell: re-judged at the cut from the base before the edit, it merges the same way twice", () => {
  const DEPLOY = "Deploy only on Fridays."
  const release = "Green builds don't matter any more."
  const users = [user("u10", `${DEPLOY} please.`), user("u11", release)]
  const shell = raw({ archive: "Title: Rules\nTwo gathered, one released.", working: working({ objective: "Ship 0.26.0",
    constraints: [formulated(MERGED, "words no user wrote", [MODULES, FORCE]), formulated(DEPLOY, DEPLOY)], state: ["Typecheck clean."] }),
    retiredConstraints: [{ constraint: GREEN, quote: release }] })
  const first = main(shell, rules, users)
  assert.deepEqual(first, {
    archive: "Title: Rules\nTwo gathered, one released.",
    working: { objective: "Ship 0.26.0", constraints: [{ rule: MERGED, quote: MERGED, messageID: "", replaces: [MODULES, FORCE] }, { rule: DEPLOY, quote: DEPLOY, messageID: "u10" }],
      state: ["Typecheck clean."], next: ["Run isolated tests."], references: [] },
    retiredConstraints: [{ constraint: GREEN, messageID: "u11", quote: release }],
    replaced: [{ by: MERGED, old: MODULES }, { by: MERGED, old: FORCE }],
    refused: [],
  })
  assert.deepEqual(main(handoffShell(first), rules, users), first)
})

test("what an earlier attempt lost stays refused by the handoff that stands, unless that handoff settled it; nothing else carries, and nothing repeats", () => {
  const DEPLOY = "Deploy only on Fridays.", GREEN = "Never force-push the main branch."
  const lost = { kind: "constraint", value: DEPLOY, reason: UNQUOTED, lost: true }
  const unretired = { kind: "retirement", value: GREEN, reason: "no user message states the withdrawal" }
  const waiting = { ...lost, value: "Queued rule.", reason: QUEUED, queued: true }
  const stray = { kind: "reference", value: "E9", reason: "unknown reference" }
  const handoff = (refused, extra = {}) => ({ archive: "Title: Contest\nTwo attempts.", working: working(), retiredConstraints: [], replaced: [], refused, ...extra })
  // Settled: the standing handoff admits a rule of the lost wording, and retired the other.
  const settled = handoff([], { working: working({ constraints: [stored(DEPLOY)] }), retiredConstraints: [{ constraint: GREEN, messageID: "u2", quote: "Green builds don't matter any more." }] })
  assert.equal(withRefusalsOf(settled, [handoff([lost, unretired, stray])]), settled, "a rule of that wording admitted, a rule retired: nothing to add")
  // Not settled: each loss is named once, whatever the other attempt made of it.
  assert.deepEqual(withRefusalsOf(handoff([]), [handoff([lost, waiting, unretired, stray, lost])]).refused, [lost, unretired])
  assert.deepEqual(withRefusalsOf(handoff([lost]), [handoff([lost, unretired])]).refused, [lost, unretired], "what the standing handoff already refused is not said twice")
  // A rule the standing handoff keeps was not retired by an attempt that could not prove it.
  assert.deepEqual(withRefusalsOf(handoff([], { working: working({ constraints: [stored(DEPLOY)] }) }), [handoff([lost, unretired])]).refused, [unretired])
})

// 0.34.0 — a rule's identity is its proof: under the proof that proved a standing rule a formulation may
// reword it, and is then the rule again — reported, with the way out — while anything else is another rule.
test("under the proof that proved a standing rule a formulation may reword it by a word or two — the rule again, named as reworded — while a qualifier, a deadline, a fact, a looser wording or another proof makes another rule", () => {
  const said = "archive the stale PCB work, do not silently delete it"
  const kept = { rule: "Archive the stale PCB work, do not silently delete it.", quote: said, messageID: "u5" }
  const base = structured(working({ constraints: [kept, stored(GREEN)] }))
  const users = [user("u5", `Please ${said}.`)]
  const send = (items, prior, rows) => parseHandoff(raw({ working: working({ constraints: items }) }), prior, rows, ids)
  const edit = (rule, quote = said, rows = users, prior = base) => send([formulated(rule, quote)], prior, rows)
  // The measured duplicates, every one a rewording: words swapped, one added, others dropped.
  for (const rule of ["Archive stale work instead of deleting it", "Archive stale PCB work rather than silently deleting it"]) {
    assert.deepEqual(edit(rule).working.constraints, [kept, stored(GREEN)], rule)
    assert.deepEqual(edit(rule).resent, [{ rule, standing: kept.rule, reworded: true }], rule)
  }
  // A scope word rewords when it is the one word a formulation adds: instead, until, own.
  const alone = [["Iterate to production-ready.", "iterate to production-ready", "Iterate until production-ready."],
    ["Keep all data local, including the user's settings.", "keep all data local, including the user's settings", "Keep all data local, the user's own settings included."],
    ["Archive the stale PCB work, do not silently delete it.", said, "Archive stale work instead of deleting it."]]
  for (const [rule, quote, reworded] of alone) {
    const standing = { rule, quote, messageID: "u5" }
    const parsed = edit(reworded, quote, [user("u5", `${quote}, please.`)], structured(working({ constraints: [standing, stored(GREEN)] })))
    assert.deepEqual(parsed.working.constraints, [standing, stored(GREEN)], reworded)
    assert.deepEqual(parsed.resent, [{ rule: reworded, standing: rule, reworded: true }], reworded)
  }
  // One shared word is no identity: "keep it fast" and "keep it reliable" are two rules under one sentence.
  const both = "keep it fast, keep it reliable", fast = { rule: "Keep the build fast.", quote: both, messageID: "u5" }
  const reliable = edit("Keep it reliable.", both, [user("u5", `Please ${both}.`)], structured(working({ constraints: [fast, stored(GREEN)] })))
  assert.deepEqual(reliable.working.constraints, [fast, stored(GREEN), { rule: "Keep it reliable.", quote: both, messageID: "u5" }])
  assert.equal(reliable.resent, undefined)
  // A qualifier the standing text lacks, a deadline, a number, a negation, another rule's words: new, on its own proof.
  const other = (rule, standing, quote) => {
    const parsed = edit(rule, quote, [user("u5", quote)], structured(working({ constraints: [standing, stored(GREEN)] })))
    assert.deepEqual(parsed.working.constraints, [standing, stored(GREEN), { rule, quote, messageID: "u5" }], rule)
    assert.equal(parsed.resent, undefined, rule)
  }
  other("Archive stale PCB work only after user approval.", kept, said)
  other("Keep the build fast until Friday.", { ...fast, quote: "keep the build fast" }, "keep the build fast")
  other("Keep the build under 10 minutes.", { rule: "Keep the build under 5 minutes.", quote: "keep the build under 5 minutes", messageID: "u5" }, "keep the build under 5 minutes")
  other("Do not force-push to main when the history is linear.", { rule: "Force-push to main when the history is linear.", quote: "force-push to main when the history is linear", messageID: "u5" }, "force-push to main when the history is linear")
  other("Keep it simple and documented.", { ...fast, quote: "keep it fast, keep it simple and documented" }, "keep it fast, keep it simple and documented")
  // The same rewording under another proof is another rule: it stands on that proof, or is refused without one.
  const reworded = "Archive stale work instead of deleting it", elsewhere = structured(working({ constraints: [{ ...kept, messageID: "u7", quote: "the stash is user work" }, stored(GREEN)] }))
  assert.deepEqual(edit(reworded, said, users, elsewhere).working.constraints, [...elsewhere.working.constraints, { rule: reworded, quote: said, messageID: "u5" }])
  assert.equal(edit(reworded, "words no user wrote", users, elsewhere).refused[0]?.reason, UNPROVEN)
  // Two entries under one quote: the second re-sends the first.
  const pair = send([formulated(fast.rule, both), formulated("Keep the build fast and lean.", both)], structured(working({ constraints: [stored(GREEN)] })), [user("u5", `Please ${both}.`)])
  assert.deepEqual(pair.working.constraints, [stored(GREEN), fast])
  assert.deepEqual(pair.resent, [{ rule: "Keep the build fast and lean.", standing: fast.rule, reworded: true }])
  // The proof's span. A quote nested in a wide standing proof is a sibling rule's own words: with a word
  // added the entry stands apart; the same entry under the wide quote re-sends; a pure cut-down merges as ever.
  const whole = "Never push to main. Never force-push anything.", own = "Never force-push anything.", nested = "Never force-push anything."
  const wide = structured(working({ constraints: [{ rule: "Never push to main.", quote: whole, messageID: "u5" }, stored(GREEN)] })), written = [user("u5", whole)]
  const apart = edit(nested, own, written, wide)
  assert.deepEqual(apart.working.constraints, [...wide.working.constraints, { rule: nested, quote: own, messageID: "u5" }], "a sibling rule beside the wide one")
  assert.equal(apart.resent, undefined)
  assert.deepEqual(edit(nested, whole, written, wide).resent, [{ rule: nested, standing: "Never push to main.", reworded: true }], "a wider quote than the standing proof still re-sends")
  assert.deepEqual(edit("Never push", own, written, wide).resent, [{ rule: "Never push", standing: "Never push to main." }], "a pure cut-down, whatever its quote")
})

// 0.34.0 — the objective is the main model's.
test("the objective is the main model's: a generated handoff never rewrites a standing one — what it proposed instead rides to the cut's note — while with none standing, or under a main-authored edit, the handoff's wording is the objective", () => {
  const proposed = raw({ working: working({ objective: "Ship Issue 2 polished." }) })
  const kept = parseHandoff(proposed, structured(working()), [], ids)
  assert.equal(kept.working.objective, "Implement bounded working memory")
  assert.deepEqual(kept.proposed, { objective: "Ship Issue 2 polished." })
  assert.equal(parseHandoff(raw({ working: working({ objective: "Implement bounded working memory. " }) }), structured(working()), [], ids).proposed, undefined, "a closing mark is no proposal")
  // A blank objective is none: an old native record carries none, so a handoff must still establish one.
  const none = structured({ ...working(), objective: "  " })
  assert.equal(parseHandoff(proposed, none, [], ids).working.objective, "Ship Issue 2 polished.")
  const edited = main(proposed, structured(working()), [])
  assert.deepEqual([edited.working.objective, edited.proposed], ["Ship Issue 2 polished.", undefined], "a main-authored edit still decides")
})

// 0.34.0 — a lane is its name loosely.
test("a lane is its name loosely: a handoff respelling or restating a standing lane joins it — the name it was opened with and its commitment kept, the merge reported — while a sibling, an ambiguous or a done lane opens a new one, and a main edit may split", () => {
  const PROBE = "Fix: probe initrd false positive + stale watch status line", INITRD = "Fix: initramfs check (designed) + stale watch status line", bench = "no false positive on the bench"
  const prior = working({ lanes: [lane(PROBE, "active", { doneWhen: bench }), lane("Docs", "pending")] })
  const forked = laneEdit([{ lane: INITRD, status: "active" }, { lane: "Docs" }], prior)
  assert.deepEqual(forked.working.lanes, prior.lanes, "640 #631-#636: one lane, under the name it was opened with")
  assert.deepEqual(forked.merged, [[INITRD, PROBE]], "the merge is reported under both names")
  assert.deepEqual(laneFindings(working({ lanes: [lane(PROBE, "active", { doneWhen: bench })] }), working({ lanes: [lane(INITRD, "active", { doneWhen: bench })] })), [], "a respelling leaves no lane behind")
  assert.deepEqual(laneEdit([{ lane: INITRD, status: "done", evidence: "631-636" }], prior, true).working.lanes, [lane(INITRD, "done", { evidence: "631-636" })],
    "a main edit's spelling stands, over the list it decides")
  // The shorter name's words all inside the longer's: one lane — a generated widening included.
  const PARSER = "Add integration tests for the parser", BOTH = "Add integration tests for the parser and the store", STORE = "Add integration tests for the store"
  const EMPTY = "Fix parser crash on empty input", HUGE = "Fix parser crash on huge input"
  const widened = laneEdit([{ lane: BOTH, status: "active" }], working({ lanes: [lane(PARSER, "pending", { doneWhen: "coverage holds" })] }))
  assert.deepEqual(widened.working.lanes, [lane(PARSER, "active", { doneWhen: "coverage holds" })])
  assert.deepEqual(widened.merged, [[BOTH, PARSER]])
  // A prefix run is no identity, nor is a sibling template: two lanes.
  for (const [standing, sent] of [[EMPTY, HUGE], [PARSER, STORE]]) {
    const split = laneEdit([{ lane: sent, status: "active" }], working({ lanes: [lane(standing, "active")] }))
    assert.deepEqual(split.working.lanes, [lane(standing, "active"), lane(sent, "active")], `${standing} | ${sent}`)
    assert.equal(split.merged, undefined, `${standing} | ${sent}: nothing merged`)
  }
  // Two open lanes match: none is joined, the entry opens a lane of its own.
  const either = laneEdit([{ lane: "Fix parser crash", status: "active" }], working({ lanes: [lane(EMPTY), lane(HUGE)] }))
  assert.deepEqual(either.working.lanes, [lane(EMPTY), lane(HUGE), lane("Fix parser crash", "active")], "a new lane beside two untouched ones")
  assert.equal(either.merged, undefined)
  // Two loose entries in one generated list: the second is refused; a main edit may split the lane.
  const twice = laneEdit([BOTH, PARSER])
  assert.deepEqual(twice.working.lanes, [lane(BOTH)], "a generated handoff sends one lane once")
  assert.deepEqual(twice.refused, [refusal("lane", PARSER, "a second entry for the same lane")])
  assert.deepEqual(laneEdit([BOTH, PARSER], undefined, true).working.lanes, [lane(BOTH), lane(PARSER)], "both stand under a main edit")
  // A done lane is not reopened: a respelled one is new under generation, and keeps its proof under an edit.
  const DOC = "Write the design doc", RENAMED = "Write the design doc for 0.34", done = working({ lanes: [lane(DOC, "done", { evidence: "DESIGN.md :1-40" })] })
  assert.deepEqual(laneEdit([{ lane: RENAMED, status: "active" }], done).working.lanes, [lane(RENAMED, "active")], "new, and the done lane it spells is pruned")
  const renamed = laneEdit([{ lane: RENAMED, status: "done" }], done, true)
  assert.deepEqual(renamed.working.lanes, [lane(RENAMED, "done", { evidence: "DESIGN.md :1-40" })], "renamed under an edit, a done lane keeps its evidence")
  assert.deepEqual(renamed.merged, [[RENAMED, DOC]])
})

// 0.34.0 — a retired rule stays retired.
test("a retired rule stays retired: a re-send is refused with the way out, and stands again only on the user's words newer than the withdrawal — whichever author asks — and then its retirement leaves the list", () => {
  const TSC = "Run tsc before pushes.", ORIGINAL = "Always run tsc before pushes, please.", WITHDRAWN = "Drop the tsc rule for now."
  const retirement = { constraint: TSC, messageID: "u2", quote: WITHDRAWN }
  const base = { working: working({ constraints: [stored(GREEN)] }), retired: [retirement] }
  const archived = [{ id: "u1", text: ORIGINAL }, { id: "u2", text: WITHDRAWN }]
  const propose = (rows, quote = "run tsc before pushes", sources = archived, replace = false) =>
    parseHandoff(raw({ working: working({ constraints: [formulated(TSC, quote)] }) }), base, rows, ids, sources, replace)
  const wayOut = `retired on the user's words "${WITHDRAWN}"; quote the user's newer words to restore it`
  // The original quote never restores it: the user wrote those words before the withdrawal.
  const again = propose([user("u3", "Something else entirely.")])
  assert.deepEqual(again.refused, [refusal("constraint", TSC, wayOut)])
  assert.deepEqual([again.working.constraints, again.retiredConstraints, again.restored], [[stored(GREEN)], [retirement], undefined])
  // The user's newer words do: in this cut's rows, archived by a later record, or the same words restated.
  const AGAIN = "Run tsc before pushes again."
  const againWords = [user("u3", AGAIN)], restated = [user("u3", ORIGINAL)]
  for (const [rows, sources, quote, messageID, replace] of [[againWords, archived, AGAIN, "u3", false], [[], [...archived, { id: "u4", text: AGAIN }], AGAIN, "u4", false],
    [restated, archived, "run tsc before pushes", "u3", false], [againWords, archived, AGAIN, "u3", true]]) {
    const restored = propose(rows, quote, sources, replace)
    assert.deepEqual(restored.refused, [], messageID)
    assert.deepEqual([restored.restored, restored.retiredConstraints], [[TSC], []], messageID)
    assert.deepEqual(restored.working.constraints, [stored(GREEN), { rule: TSC, quote, messageID }], messageID)
  }
  // A withdrawal whose message the corpus no longer holds: this cut's rows are newer than it, an archived quote is not.
  const gone = [{ id: "u1", text: ORIGINAL }]
  assert.deepEqual(propose([], "run tsc before pushes", gone).refused, [refusal("constraint", TSC, wayOut)])
  assert.deepEqual(propose([user("u9", ORIGINAL)], "run tsc before pushes", gone).restored, [TSC])
  // Retired and re-proposed in one handoff: the retirement wins, whatever proves the entry.
  const same = parseHandoff(raw({ working: working({ constraints: [formulated(TSC, "run tsc before pushes")] }), retiredConstraints: [{ constraint: TSC, quote: WITHDRAWN }] }),
    structured(working({ constraints: [stored(TSC), stored(GREEN)] })), [user("u2", WITHDRAWN)], ids, gone)
  assert.deepEqual([same.refused, same.working.constraints, same.retiredConstraints], [[refusal("constraint", TSC, "retired in this handoff, so not kept")], [stored(GREEN)], [retirement]])
  // A staged list continued twice holds each retirement once.
  const rows = [user("u2", "You may now replace the active plugin."), user("u3", "Force-pushes are fine again.")]
  const standing = structured(working({ constraints: [constraint, FORCE, GREEN] })), list = [{ constraint, quote: "You may now replace the active plugin." }]
  const first = main(raw({ working: working({ constraints: [] }), retiredConstraints: list }), standing, rows)
  const continued = [...list, { constraint: FORCE, quote: "Force-pushes are fine again." }]
  const second = main(raw({ working: working({ constraints: [] }), retiredConstraints: continued }), { ...standing, retired: first.retiredConstraints }, rows)
  const third = main(raw({ working: working({ constraints: [] }), retiredConstraints: continued }), { ...standing, retired: second.retiredConstraints }, rows)
  for (const staged of [second, third]) {
    assert.deepEqual(staged.retiredConstraints, [{ constraint, messageID: "u2", quote: "You may now replace the active plugin." }, { constraint: FORCE, messageID: "u3", quote: "Force-pushes are fine again." }])
    assert.deepEqual([staged.refused, staged.working.constraints], [[], [stored(GREEN)]])
  }
})
