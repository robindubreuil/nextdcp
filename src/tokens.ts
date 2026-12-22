// Token estimation matching OpenCode's native estimate (chars/4 with fixed
// media costs). The budget gate, recall sizing and the memory budget check all
// meter against it.
import { object } from "./guards.ts"

export type Part = { readonly type: string }
/** A request message. The SDK lets a user or system message carry its text as a plain string in place of parts. */
export type Message = { readonly content: readonly Part[] | string }
export type ArchivedCall = { readonly id: string; readonly name: string; readonly input: unknown; readonly result: { readonly type: string; readonly value: unknown } }

// Non-CJK text matches the native chars/4 estimate. Han, kana and hangul are
// closer to one token per character, so they are counted separately.
const NON_ASCII = /[\u0080-\uFFFF]/
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu
export const tokens = (text: string): number => {
  if (!NON_ASCII.test(text)) return Math.max(0, Math.round(text.length / 4))
  let wide = 0, units = 0
  for (const match of text.matchAll(CJK)) { wide++; units += match[0].length }
  return Math.max(0, Math.round((text.length - units) / 4 + wide))
}

const json = (value: unknown) => JSON.stringify(value) ?? ""
export const mediaTokens = (mime: unknown) => {
  if (typeof mime !== "string") return 0
  const type = mime.toLowerCase()
  return type.startsWith("image/") ? 1_500 : type === "application/pdf" ? 2_000 : 0
}

// Match the native chars/4 estimate, including its fixed estimates for media.
export function partTokens(part: Part): number {
  const p = part as Part & Record<string, unknown>
  if (p.type === "text" || p.type === "reasoning" || p.type === "compaction") return tokens(typeof p.text === "string" ? p.text : "")
  if (p.type === "media") return mediaTokens(object(p.media) ? p.media.mediaType : undefined)
  if (p.type === "tool-call") return tokens((typeof p.name === "string" ? p.name : "") + json(p.input))
  if (p.type !== "tool-result" || !object(p.result)) return 0
  if (p.result.type === "content" && Array.isArray(p.result.value)) {
    return p.result.value.reduce((sum: number, item: unknown) => {
      if (!object(item)) return sum
      return sum + (item.type === "text" ? tokens(typeof item.text === "string" ? item.text : "") : mediaTokens(item.mime))
    }, 0)
  }
  return tokens(typeof p.result.value === "string" ? p.result.value : json(p.result.value))
}

// A message without content (one an earlier context hook emptied) sends nothing, so it
// costs nothing. It must not abort the count: the capacity check rests on it.
export const messageTokens = (messages: readonly Message[]) =>
  messages.reduce((sum, message) => sum + (typeof message.content === "string" ? tokens(message.content) : Array.isArray(message.content) ? message.content.reduce((n, part) => n + partTokens(part), 0) : 0), 0)
