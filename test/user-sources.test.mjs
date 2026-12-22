import assert from "node:assert/strict"
import test from "node:test"
import { echoesRule, matchSource, questionSource, userSources } from "../src/user-sources.ts"
import { questionRow } from "./support/question.ts"

test("human sources include user text and separate completed question answers with durable call IDs", () => {
  const row = questionRow([["  Exact free-form reply.  ", "Selected option"], [], ["", " ", "Another answer"]])
  const before = structuredClone(row)
  assert.deepEqual(userSources([{ id: "user", type: "user", text: "Direct request" }, row]), [
    { id: "user", text: "Direct request" },
    { id: "call_question", text: "  Exact free-form reply.  " },
    { id: "call_question", text: "Selected option" },
    { id: "call_question", text: "Another answer" },
  ])
  assert.deepEqual(row, before, "normalization must not rewrite the host's archived original")
})

test("tool input, rendered output, unrelated metadata and assistant or injected prose are not human sources", () => {
  const quote = "Always ask before publishing."
  const source = questionRow([[quote]])
  for (const mutate of [
    (row) => { row.type = "system" }, (row) => { row.type = "synthetic" },
    (row) => { row.content[0].type = "text" }, (row) => { row.content[0].name = "read" },
    (row) => { row.content[0].name = "mcp.question" }, (row) => { row.content[0].id = "" },
    (row) => { row.content[0].state.status = "running" }, (row) => { row.content[0].state.status = "error" },
    (row) => { delete row.content[0].state.metadata },
    (row) => { row.content[0].state.metadata = { output: { answers: [[quote]] } } },
  ]) {
    const row = structuredClone(source)
    mutate(row)
    row.text = quote
    row.content[0].state.content = [{ type: "text", text: quote }]
    row.content[0].state.input = { questions: [{ question: quote }] }
    assert.deepEqual(userSources([row]), [])
  }
  assert.deepEqual(userSources([{ id: "user", type: "user", files: [{ text: quote }], skills: [{ text: quote }] },
    { id: "assistant", type: "assistant", content: [{ type: "text", text: quote }] }]), [])
})

test("malformed structured answers fail closed instead of coercing or trusting their text", () => {
  for (const answers of [undefined, null, "reply", ["reply"], [[42]], [[{ text: "reply" }]], [["reply"], null], [[["reply"]]]]) {
    const row = questionRow([])
    row.content[0].state.metadata.answers = answers
    assert.equal(questionSource(row.content[0]), undefined)
    assert.deepEqual(userSources([row]), [])
  }
  for (const part of [null, "question", {}, { type: "tool", name: "question", id: "call_q", state: null }])
    assert.equal(questionSource(part), undefined)
  assert.deepEqual(userSources([{ id: "bad", type: "assistant", content: null }]), [])
})

test("quotes are locators: the resolved span is the source's own text, not the author's", () => {
  const span = "Keep the \u201cplugin\u201d safe\u2014\nalways."
  const users = userSources([{ id: "u1", type: "user", text: `For this session: ${span}` }, { id: "u2", type: "user", text: `Note: ${span}` }])
  assert.deepEqual(matchSource(users, span), { id: "u2", text: span }, "an exact quote pins the identical span; the latest source wins")
  assert.deepEqual(matchSource(users, 'Keep the "plugin" safe- always.'), { id: "u2", text: span }, "whitespace and typography drift resolves to the source span")
  assert.deepEqual(matchSource(users, 'Keep the "plugin" safe- always.', "u1"), { id: "u1", text: span }, "messageID restricts resolution")
  assert.equal(matchSource(users, 'Keep the "plugin" safe- always.', "nobody"), undefined, "an out-of-scope source stays silent")
  assert.equal(matchSource(users, "Keep the plugin safe at all times."), undefined, "a paraphrase with foreign words has no span")
  assert.equal(matchSource(users, "  \t "), undefined, "an empty locator resolves nothing")
})

test("strict location folds case and stops at the folded match: a quote that may echo a rule's wording still finds the user's words over a capital, and nothing looser", () => {
  const users = [{ id: "u1", text: "Please KEEP the build green." }]
  assert.deepEqual(matchSource(users, "keep the build green", undefined, false), { id: "u1", text: "KEEP the build green" }, "the user's capitals are pinned, not the author's")
  assert.deepEqual(matchSource(users, "keep the build green"), { id: "u1", text: "Please KEEP the build green." }, "the loose lanes pin the sentence these words sit in")
  assert.equal(matchSource(users, "keep the build green always", undefined, false), undefined, "a word the user never wrote finds nothing strictly")
  assert.deepEqual(matchSource(users, "keep the build green always"), { id: "u1", text: "Please KEEP the build green." }, "where the loose lanes would have located it")
  assert.deepEqual(matchSource([{ id: "u1", text: "Please keep the build green." }], "KEEP the build green", undefined, false), { id: "u1", text: "keep the build green" },
    "the author's capitals fold too: the user's own casing is what gets pinned")
})

test("a quote echoes a rule when four fifths of its words — counted as a multiset — are the words of one rule", () => {
  const rules = ["Do not disturb the active plugin.", "Never force-push the main branch."]
  assert.equal(echoesRule("Do not disturb the active plu", rules), true, "five of six words: the author's memory of the rule, its last word misspelt")
  assert.equal(echoesRule("Never disturb the plugin.", rules), false, "three of four words is under the bar, and words spread over two rules echo neither")
  assert.equal(echoesRule("disturb disturb disturb disturb the plugin", rules), false, "a word counts as often as the rule says it")
  assert.equal(echoesRule("✅", rules), false, "no words echo nothing")
  assert.equal(echoesRule("Never force-push the main", rules), true, "all five words")
  assert.equal(echoesRule("Never force-push the mainline", rules), true, "four of five words is at the bar")
  assert.equal(echoesRule("Never force-push the mainline deploys", rules), false, "four of six words is under it")
  assert.equal(echoesRule("Do not force-push the plugin.", rules), false, "words spread over two rules echo neither, even together")
})

test("a quote with words dropped or skipped locates the user's sentence: its words in order, inside a bounded window", () => {
  const rule = "8000rpm seems safer as a target to handle."
  assert.deepEqual(matchSource([{ id: "u1", text: `I looked at the numbers. ${rule}` }], "8000rpm safer target"), { id: "u1", text: rule },
    "a cut-down paraphrase locates the sentence, and the sentence — with the words the author dropped — is what gets pinned")
  assert.deepEqual(matchSource([{ id: "u1", text: "Let's not over-engineer this. Keep it simple, KISS." }], "kiss"), { id: "u1", text: "Keep it simple, KISS." },
    "a lone word locates only when it is long enough to be distinctive")
  assert.equal(matchSource([{ id: "u1", text: "Keep it simple." }], "IT"), undefined, "a short lone word is too easily confused to locate anything")
  const spread = "Keep the build green and never force-push the main branch of the repository, because the plugin there is protected."
  assert.equal(matchSource([{ id: "u1", text: spread }], "keep plugin"), undefined, "words too far apart are not one quote")
})

test("a quote with a word substituted locates a window sharing four fifths of its words — never fewer, and never a short quote", () => {
  assert.deepEqual(matchSource([{ id: "u1", text: "Use go modules in every service." }], "Use go modules for every service."), { id: "u1", text: "Use go modules in every service." })
  assert.equal(matchSource([{ id: "u1", text: "Ask me before publishing." }], "Always ask before publishing."), undefined, "three of four words is below the bar")
  assert.equal(matchSource([{ id: "u1", text: "Use go modules." }], "Use npm packages."), undefined, "a quote under four words does not qualify")
})

test("a loose hit pins the user's whole sentence or list item, markers stripped; a long sentence yields the hit's own clauses; the latest source wins", () => {
  const users = [{ id: "u1", text: "Two rules:\n- Never force-push the main branch.\n- Keep the build green." }]
  assert.deepEqual(matchSource(users, "never force-push branch"), { id: "u1", text: "Never force-push the main branch." })
  assert.deepEqual(matchSource(users, "keep build green"), { id: "u1", text: "Keep the build green." }, "a list item is a sentence; its marker is not pinned")
  const long = "I spent the whole morning on the intake manifold and the throttle bodies, and after checking the torque figures twice against the workshop manual I think the 8000rpm redline seems safer as a target to handle, though the valvetrain still needs a careful look before you call it done and move on."
  assert.ok(long.length > 240)
  assert.deepEqual(matchSource([{ id: "u1", text: long }], "8000rpm safer target"),
    { id: "u1", text: "and after checking the torque figures twice against the workshop manual I think the 8000rpm redline seems safer as a target to handle" },
    "a sentence past 240 characters pins the hit's own clauses")
  const both = [{ id: "a", text: "Always ask before publishing anything." }, { id: "b", text: "Please ask before publishing to npm." }]
  assert.deepEqual(matchSource(both, "ask publishing"), { id: "b", text: "Please ask before publishing to npm." }, "the latest matching source wins")
})

test("a quote locates in any script by what it says, not its typography, and pins the user's own span; a quote that is no words locates nothing", () => {
  // 0.34.4: the checkpoint is written in English and quotes stay verbatim, so the locator
  // reads every script: quote marks and dashes are classes, full-width forms are their ASCII
  // kin, the optional points of Arabic, Hebrew and Syriac and invisible controls vanish, an
  // unspaced script ignores spacing. Strict folds case and nothing else — where only spacing
  // beside a mark differs, the loose lanes still pin the user's sentence.
  const users = [{ id: "u1", text: "" }]
  // A folded lane pins the quote's own span — it ends where the quote ends, before a
  // closing mark the author left out — and the last loose step pins the whole sentence
  // (the fourth element, default the source). The third is the strict lane's pin: true
  // when it is the loose one, false when strict misses, else the text it pins.
  for (const [source, quote, strict, pinned = source] of [
    ["Bleib einfach und mach es „richtig“, nicht schnell.", `Bleib einfach und mach es "richtig", nicht schnell.`, true],
    ["Mets à jour la doc « avant » de publier.", `Mets à jour la doc "avant" de publier.`, false],
    ["¿Ya está listo el paquete?", "Ya está listo el paquete", true, "Ya está listo el paquete"],
    ["保持简洁，不要过度设计。", "保持简洁,不要过度设计.", true],
    ["遵守「最小改动」的原则", "遵守'最小改动'的原则", true],
    ["请保持简洁可靠，不要过度设计。", "请保持 简洁可靠，不要过度设计。", true],
    ["保持 v2.0 兼容", "保持v2.0兼容", true],
    ["保持Ｖ２．０兼容", "保持v2.0兼容", true],
    ["保持 v2.0\u00a0兼容", "保持 v2.0 兼容", true],
    ["シンプルに保つこと。", "シンプルに保つこと", true, "シンプルに保つこと"],
    ["간단하게 유지해 주세요.", "간단하게 유지해 주세요", true, "간단하게 유지해 주세요"],
    ["Держи это просто.", "держи это просто", "Держи это просто"],
    ["Держи «это» просто.", `Держи "это" просто.`, true],
    ["Keep it KISS — really.", "Keep it KISS-really.", false],
    ["ทำให้เรียบง่ายและตรวจสอบได้", "ทำให้เรียบง่าย และตรวจสอบได้", true],
    ["اجعله بسيطًا وموثوقًا.", "اجعله بسيطا وموثوقا", true, "اجعله بسيطًا وموثوقًا"],
    ["Keep it simple 🙂 and ship", "Keep it simple and ship", false],
  ]) {
    users[0].text = source
    assert.deepEqual(matchSource(users, quote), { id: "u1", text: pinned }, `${quote} pins the user's span`)
    assert.deepEqual(matchSource(users, quote, undefined, false), strict ? { id: "u1", text: strict === true ? pinned : strict } : undefined, `${quote}, strictly`)
  }
  // A dropped word is no quote, and a part is never apart: spacing beside a word's edge
  // stays that edge in a spaced script.
  assert.equal(matchSource([{ id: "u1", text: "请保持简洁可靠，不要过度设计。" }], "请保持简洁 不要过度设计"), undefined)
  assert.equal(matchSource([{ id: "u1", text: "Keep it apart from the rest." }], "a part"), undefined)
  // No words: points, controls, punctuation or emoji alone, or whitespace — never a proof.
  const mixed = [{ id: "u1", text: "اجعله بسيطًا. Done 🙂 —" }]
  for (const quote of ["\u064b", " \u064b ", "🙂", ".", "—", " \u00a0\u3000 "]) {
    for (const loose of [true, false]) assert.equal(matchSource(mixed, quote, undefined, loose), undefined, JSON.stringify(quote))
  }
})

test("a quote in the author's other words locates by its content stems — four fifths in order, inside the shortest run at most twice as long — and pins the user's own sentence", () => {
  // Eight review sessions sent 33 rules after their cut in other words than the brief's; the
  // word lanes left 18 unlocated and the rule set was lost. Here a quote is the user's when four
  // fifths of its content stems lie in order inside the shortest run of the source's stems at
  // most twice as long: an inflection, a word swapped or added, a clause out of two sentences.
  const brief = [
    "Rules: do not edit any file in the repo. Verify every claim against the code before writing it down; a finding without file:line evidence is worthless.",
    "Never allocate past 8 GB — the machine has other work.",
    "Write /tmp/opencode/r/report.md with numbered findings, each tagged blocker / should-fix / nit.",
    "Finding zero bugs is good; report what you found.",
  ].join("\n")
  const users = [{ id: "u1", text: brief }]
  for (const [quote, pinned] of [
    ["Do not edit the repo; findings only", "Rules: do not edit any file in the repo. Verify every claim against the code before writing it down; a finding without file:line evidence is worthless."],
    ["Never allocate past 8 GB in any experiment", "Never allocate past 8 GB — the machine has other work."],
    ["Writing the reports with numbered findings", "Write /tmp/opencode/r/report.md with numbered findings, each tagged blocker / should-fix / nit."],
  ]) {
    assert.deepEqual(matchSource(users, quote), { id: "u1", text: pinned }, quote)
    assert.equal(matchSource(users, quote, undefined, false), undefined, `${quote}: a paraphrase never locates strictly`)
  }
  // An inflection is the same word; the shortest run wins, so a rule stated twice pins its nearest words.
  const twice = [{ id: "u1", text: "Report every finding with file evidence. Do not skip the tests.\nReport findings with file:line evidence, always." }]
  assert.deepEqual(matchSource(twice, "reporting findings with file evidence"), { id: "u1", text: "Report findings with file:line evidence, always." })
})

test("the loose lanes agree on a negation and stay out of short quotes, copies and invented rules", () => {
  const users = [{ id: "u1", text: "You MAY run one test file at a time (`node --test test/x`). The repository is yours to read. Keep the repo read-only: never edit any file in the repository." }]
  // A negated quote needs a negated window, in the word lanes as in the stem lane: "never run" is not
  // the user's "MAY run" — the negation is never the word that was substituted.
  assert.equal(matchSource(users, "Never run one test file at a time"), undefined, "the user allowed what the quote forbids")
  assert.deepEqual(matchSource([{ id: "u1", text: "You may run one test file at a time." }], "Never run two test files at a time"), undefined, "seven of eight words shared, the eighth the negation")
  assert.deepEqual(matchSource(users, "Never edit any file in the repository"), { id: "u1", text: "Keep the repo read-only: never edit any file in the repository." })
  // The reverse needs nothing: a quote without a negation pins the user's negated sentence, and that sentence is the rule.
  assert.deepEqual(matchSource(users, "edit any file in that repository"), { id: "u1", text: "Keep the repo read-only: never edit any file in the repository." })
  // Under three stems a quote is too easily anyone's; loose off, the lane is shut with the others.
  assert.equal(matchSource(users, "No sudo"), undefined, "two stems")
  assert.equal(matchSource(users, "Never edit any file in that repository", undefined, false), undefined, "strict location stops at the folded match")
  // An invented rule finds no run: its words are elsewhere, in another order, or absent.
  for (const quote of ["Commit after every change", "Always ask before publishing", "Never kill a process", "Never modify the repository", "Write the report in French"]) {
    assert.equal(matchSource(users, quote), undefined, quote)
  }
})

test("a blob of millions of one character is no echo of any rule, never a throw", () => {
  // An unbounded word regex overflows V8's regexp stack on a run past some four million two-byte characters.
  assert.equal(echoesRule("ж".repeat(4_500_000), ["Never force-push the main branch."]), false)
})
