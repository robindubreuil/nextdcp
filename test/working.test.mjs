import assert from "node:assert/strict"
import test from "node:test"
import { anchored, budgetFailure, episodeNote, handoffShell, LANGUAGE_FAILURE, measureWorking, parseHandoff, refusedNote, renderWorking } from "../src/working.ts"
import { renderHandoff, resolveMemory, noted } from "../src/memory.ts"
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
const refusal = (kind, value, reason) => ({ kind, value, reason })
const UNQUOTED = "not a quote from a user message, and no standing rule matches it"
const NOT_FOUND = "quote not found in a user message of this cut"
const MALFORMED = "malformed: {constraint, quote} strings, quote non-empty, optional messageID"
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

test("a CJK note needs a user message in that language; a Title line in either language is canonicalized; the refusal is named", () => {
  const drift = (archive, users = [], base, archived = []) => parseHandoff(raw({ archive }), base, users, ids, archived).drift === true
  const archive = "Title: 修复会话标签\n调查并修复了对话层污染问题。"
  assert.ok(drift(archive) && drift("标题：修复会话标签\n正文内容。"), "no user message is CJK prose")
  const cjk = [user("u1", "请调查并修复对话层污染问题。")]
  assert.equal(parseHandoff(raw({ archive }), undefined, cjk, ids).archive, archive)
  for (const label of ["标题：修复会话标签", "标题: 修复会话标签", "title: 修复会话标签"]) {
    assert.equal(parseHandoff(raw({ archive: `${label}\n正文内容。` }), undefined, cjk, ids).archive, "Title: 修复会话标签\n正文内容。", label)
  }
  assert.equal(parseHandoff(raw({ archive }), undefined, [], ids, cjk).archive, archive, "a user message an earlier cut archived anchors the language too")
  assert.equal(drift(archive, [user("u1", "Please continue.")]), true, "an English user message anchors nothing")
  assert.equal(drift(archive, [], structured(working({ objective: "调查并修复对话层污染问题" }))), true, "a state a model wrote is no evidence")
  assert.throws(() => anchored(parseHandoff(raw({ archive }), undefined, [], ids)), (error) => error.message === LANGUAGE_FAILURE)
  assert.equal(anchored(parseHandoff(raw({ archive }), undefined, cjk, ids)).archive, archive)
})

test("a CJK task keeps its language through archived user messages, not through the state a model wrote, with fields sent or omitted", () => {
  for (const [objective, archive] of [
    ["调查并修复对话层污染问题", "Title: 修复会话标签\n继续调查并验证修复结果。"],
    ["会話の履歴を修正してください", "Title: 履歴の修正\n引き続き修正と検証を行いました。"],
  ]) {
    const base = structured(working({ objective })), archived = [user("u1", objective)]
    for (const users of [[], [user("u2", "continue")]]) {
      assert.equal(parseHandoff(raw({ archive }), base, users, ids).drift, true, "the inherited objective is no evidence")
      assert.equal(parseHandoff(raw({ archive }), base, users, ids, archived).archive, archive)
      assert.equal(parseHandoff(raw({ archive, working: {} }), base, users, ids, archived).archive, archive)
    }
  }
})

test("a native summary is no evidence at all: neither for the note's language nor for a withdrawal", () => {
  const archive = "Title: 验证修复\n继续验证修复结果。"
  const quote = "You may now replace the active plugin."
  const base = native([constraint]), archived = [{ id: "old", text: "调查并修复了对话层污染问题。" }]
  assert.equal(parseHandoff(raw({ archive }), base, [], ids, archived).archive, archive)
  assert.equal(parseHandoff(raw({ archive }), base, [], ids).drift, true)
  assert.deepEqual(parseHandoff(raw({ working: working({ constraints: [] }) }), base, [], ids, archived).working.constraints, [stored(constraint)],
    "the rules a native checkpoint left are the standing rules")
  const refused = parseHandoff(raw({ archive, working: working({ constraints: [] }), retiredConstraints: [{ constraint, messageID: "native", quote }] }), base, [], ids, archived)
  assert.deepEqual(refused.working.constraints, [stored(constraint)])
  assert.deepEqual(refused.refused, [refusal("retirement", constraint, NOT_FOUND)], "an archived message proves a rule, never its withdrawal")
})

test("CJK identifiers and fullwidth punctuation do not count as prose-language drift", () => {
  for (const archive of [
    "Title: Export fixes\nUpdated src/非常に長い日本語の識別子.ts and verified the exported symbol.",
    "Title: Export fixes\nPreserved `非常に長い日本語の識別子` exactly in the generated declaration.",
    "Title: Export fixes\nVerified exports（including the public entrypoint）.",
  ]) assert.equal(parseHandoff(raw({ archive }), structured(working()), [], ids).archive, archive)
})

test("budget counts the entire rendered state; the overage report is exact and canonical", () => {
  const value = working({ references: [{ id: "E1", why: "Earlier design decision" }] })
  const rendered = renderWorking(value, "E2", true)
  const { size } = measureWorking(value, "E2", true)
  assert.equal(size, Math.round(rendered.length / 4), "headings, constraints, references and gap notices all count")
  assert.equal(budgetFailure(size, size - 1), `Working state exceeds its budget (${size} > ${size - 1} estimated tokens); active constraints were not truncated`)
})

test("malformed or incomplete responses fail closed without leaking output", () => {
  for (const response of ["", "not JSON secret-token", "{}", raw({ extra: "ignored?" }), raw({ archive: "" }), raw({ archive: "x", working: [] })]) {
    assert.throws(() => parseHandoff(response, undefined, [], ids), (error) => !error.message.includes("secret-token"))
  }
  for (const [invalid, problem] of [
    [null, "working must be an object"], [[], "working must be an object"], [{ ...working(), unknown: "x" }, "unknown field unknown"],
    [working({ objective: "" }), "objective must be text"], [working({ state: [""] }), "state must be a string list"],
    [working({ constraints: "not a list" }), "constraints must be a list of rules {rule, quote, replaces?} or user quotes"],
    [working({ constraints: [{ rule: "A rule without proof." }] }), "constraints must be a list of rules {rule, quote, replaces?} or user quotes"],
    [working({ constraints: [{ rule: "A rule.", quote: "proof", replaces: "one rule, not a list" }] }), "constraints must be a list of rules {rule, quote, replaces?} or user quotes"],
    [working({ constraints: [{ rule: "", quote: "proof" }] }), "constraints must be a list of rules {rule, quote, replaces?} or user quotes"],
    [working({ references: [{ id: "E1" }] }), "references must be a list of {id, why} pairs"],
  ]) {
    // A malformed present field fails the whole handoff; a prior state never patches it.
    assert.throws(() => parseHandoff(raw({ working: invalid }), structured(working()), [], ids),
      (error) => error.message.startsWith("Handoff has an invalid handoff schema: ") && error.message.endsWith(problem), problem)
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
    const required = /Handoff has an invalid handoff schema: working\.objective is required because no prior working state can supply it/
    assert.throws(() => parseHandoff(raw({ working: {} }), base, [], ids), required)
  }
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
  for (const item of ["Do not disturb the active plu", "✅"]) {
    const mangled = parseHandoff(raw({ working: working({ constraints: [item] }) }), structured(constrained()), [], ids)
    assert.deepEqual(mangled.refused, [refusal("constraint", item, UNQUOTED)], JSON.stringify(item))
  }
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
  const note = 'Dropped at the cut: constraint "Keep it safe." (not a quote from a user message, and no standing rule matches it).'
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
  assert.deepEqual(refused.refused, [refusal("retirement", rule, NOT_FOUND)])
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
  assert.deepEqual(twice.refused, [refusal("retirement", constraint, "not a current standing rule")],
    "a rule withdrawn earlier in the round cannot be withdrawn twice")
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

test("structured question answers count as user-language evidence, unlike arbitrary tool output", () => {
  const archive = "Title: 验证修复\n继续验证修复结果。"
  const rows = [questionRow([["请继续验证修复结果。"]])]
  assert.equal(parseHandoff(raw({ archive }), undefined, rows, ids).archive, archive)
  assert.equal(parseHandoff(raw({ archive, working: {} }), structured(working()), rows, ids).archive, archive)
  rows[0].content[0].name = "read"
  assert.equal(parseHandoff(raw({ archive }), structured(working()), rows, ids).drift, true)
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
  assert.match(rendered, /\n\nUser constraints:\n- Use Go modules for every service\.\n\nState:/)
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

test("a record older than formulations still holds: bare strings render as rules and retire on proof, and a native record renders rule texts alone", () => {
  const merged = { rule: "Every service is a Go module.", quote: "Every service is a Go module.", messageID: "", replaces: [MODULES] }
  const records = new Map([["c1", { id: "c1", parent: null, episode: { id: "E1", summary: "cold note", rowIDs: [] }, ...native([FORCE, merged]) }]])
  assert.match(renderHandoff(resolveMemory("c1", records)), /^Applicable user constraints \(preserve unless explicitly retired\):\n- Never force-push the main branch\.\n- Every service is a Go module\.\n\n## Episode E1/)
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
