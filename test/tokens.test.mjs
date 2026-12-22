import assert from "node:assert/strict"
import test from "node:test"
import { messageTokens, partTokens, tokens } from "../src/tokens.ts"

const msg = (role, ...content) => ({ role, content })

test("token estimates count CJK scripts per character while keeping chars/4 elsewhere", () => {
  assert.equal(tokens("plain ascii text"), Math.round("plain ascii text".length / 4))
  assert.equal(tokens(""), 0)
  // Accented Latin still costs chars/4; only Han, kana and hangul count as one token each.
  assert.equal(tokens("café ☕ naïve"), Math.round("café ☕ naïve".length / 4))
  assert.equal(tokens("日本語"), 3)
  assert.equal(tokens("ひらがなカタカナ"), 8)
  assert.equal(tokens("한국어"), 3)
  assert.equal(tokens("中文english混合"), 2 + Math.round("english".length / 4) + 2)
  // Astral-plane Han (surrogate pairs) count once per character, not once per UTF-16 unit.
  assert.equal(tokens("𠀀𠀁"), 2)
  // Tool parts estimate at the same rates: 500 CJK characters cost 500 tokens.
  const cjk = msg("tool", { type: "tool-result", id: "cjk", name: "read", result: { type: "text", value: "細".repeat(500) } })
  assert.equal(partTokens(cjk.content[0]), 500)
})

test("a message's text counts the same as parts and as the plain string the SDK also allows", () => {
  const text = "a plain string in place of parts"
  assert.equal(messageTokens([{ role: "user", content: text }]), messageTokens([msg("user", { type: "text", text })]))
  assert.equal(messageTokens([{ role: "system", content: "café 日本" }]), tokens("café 日本"))
  // A message an earlier context hook left without content costs nothing and stops nothing.
  assert.equal(messageTokens([{ role: "user" }, { role: "user", content: null }, msg("user", { type: "text", text })]), tokens(text))
})
