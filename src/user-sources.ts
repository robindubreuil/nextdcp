import { object } from "./guards.ts"
import { NEG, sig, stemsOf, token, type Stem } from "./words.ts"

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

/** What a locator ignores, script-neutral: every quote mark is one class and every
 *  dash one; the CJK full stop and comma read as their ASCII kin; invisible format
 *  controls (ZWNJ, ZWJ, bidi marks) and the optional points of Arabic, Hebrew and
 *  Syriac vanish — optional there, while Thai tone marks and Indic vowel signs are
 *  phonemic and stay. */
const QUOTE = /['"\u2018-\u201F\u2039\u203A\u00AB\u00BB\u300C-\u300F]/gu
const DASH = /[\u2010-\u2015\u2212]/gu
const PUNCT: Record<string, string> = { "\u2026": "...", "\u3002": ".", "\u3001": "," }
const SCRIPTED = /[\p{scx=Arabic}\p{scx=Hebrew}\p{scx=Syriac}]/gu
const POINT = /\p{M}/u
const CONTROL = /\p{Cf}/gu
const SPACE = /\s/u
/** A quote is words: one that holds no letter or digit — points, controls or
 *  punctuation alone — states nothing and can prove no rule. */
const WORDING = /[\p{L}\p{N}]/u
const ATTACH = /^[\p{M}\p{Cf}\uFF9E\uFF9F]$/u
const JAMO = /[\u1100-\u11FF\uA960-\uA97F\uD7B0-\uD7FF]/u
const HANGUL = /[\uAC00-\uD7A3\u1100-\u11FF\uA960-\uA97F\uD7B0-\uD7FF]/u
/** Scripts written without spaces, where a quote is verbatim apart from spacing:
 *  a space inside or beside an unspaced run is optional, never a word's edge. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u

type Folded = { readonly chars: string; readonly spans: readonly (readonly [number, number])[] }

/** One source cluster as a locator reads it: NFKC — full-width forms, a base composed
 *  with its marks, so NFD and NFC text agree and ｷﾞ is ギ — then flattened, then,
 *  only on request, case folded: after the expansion, never before it. */
const flat = (cluster: string, caseFold: boolean): string => {
  const folded = cluster.normalize("NFKC")
    .replace(SCRIPTED, (char) => POINT.test(char) ? "" : char)
    .replace(CONTROL, "")
    .replace(QUOTE, '"')
    .replace(DASH, "-")
    .replace(/\u2026|\u3002|\u3001/gu, (char) => PUNCT[char])
  return caseFold ? folded.toLowerCase() : folded
}

/** Fold typography and collapse each whitespace run to one space (dropped at the
 *  edges), recording the [start, end) source span behind every folded character.
 *  Case folds too, but only on request: a loosely located quote pins the user's
 *  whole sentence, which already ignores case, while a strict one has no looser
 *  step behind it and must not miss the user's words over a capital — and a lone
 *  short word stays unlocated until the loose step judges it distinctive. `tight`
 *  drops whitespace instead of collapsing it. */
function fold(text: string, caseFold: boolean, tight = false): Folded {
  let chars = ""
  const spans: [number, number][] = []
  for (let at = 0; at < text.length;) {
    if (SPACE.test(text[at])) {
      let end = at + 1
      while (end < text.length && SPACE.test(text[end])) end++
      if (!tight && chars !== "") { chars += " "; spans.push([at, end]) }
      at = end
      continue
    }
    const head = String.fromCodePoint(text.codePointAt(at)!)
    let end = at + head.length
    // A cluster is whatever NFKC composes: a base with the marks and controls that
    // follow it, a halfwidth kana with its voicing mark, a syllable with its jamo.
    while (end < text.length) {
      const next = String.fromCodePoint(text.codePointAt(end)!)
      if (!ATTACH.test(next) && !(HANGUL.test(head) && JAMO.test(next))) break
      end += next.length
    }
    for (const char of flat(text.slice(at, end), caseFold)) { chars += char; spans.push([at, end]) }
    at = end
  }
  return { chars, spans }
}

/** A quote is a locator, never trusted text: resolve it to the exact span of a
 *  user source — an exact substring first, then a folded match (case, width,
 *  typography, punctuation and the optional points of three scripts ignored;
 *  spacing too in an unspaced script), then the author's words located loosely in
 *  the user's sentence — in hers, or in other words that say the same — and
 *  return the source's own text as the pinned quote. A
 *  quote holding no letter or digit locates nothing in any lane. The
 *  latest matching source wins; messageID restricts resolution to one durable row or
 *  question call. With `loose` off the folded match is the last step: a quote that
 *  may be a rule's own wording counts only where the user wrote it. */
export function matchSource(sources: readonly UserSource[], quote: string, messageID?: string, loose = true): UserSource | undefined {
  const locator = quote.trim()
  const pattern = locator ? fold(locator, !loose) : undefined
  // A quote that folds away to nothing, or that never held a letter or digit, locates
  // nothing in any lane — an exact substring included: a lone point is in every line.
  if (!pattern || !WORDING.test(pattern.chars)) return undefined
  const inScope = (source: UserSource) => messageID === undefined || source.id === messageID
  for (let at = sources.length - 1; at >= 0; at--) {
    const source = sources[at]
    if (!inScope(source)) continue
    const exact = source.text.indexOf(quote)
    if (exact >= 0) return { id: source.id, text: source.text.slice(exact, exact + quote.length) }
  }
  const tight = UNSPACED.test(pattern.chars) ? fold(locator, !loose, true) : undefined
  const found = (source: UserSource, needle: Folded, squeezed: boolean): UserSource | undefined => {
    const body = fold(source.text, !loose, squeezed), hit = body.chars.indexOf(needle.chars)
    return hit >= 0 ? { id: source.id, text: source.text.slice(body.spans[hit][0], body.spans[hit + needle.chars.length - 1][1]) } : undefined
  }
  for (let at = sources.length - 1; at >= 0; at--) {
    const source = sources[at]
    if (!inScope(source)) continue
    const hit = found(source, pattern, false) ?? (tight ? found(source, tight, true) : undefined)
    if (hit) return hit
  }
  const words = wordsOf(locator).text
  if (!loose || !words.length) return undefined
  for (let at = sources.length - 1; at >= 0; at--) {
    const source = sources[at]
    if (inScope(source)) {
      const body = wordsOf(source.text), hit = contained(body, words) ?? near(body, words)
      if (hit) return { id: source.id, text: sentence(source.text, body.spans, hit[0], hit[1]) }
      const paraphrase = gist(source.text, locator)
      if (paraphrase) return { id: source.id, text: paraphrase }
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
/** A word keeps its marks — a vowel sign or tone mark is part of it — and folds
 *  width and case: an unspaced run is one word. */
const WORD = /[\p{L}\p{N}\p{M}_']{1,1024}/gu
/** Lowercased words with their [start, end) spans in the source text. */
const wordsOf = (text: string): Words => {
  const list: string[] = [], spans: [number, number][] = []
  for (const match of text.matchAll(WORD)) {
    const start = match.index ?? 0
    list.push(match[0].normalize("NFKC").toLowerCase())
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
 *  A negated quote needs a window that negates too: its negation is the one
 *  word never substituted — "never run" does not locate the user's "MAY run".
 *  The first such window; a shorter quote is too easily confused to count. */
const negates = (word: string): boolean => token(word).some((one) => NEG.has(one))
const near = (source: Words, candidate: readonly string[]): readonly [number, number] | undefined => {
  const n = candidate.length
  if (n < 4) return undefined
  const count = new Map<string, number>()
  for (const word of candidate) count.set(word, (count.get(word) ?? 0) + 1)
  const negated = candidate.some(negates)
  for (let start = 0; start + n <= source.text.length; start++) {
    const seen = new Map<string, number>()
    let common = 0
    for (const word of source.text.slice(start, start + n)) {
      const times = seen.get(word) ?? 0
      seen.set(word, times + 1)
      if (times < (count.get(word) ?? 0)) common++
    }
    if (common * 5 >= n * 4 && (!negated || source.text.slice(start, start + n).some(negates))) return [start, start + n - 1]
  }
  return undefined
}

/** The fourth lane: the user's rule in the author's other words. A quote is one
 *  when four fifths of its content stems — negations kept, stop words dropped,
 *  the rest stemmed, as every loose comparison of rules reads them — lie in
 *  order inside the shortest run of the source's content stems at most twice as
 *  long as the quote: a clause out of two sentences, an inflection, a word
 *  swapped or added. A negated quote needs a negated run — the user's "do not"
 *  paraphrased as "never"; the reverse needs nothing, as "never edit" is
 *  paraphrased without one. Under three stems a quote is too easily anyone's,
 *  and over forty it is a copy, which locates exactly: neither locates here.
 *  Twice the quote is the bound that keeps an invented rule out: a false
 *  paraphrase needs a run many times longer. The run's own sentence pins. */
const GIST_FLOOR = 3, GIST_CEILING = 40
function gist(text: string, quote: string): string | undefined {
  const candidate = sig(quote), n = candidate.length
  if (n < GIST_FLOOR || n > GIST_CEILING) return undefined
  const need = Math.ceil(n * 4 / 5), limit = 2 * n, wanted = new Set(candidate), negated = wanted.has("not"), stems = stemsOf(text)
  let best: Stem[] | undefined
  // A run starts at a stem of the quote: one starting earlier covers no more and is longer.
  for (let i = 0; i < stems.length; i++) {
    if (!wanted.has(stems[i]!.stem)) continue
    // dp[t]: how much of candidate[0..t) the run so far covers in order.
    const dp = new Array<number>(n + 1).fill(0)
    let sawNegation = false
    for (let j = i; j < stems.length && j - i < limit; j++) {
      const stem = stems[j]!.stem
      if (stem === "not") sawNegation = true
      let diagonal = 0
      for (let t = 1; t <= n; t++) {
        const above = dp[t]!
        dp[t] = Math.max(above, dp[t - 1]!, stem === candidate[t - 1] ? diagonal + 1 : 0)
        diagonal = above
      }
      // The first run from this stem that covers enough is the shortest from it.
      if (dp[n]! >= need && (!negated || sawNegation)) {
        if (!best || j - i + 1 < best.length) best = stems.slice(i, j + 1)
        break
      }
    }
  }
  return best ? sentence(text, best.map((one) => [one.start, one.end]), 0, best.length - 1) : undefined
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
