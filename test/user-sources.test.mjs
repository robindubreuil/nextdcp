import assert from "node:assert/strict"
import test from "node:test"
import { matchSource, questionSource, userSources } from "../src/user-sources.ts"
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
