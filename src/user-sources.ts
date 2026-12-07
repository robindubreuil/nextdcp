import { object } from "./guards.ts"

export type SourceRow = { readonly id: string; readonly type: string; readonly text?: unknown; readonly content?: readonly unknown[] }
export type UserSource = { readonly id: string; readonly text: string }

/** The built-in question tool records forms.ask's human replies here. Its input,
 *  rendered result prose, and other tools' metadata are NOT user evidence. */
export function questionSource(part: unknown): { readonly id: string; readonly answers: readonly (readonly string[])[] } | undefined {
  if (!object(part) || part.type !== "tool" || part.name !== "question" || typeof part.id !== "string" || !part.id.trim() ||
      !object(part.state) || part.state.status !== "completed" || !object(part.state.metadata)) return undefined
  const answers: unknown = part.state.metadata.answers
  if (!Array.isArray(answers) || !answers.every((answer) => Array.isArray(answer) && answer.every((item) => typeof item === "string"))) return undefined
  return { id: part.id, answers }
}

/** Callers supply only the NEW cut span. A question's call ID is a durable recall
 *  address for its replies; do not join separate answers into an invented quote. */
export function userSources(rows: readonly SourceRow[]): UserSource[] {
  return rows.flatMap((row): UserSource[] => {
    if (row.type === "user") return typeof row.text === "string" ? [{ id: row.id, text: row.text }] : []
    if (row.type !== "assistant") return []
    return (Array.isArray(row.content) ? row.content : []).flatMap((part): UserSource[] => {
      const source = questionSource(part)
      return source ? source.answers.flatMap((answer) => answer.filter((text) => text.trim()).map((text) => ({ id: source.id, text }))) : []
    })
  })
}

const TYPO: Record<string, string> = {
  "\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"',
  "\u2013": "-", "\u2014": "-", "\u2026": "...",
}

/** Fold typography and collapse each whitespace run to one space (dropped at the
 *  edges), recording the [start, end) source span behind every folded character.
 *  Case folds too, but only on request: a loosely located quote pins the user's
 *  whole sentence, which already ignores case, while a strict one has no
 *  looser step behind it and must not miss the user's words over a capital. */
function fold(text: string, caseFold: boolean): { readonly chars: string; readonly spans: readonly (readonly [number, number])[] } {
  let chars = ""
  const spans: (readonly [number, number])[] = []
  for (let at = 0; at < text.length;) {
    const run = /\s/.test(text[at])
    let end = at + 1
    while (run && end < text.length && /\s/.test(text[end])) end++
    const char = TYPO[text[at]] ?? text[at], lower = char.toLowerCase()
    const folded = run ? chars === "" ? "" : " " : caseFold && lower.length === 1 ? lower : char
    for (const char of folded) { chars += char; spans.push([at, end]) }
    at = end
  }
  return { chars, spans }
}

/** A quote is a locator, never trusted text: resolve it to the exact span of a
 *  user source — an exact substring first, then a whitespace/typography-folded
 *  match, then the author's words located loosely in the user's sentence — and
 *  return the source's own text as the pinned quote. The latest matching source
 *  wins; messageID restricts resolution to one durable row or question call.
 *  With `loose` off the folded match is the last step and also folds case: a
 *  quote that may be a rule's own wording counts only where the user wrote
 *  exactly that. */
export function matchSource(sources: readonly UserSource[], quote: string, messageID?: string, loose = true): UserSource | undefined {
  const locator = quote.trim()
  if (!locator) return undefined
  const inScope = (source: UserSource) => messageID === undefined || source.id === messageID
  for (let at = sources.length - 1; at >= 0; at--) {
    const source = sources[at]
    if (!inScope(source)) continue
    const exact = source.text.indexOf(quote)
    if (exact >= 0) return { id: source.id, text: source.text.slice(exact, exact + quote.length) }
  }
  const pattern = fold(locator, !loose)
  for (let at = sources.length - 1; at >= 0; at--) {
    const source = sources[at]
    if (!inScope(source)) continue
    const body = fold(source.text, !loose)
    const hit = body.chars.indexOf(pattern.chars)
    if (hit >= 0) return { id: source.id, text: source.text.slice(body.spans[hit][0], body.spans[hit + pattern.chars.length - 1][1]) }
  }
  const words = wordsOf(locator).text
  if (!loose || !words.length) return undefined
  for (let at = sources.length - 1; at >= 0; at--) {
    const source = sources[at]
    if (inScope(source)) {
      const body = wordsOf(source.text), hit = contained(body, words) ?? near(body, words)
      if (hit) return { id: source.id, text: sentence(source.text, body.spans, hit[0], hit[1]) }
    }
  }
  return undefined
}

const counted = (words: readonly string[]) => words.reduce((times, word) => times.set(word, (times.get(word) ?? 0) + 1), new Map<string, number>())

/** Whether a quote repeats a standing rule's wording: at least four fifths of
 *  its words, counted as a multiset, are the words of ONE rule. Such a quote is
 *  the author's memory of the rule rather than the user's words, so it must not
 *  locate loosely — a loose hit would pin an unrelated user sentence as proof.
 *  It counts only where the user wrote exactly that (matchSource with `loose`
 *  off). */
export function echoesRule(quote: string, rules: readonly string[]): boolean {
  const words = wordsOf(quote).text
  if (!words.length) return false
  const times = counted(words)
  return rules.some((rule) => {
    const inside = counted(wordsOf(rule).text)
    let common = 0
    for (const [word, n] of times) common += Math.min(n, inside.get(word) ?? 0)
    return common * 5 >= words.length * 4
  })
}

type Words = { readonly text: readonly string[]; readonly spans: readonly (readonly [number, number])[] }
const WORD = /[\p{L}\p{N}_']+/gu
/** Lowercased words with their [start, end) spans in the source text. */
const wordsOf = (text: string): Words => {
  const list: string[] = [], spans: [number, number][] = []
  for (const match of text.matchAll(WORD)) {
    const start = match.index ?? 0
    list.push(match[0].toLowerCase())
    spans.push([start, start + match[0].length])
  }
  return { text: list, spans }
}

/** Every candidate word in order inside one window of at most max(12, 3n)
 *  source words — a quote with words dropped or skipped — as the shortest such
 *  [first, last] word span. A lone word locates only when long enough to be
 *  distinctive. */
const contained = (source: Words, candidate: readonly string[]): readonly [number, number] | undefined => {
  const [lead, ...rest] = candidate
  if (lead === undefined || rest.length === 0 && lead.length < 4) return undefined
  const limit = Math.max(12, 3 * candidate.length)
  let best: [number, number] | undefined
  for (let first = source.text.indexOf(lead); first >= 0; first = source.text.indexOf(lead, first + 1)) {
    let last = first, missed = false
    for (const word of rest) {
      const found = source.text.indexOf(word, last + 1)
      if (found < 0 || found - first >= limit) { missed = true; break }
      last = found
    }
    if (!missed && (!best || last - first < best[1] - best[0])) best = [first, last]
  }
  return best
}

/** A window of exactly n source words sharing at least four fifths of its words
 *  with the candidate (multiset Dice, n ≥ 4) — a quote with a word substituted.
 *  The first such window; a shorter quote is too easily confused to count. */
const near = (source: Words, candidate: readonly string[]): readonly [number, number] | undefined => {
  const n = candidate.length
  if (n < 4) return undefined
  const count = new Map<string, number>()
  for (const word of candidate) count.set(word, (count.get(word) ?? 0) + 1)
  for (let start = 0; start + n <= source.text.length; start++) {
    const seen = new Map<string, number>()
    let common = 0
    for (const word of source.text.slice(start, start + n)) {
      const times = seen.get(word) ?? 0
      seen.set(word, times + 1)
      if (times < (count.get(word) ?? 0)) common++
    }
    if (common * 5 >= n * 4) return [start, start + n - 1]
  }
  return undefined
}

/** A sentence ends at . ! ? ; before a space or the end, and at a line that
 *  opens a list item, a quote or a new paragraph; a wrapped line continues it. */
const BOUNDARY = /[.!?;](?=\s|$)|\n\s*(?:>|[-*+]\s|\d+[.)]\s)|\n\s*\n/g
const CLAUSE = /[,;:\n]|—/g
const SENTENCE_MAX = 240

/** The user's own sentence around a word span — the text a loose hit pins, so
 *  the author's wording never becomes the rule. A sentence longer than 240
 *  characters yields the hit's own clauses, cut at the nearest commas. */
function sentence(text: string, spans: readonly (readonly [number, number])[], first: number, last: number): string {
  const from = spans[first]?.[0] ?? 0, to = spans[last]?.[1] ?? text.length
  const marks = [0, ...[...text.matchAll(BOUNDARY)].map((match) => (match.index ?? 0) + match[0].length), text.length]
  const open = marks.filter((mark) => mark <= from).pop() ?? 0, close = marks.find((mark) => mark >= to) ?? text.length
  if (close - open <= SENTENCE_MAX) return text.slice(open, close).replace(/^(?:>\s*|[-*+]\s+|\d+[.)]\s+)+/, "").trim()
  const starts = [...text.slice(open, from).matchAll(CLAUSE)].map((match) => open + (match.index ?? 0) + match[0].length).filter((mark) => from - mark <= SENTENCE_MAX)
  const start = starts.pop() ?? from
  const ends = [...text.slice(to, close).matchAll(CLAUSE)].map((match) => to + (match.index ?? 0))
  return text.slice(start, ends.find((mark) => mark - start <= SENTENCE_MAX) ?? Math.max(to, start)).replace(/^(?:>\s*|[-*+]\s+|\d+[.)]\s+)+/, "").trim()
}
