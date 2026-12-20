import { tokens, type ArchivedCall } from "./tokens.ts"
import type { Result } from "@opencode/plugin/promise/tool"
import { object } from "./guards.ts"

/** The depth within a chapter (episode) to read or search. `conversation` is the default everywhere.
 *  `thinking` is a model's past reasoning alone: archived with its row, fetched by episode,
 *  and ranked by the settled tail of each step alone — too long and noisy to rank whole. */
export type Layer = "conversation" | "tools" | "thinking" | "full"
export const LAYERS: readonly Layer[] = ["conversation", "tools", "thinking", "full"]
export type SearchDocument = {
  readonly id: string
  readonly text: string
  /** The fact's home; selects which layer a search covers. Notes carry no home. */
  readonly layer?: "conversation" | "tools"
  /** An archive-note doc: the author's written conclusions. A labeled summary, ranked
   *  at every depth — never an original, but the most curated text in the archive. */
  readonly note?: boolean
  /** One episode's thinking transcript: only the settled tail of each step's reasoning
   *  scores (the rest is echo), so a hit's page is the page a fetch returns. Labeled
   *  model thinking and ranked at every depth like a note, below equal evidence. */
  readonly thinking?: boolean
  /** A multiplicative score prior (default 1), applied after BM25 — e.g. the recency
   *  decay of graduated notes. It re-ranks; it cannot rescue a zero match. */
  readonly boost?: number
  /** A graduated project note's provenance: carried onto the hit for its label. */
  readonly graduated?: { readonly session: string; readonly end: number }
  /** Original evidence retained in storage but not covered by the current checkpoint chain. */
  readonly outsideChain?: boolean
  /** Active episode provenance for query scoping; originals can serve more than one cut. */
  readonly episodes?: readonly string[]
  readonly echoes?: readonly (readonly [number, number])[]
}
type Location = { readonly id: string; readonly page: number }
export type SearchHit = { readonly id: string; readonly page: number; readonly score: number; readonly snippet: string; readonly note?: boolean; readonly thinking?: boolean; readonly graduated?: { readonly session: string; readonly end: number }; readonly outsideChain?: boolean; readonly also?: readonly Location[]
  /** Query identifiers this page holds literally (an exact path, symbol, version or number). */
  readonly identifiers?: readonly string[] }
export const RECALL_PAGE_CHARS = 6_000
/** Whole-original recall returns up to five pages in one call; only larger originals page. */
export const RECALL_ALL_CHARS = 5 * RECALL_PAGE_CHARS
export const SEARCH_PAGE_HITS = 4
export const MAX_SEARCH_HITS = 40
/** Copies of one near-identical output (a status line returned by hundreds of calls) merge
 *  on their lead: the matched sentence or paragraph from the match on, digits aside. A
 *  sentence shorter than TWIN_LEAD_MIN runs on to its end — a brief clause is no family —
 *  and a lead is capped at TWIN_BODY_CHARS. Less than TWIN_BODY_MIN characters after the
 *  match never merge copies: a brief line under different inputs is distinct evidence.
 *  Measured on the longest real session (24,000 calls): a checkpoint status line in 700
 *  copies and 24 template variants takes one hit; a failed edit merges per tool and error,
 *  never across errors; a fixed window from the match left 24 of the top 40 one template. */
export const TWIN_BODY_CHARS = 240
export const TWIN_BODY_MIN = 120
export const TWIN_LEAD_MIN = 40
const LEAD_END = /[.]\s|\n\s*\n|\\n\\n/gu
const lead = (body: string): string => {
  let end = Math.min(body.length, TWIN_BODY_CHARS)
  for (const match of body.matchAll(LEAD_END)) {
    const at = match.index + match[0].length
    if (at >= TWIN_LEAD_MIN) { end = Math.min(at, TWIN_BODY_CHARS); break }
  }
  return body.slice(0, end)
}
/** Fetchable twin locations listed on one hit line; the rest are counted. */
export const ALSO_SHOWN = 8
/** A step's reasoning ranks by its settled tail alone: the shortest suffix estimated at
 *  this many tokens. The exploration before it is echo — too long and noisy to rank. */
export const THINKING_TAIL_TOKENS = 1_000
/** Tails rank below equal evidence: the hit budget buys curated evidence first, and a
 *  doubt about a step is settled by the labeled fetch the hit points at. Measured on a real
 *  archive (12 queries): at 0.025 the first page is all evidence wherever evidence suffices
 *  and tails fill it only where evidence runs thin; 0.6 made thinking 56% of the first page. */
export const THINKING_BOOST = 0.025
export type RecallFile = { readonly offset: number; readonly file: { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string } }
export type RecallContent = NonNullable<Result["content"]>
type Fragment = { readonly text: string; readonly files?: readonly RecallFile[]; readonly echoes?: readonly (readonly [number, number])[] }
type Word = { readonly text: string; readonly index: number; readonly end: number }

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
// CJK has no reliable whitespace word boundary. Unigrams and overlapping bigrams
// support ordinary substrings without a dictionary or an unbounded substring scan.
// A run is read in pieces of at most 1024 characters, and the pieces of one run stay one
// word: the engine keeps a backtrack entry per character of a greedy run on its own stack,
// so an unbounded run of some millions of one character would throw instead of search.
/** A run of ASCII letters, digits and underscores, lowercased; undefined for any other
 *  run. NFKC leaves ASCII unchanged, no ASCII character is CJK, and only A-Z have a case. */
const asciiWord = (run: string): string | undefined => {
  let upper = false
  for (let at = 0; at < run.length; at++) {
    const code = run.charCodeAt(at)
    if (code > 0x7f) return undefined
    if (code >= 0x41 && code <= 0x5a) upper = true
  }
  return upper ? run.toLowerCase() : run
}
// Word characters are found by a scan, not a regex match: an ASCII letter, digit or
// underscore is a table lookup, and only a non-ASCII character asks the Unicode classes,
// at a sticky position. The gain is on ASCII-dense text; CJK-dense text measured 4 % slower.
const ASCII = new Uint8Array(128)
for (let code = 48; code < 58; code++) ASCII[code] = 1
for (let code = 65; code < 91; code++) ASCII[code] = 1
for (let code = 97; code < 123; code++) ASCII[code] = 1
ASCII[95] = 1
const anyWord = /[\p{L}\p{M}\p{N}_]{1,1024}/uy
/** The lexicon: a document's words with their original offsets. Exported for the
 *  differential test against the regex lexer it replaced. */
export const words = (text: string): Word[] => {
  const found: Word[] = []
  let start = -1, end = -1
  const flush = () => {
    if (start < 0) return
    const run = text.slice(start, end)
    if (!cjk.test(run)) { found.push({ text: asciiWord(run) ?? run.normalize("NFKC").toLowerCase(), index: start, end }); return }
    const chars = Array.from(run)
    let index = start, latin = "", from = index
    for (let at = 0; at < chars.length; at++) {
      const char = chars[at]
      if (cjk.test(char)) {
        if (latin) { found.push({ text: latin.normalize("NFKC").toLowerCase(), index: from, end: index }); latin = "" }
        found.push({ text: char.normalize("NFKC"), index, end: index + char.length })
        if (chars[at + 1] && cjk.test(chars[at + 1])) found.push({ text: (char + chars[at + 1]).normalize("NFKC"), index, end: index + char.length + chars[at + 1].length })
      } else { if (!latin) from = index; latin += char }
      index += char.length
    }
    if (latin) found.push({ text: latin.normalize("NFKC").toLowerCase(), index: from, end: index })
  }
  const length = text.length
  let at = 0
  while (at < length) {
    const code = text.charCodeAt(at)
    if (code > 0x7f) {
      // A non-ASCII character may open or continue a word: the Unicode classes decide.
      anyWord.lastIndex = at
      if (anyWord.test(text)) { if (at !== end) { flush(); start = at }; end = anyWord.lastIndex; at = end; continue }
      // Not a word character. A well-formed pair is stepped over whole; a lone unit is
      // one character wide, so the word after a lone surrogate is not lost.
      at += high(code) && low(text.charCodeAt(at + 1)) ? 2 : 1
    } else if (ASCII[code]) {
      // Pieces of at most 1024 characters, as with the regex: a longer run stays one word.
      const from = at
      while (at < length && at - from < 1024 && ASCII[text.charCodeAt(at)]) at++
      if (from !== end) { flush(); start = from }
      end = at
    } else at++
  }
  flush()
  return found
}
const high = (unit: number) => unit >= 0xd800 && unit <= 0xdbff
const low = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff
const splitsPair = (text: string, index: number) => index > 0 && index < text.length && high(text.charCodeAt(index - 1)) && low(text.charCodeAt(index))
/** Where a reasoning block's settled tail begins: the shortest suffix estimated at
 *  THINKING_TAIL_TOKENS or more. A block within the budget is all tail. Past
 *  4 * THINKING_TAIL_TOKENS + 1 characters a block is over the budget whatever its script:
 *  the estimate is never under a quarter of the length (a CJK character counts for more,
 *  and 4,001 plain characters round to 1,000 tokens), so that length is never counted. */
function tailStart(body: string): number {
  if (body.length <= 4 * THINKING_TAIL_TOKENS + 1 && tokens(body) <= THINKING_TAIL_TOKENS) return 0
  let start = body.length
  while (start > 0 && tokens(body.slice(start)) < THINKING_TAIL_TOKENS) start = Math.max(0, start - 100)
  if (splitsPair(body, start)) start--
  return start
}

const normalized = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ")
type Literal = { readonly text: string; readonly terms: readonly string[] }
/** A query identifier: a path, symbol, version or number, also kept as typed for display. */
export type Identifier = Literal & { readonly raw: string }
const literal = (text: string): Literal => {
  const parsed = words(text)
  return { text: parsed.length ? normalized(text.slice(parsed[0].index, parsed.at(-1)!.end)) : "", terms: parsed.map((word) => word.text) }
}
const TOKEN = /[\p{L}\p{M}\p{N}_]{1,1024}(?:[./\\:#-][\p{L}\p{M}\p{N}_]{1,1024})*/gu
/** A query's identifiers: paths, symbols, versions, numbers and camelCase names, kept as typed. */
export function identifiersOf(query: string): Identifier[] {
  return [...new Set([...query.matchAll(TOKEN)].map((match) => match[0]).filter((word) => /[_./\\:#-]|\p{N}|[a-z][A-Z]/u.test(word)))].map((raw): Identifier => ({ raw, ...literal(raw) }))
}
/** Query terms that are digits alone inside a longer identifier — the "7" of "gamma-7". A page
 *  matching them by itself has matched another identifier's digits, or any count, date or line
 *  number: they add weight only on a page where a query identifier stands whole. A number the
 *  query gives alone ("issue 7", "gamma-7 7") keeps its weight everywhere. */
export function incidentalOf(query: string): ReadonlySet<string> {
  const tokens = [...query.matchAll(TOKEN)].map((match) => match[0])
  const digits = (token: string) => words(token).map((word) => word.text).filter((part) => /^\p{N}+$/u.test(part))
  const inside = new Set(tokens.filter((token) => /[_./\\:#-]/u.test(token)).flatMap(digits))
  for (const token of tokens) if (!/[_./\\:#-]/u.test(token)) for (const part of digits(token)) inside.delete(part)
  return inside
}
/** Use original offsets after Unicode normalization; punctuation in an identifier
 *  must match too. Never assemble a phrase across an excluded recall echo. */
function literalMatch(needle: Literal, parsed: readonly Word[], starts: readonly number[], text: string, echoes: readonly (readonly [number, number])[]) {
  if (!needle.terms.length) return undefined
  for (const at of starts) {
    if (at + needle.terms.length > parsed.length || !needle.terms.every((term, offset) => parsed[at + offset].text === term)) continue
    const index = parsed[at].index, end = parsed[at + needle.terms.length - 1].end
    if (!echoes.some(([from, to]) => from < end && to > index) && normalized(text.slice(index, end)) === needle.text) return { index, end }
  }
  return undefined
}

function snippet(text: string, index: number, before = 160, span = 900): string {
  let start = Math.max(0, index - before)
  if (splitsPair(text, start)) start--
  let end = Math.min(text.length, start + span)
  if (splitsPair(text, end)) end++
  // Cut on word boundaries: a snippet never opens or closes on a word fragment.
  // Whitespace is never half a surrogate pair, so these adjustments cannot split one.
  if (start > 0 && !/\s/u.test(text[start - 1]) && !/\s/u.test(text[start])) {
    const gap = text.slice(start, end).search(/\s/u)
    if (gap !== -1 && start + gap + 1 < end) start += gap + 1
  }
  if (end < text.length && !/\s/u.test(text[end]) && !/\s/u.test(text[end - 1])) {
    const gap = text.slice(start, end).search(/\s\S*$/u)
    if (gap > 0) end = start + gap
  }
  return `${start ? "…" : ""}${text.slice(start, end).replace(/\s+/gu, " ").trim()}${end < text.length ? "…" : ""}`
}

/** A document's words, page-assigned and echo-filtered, cached per immutable
 *  document object: lexing and normalizing megabytes is the costly step of a
 *  search, and the runtime serves documents stable per checkpoint, so repeat
 *  queries reuse the cached lexicon. */
type LexedPages = readonly (readonly Word[])[]
const lexed = new WeakMap<SearchDocument, LexedPages>()
function pagesOf(document: SearchDocument): LexedPages {
  const cached = lexed.get(document)
  if (cached) return cached
  const bounds = pageBounds(document.text, RECALL_PAGE_CHARS)
  const echoes = document.echoes ?? []
  const pages: Word[][] = bounds.slice(1).map(() => [])
  let page = 0, echo = 0
  for (const word of words(document.text)) {
    while (page + 1 < pages.length && word.index >= bounds[page + 1]) page++
    while (echo < echoes.length && echoes[echo][1] <= word.index) echo++
    // Echoes of recall output are excluded from scoring only: pages and snippets stay
    // byte-aligned with the fetchable text, so hit pages always fetch what they name.
    if (echo < echoes.length && word.index >= echoes[echo][0]) continue
    pages[page].push(word)
  }
  lexed.set(document, pages)
  return pages
}

/** Rank small passages, not whole histories. Prefer a cluster covering the query over its first word.
 *  `layer` selects which fact homes a search covers; `full` (default) covers every home plus notes. */
export function search(query: string, documents: readonly SearchDocument[], limit = 10, layer: Layer = "full"): SearchHit[] {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Search limit must be a positive integer")
  const terms = [...new Set(words(query).map((word) => word.text))]
  const quoted = [...query.matchAll(/"([^"]+)"|“([^”]+)”/gu)].map((match) => match[1] ?? match[2])
  const phrases = (quoted.length ? quoted : [query]).map(literal).filter((needle) => needle.terms.length > 1)
  const identifiers = identifiersOf(query)
  // Digits from inside a longer identifier (the "7" of "gamma-7") weigh nothing unless the
  // page holds a query identifier whole: they are another identifier's digits, or a count.
  const incidental = incidentalOf(query)
  const literalStarts = new Set([...phrases, ...identifiers].flatMap((needle) => needle.terms.slice(0, 1)))
  // Archive notes are the author's conclusions and thinking tails the model's settled
  // reasoning: both rank at every depth, labeled. A thinking-layer query ranks tails alone.
  const homes = documents.filter((document) => layer === "thinking" ? document.thinking === true
    : layer === "full" || document.note === true || document.thinking === true || document.layer === layer)
  if (!terms.length || !homes.length) return []
  // A word's role in the query: 1 carries a term, 2 opens a phrase or an identifier, 3 both.
  // An opening word need not be a term: an identifier longer than TOKEN's 1024 bound ("7" × 1025
  // yields the identifier "7" × 1024 beside one merged term) opens where no term does.
  const roles = new Map<string, number>()
  for (const term of terms) roles.set(term, 1)
  for (const start of literalStarts) roles.set(start, (roles.get(start) ?? 0) | 2)
  const corpus = homes.flatMap((document) => {
    const pages = pagesOf(document).map((parsed, index) => ({ id: document.id, page: index + 1, text: document.text,
      parsed, counts: new Map<string, number>(), matched: undefined as Word[] | undefined, weighted: undefined as Word[] | undefined,
      starts: undefined as Map<string, number[]> | undefined,
      note: !!document.note, thinking: !!document.thinking, boost: document.boost ?? 1, graduated: document.graduated, outsideChain: document.outsideChain, echoes: document.echoes ?? [] }))
    // One indexed pass per page counts each term, gathers the words carrying one in page
    // order, and marks where a phrase or an identifier can open: a draft then needs no
    // second pass over the page, and only what a page bears allocates.
    for (const item of pages) for (let at = 0; at < item.parsed.length; at++) {
      const word = item.parsed[at], role = roles.get(word.text)
      if (role === undefined) continue
      if (role & 1) {
        item.counts.set(word.text, (item.counts.get(word.text) ?? 0) + 1)
        item.matched ??= []
        item.matched.push(word)
        if (incidental.size && !incidental.has(word.text)) { item.weighted ??= []; item.weighted.push(word) }
      }
      if (role & 2) {
        const starts = item.starts ?? (item.starts = new Map())
        const positions = starts.get(word.text)
        if (positions) positions.push(at)
        else starts.set(word.text, [at])
      }
    }
    return pages
  })
  const average = corpus.reduce((sum, item) => sum + item.parsed.length, 0) / corpus.length || 1
  const weights = new Map(terms.map((term) => {
    const count = corpus.filter((item) => item.counts.has(term)).length
    return [term, Math.log(1 + (corpus.length - count + 0.5) / (count + 0.5))]
  }))
  const totalWeight = [...weights.values()].reduce((sum, value) => sum + value, 0)
  const idealSpan = terms.reduce((sum, term) => sum + term.length + 1, 0)
  const k = 1.2, b = 0.75
  type Draft = { hit: SearchHit; readonly core: string; readonly size: number; readonly body: string }
  // Literal identifier matches, once per page carrying a query term, and on how many pages
  // each identifier lives. One the corpus lacks altogether (a date, a typo) lifts nothing.
  const located = new Map<(typeof corpus)[number], { readonly starts: Map<string, number[]>; readonly found: (ReturnType<typeof literalMatch> | undefined)[] }>()
  const bearing = identifiers.map(() => 0)
  const unlocated = { starts: new Map<string, number[]>(), found: identifiers.map(() => undefined) }
  // Only a page bearing a term is located: a page without one never drafts.
  const empty = new Map<string, number[]>()
  for (const item of corpus) {
    if (!item.counts.size) continue
    const starts = item.starts ?? empty
    const found = identifiers.map((needle) => literalMatch(needle, item.parsed, starts.get(needle.terms[0]) ?? [], item.text, item.echoes))
    found.forEach((match, at) => { if (match) bearing[at]++ })
    located.set(item, { starts, found })
  }
  const live = bearing.map((count, at) => (count > 0 ? at : -1)).filter((at) => at >= 0)
  // An identifier is weighted by how rarely the corpus holds it: a page carrying the
  // rare one of two query identifiers ranks near a page carrying both, and is not held
  // back by a common one (a version string on hundreds of pages).
  const rarity = bearing.map((count) => Math.log(1 + (corpus.length - count + 0.5) / (count + 0.5)))
  const rarityTotal = live.reduce((sum, at) => sum + rarity[at], 0)
  const identifierBoost = (found: readonly (ReturnType<typeof literalMatch> | undefined)[]): number => {
    const matched = live.filter((at) => found[at])
    return matched.length ? 4 * (matched.reduce((sum, at) => sum + rarity[at], 0) / rarityTotal) ** 2 : 0
  }
  const drafts = corpus.flatMap((item): Draft[] => {
    const { id, page, text, parsed, counts, matched, weighted, note, thinking, boost, graduated, outsideChain, echoes } = item
    const { starts, found } = located.get(item) ?? unlocated // pages bearing a query term alone were located
    const identifierMatches = found.filter((match) => match !== undefined)
    const weighIncidental = incidental.size > 0 && !identifierMatches.length
    const weighed = weighIncidental ? (term: string) => !incidental.has(term) : () => true
    let score = 0
    for (const term of terms) {
      const count = counts.get(term) ?? 0
      if (!count || !weighed(term)) continue
      const idf = weights.get(term)!
      score += idf * (count * (k + 1)) / (count + k * (1 - b + b * parsed.length / average))
    }
    if (score === 0) return []
    const matches = weighIncidental ? weighted ?? [] : matched ?? []
    const window = new Map<string, number>()
    let left = 0, coverage = 0, best = -1, index = matches[0].index, end = index, span = Infinity
    for (let right = 0; right < matches.length; right++) {
      const word = matches[right]
      const count = window.get(word.text) ?? 0
      window.set(word.text, count + 1)
      if (!count) coverage += weights.get(word.text)!
      while (word.index - matches[left].index > 560) {
        const old = matches[left++].text, remaining = window.get(old)! - 1
        window.set(old, remaining)
        if (!remaining) coverage -= weights.get(old)!
      }
      // Shrink to the tightest window for this coverage: the core must be canonical, so
      // copies of one region match even when their surroundings carry stray term echoes.
      while (left < right && window.get(matches[left].text)! > 1) {
        const old = matches[left++].text
        window.set(old, window.get(old)! - 1)
      }
      const width = word.index - matches[left].index
      if (coverage > best + 1e-10 || (Math.abs(coverage - best) < 1e-10 && width < span)) {
        best = coverage; index = matches[left].index; end = word.end; span = width
      }
    }
    const phraseMatches = phrases.flatMap((needle) => literalMatch(needle, parsed, starts.get(needle.terms[0]) ?? [], text, echoes) ?? [])
    // Keep lexical recall (no new hard filter), but repeated generic words must not
    // overwhelm complete, compact evidence or an exact path/symbol/error identifier.
    score *= 0.25 + 0.75 * (best / totalWeight) ** 2
    if (terms.length > 1) score *= 1 + 0.5 * Math.min(1, idealSpan / Math.max(idealSpan, end - index))
    score *= 1 + (phrases.length ? 2 * phraseMatches.length / phrases.length : 0)
    score *= 1 + identifierBoost(found)
    const preferred = phraseMatches[0] ?? identifierMatches[0]
    if (preferred) { index = preferred.index; end = preferred.end }
    // The matched core is what identifies the evidence; its surroundings differ per transcript.
    const core = words(text.slice(index, end)).map((word) => word.text)
    return [{ hit: { id, page, score: score * boost, snippet: snippet(text, index), ...(note ? { note: true } : {}), ...(thinking ? { thinking: true } : {}), ...(graduated ? { graduated } : {}), ...(outsideChain ? { outsideChain: true } : {}),
      ...(identifierMatches.length ? { identifiers: found.flatMap((match, at) => (match ? [identifiers[at].raw] : [])) } : {}) },
      // Copies of one near-identical output differ in digits and in the text before and
      // after the matched sentence. Less than TWIN_BODY_MIN after the match is not
      // distinctive enough to merge: the same brief line under different inputs is
      // distinct evidence.
      core: core.join(" "), size: core.length,
      body: text.length - index >= TWIN_BODY_MIN ? lead(text.slice(index, index + TWIN_BODY_CHARS).replace(/\p{Nd}+/gu, "#")) : "" }]
  })
  drafts.sort((a, b) => b.hit.score - a.hit.score || (a.hit.id < b.hit.id ? -1 : a.hit.id > b.hit.id ? 1 : a.hit.page - b.hit.page))
  // Repeated reads of one region come back as near-identical excerpts across episodes. Collapse
  // them into one hit and list the duplicates as fetchable locations, so the hit budget buys
  // distinct evidence. A short core is not distinctive enough to merge distinct snippets,
  // a near-identical body merges only between pages that matched the same query identifiers
  // (digits are what the copies differ in), and a thinking tail never merges with the
  // evidence it reasons about. A broad query on a long session matches tens of thousands
  // of pages, so the lookup is keyed: comparing every pair is quadratic.
  type Kept = { hit: SearchHit; readonly also: Location[]; readonly order: number }
  const kept: Kept[] = []
  const seen = new Map<string, Kept>()
  for (const draft of drafts) {
    const kind = draft.hit.note ? "n" : draft.hit.thinking ? "t" : draft.hit.outsideChain ? "o" : "e"
    const candidates = [seen.get(`s${kind}${draft.hit.snippet}`), draft.size >= 8 ? seen.get(`c${kind}${draft.core}`) : undefined,
      draft.body ? seen.get(`b${kind}${draft.hit.identifiers ?? ""}${draft.body}`) : undefined].filter((other): other is Kept => other !== undefined)
    const twin = candidates.sort((a, b) => a.order - b.order)[0]
    if (twin) {
      twin.also.push({ id: draft.hit.id, page: draft.hit.page })
      // The hit stands for its copies: it carries every query identifier they hold.
      if (draft.hit.identifiers) twin.hit = { ...twin.hit, identifiers: [...new Set([...(twin.hit.identifiers ?? []), ...draft.hit.identifiers])] }
    } else {
      const entry: Kept = { ...draft, also: [], order: kept.length }
      kept.push(entry)
      seen.set(`s${kind}${draft.hit.snippet}`, entry)
      if (draft.size >= 8) seen.set(`c${kind}${draft.core}`, entry)
      if (draft.body) seen.set(`b${kind}${draft.hit.identifiers ?? ""}${draft.body}`, entry)
    }
  }
  return kept.map(({ hit, also }) => (also.length ? { ...hit, also } : hit)).slice(0, limit)
}

/** First literal offset of `needle` on one page of a document, on the cached lexicon:
 *  echoes excluded, exactly as search sees the page. */
function onPage(document: SearchDocument, page: number, needle: Literal): number | undefined {
  const parsed = pagesOf(document)[page - 1]
  if (!parsed) return undefined
  return literalMatch(needle, parsed, parsed.flatMap((word, at) => word.text === needle.terms[0] ? [at] : []), document.text, document.echoes ?? [])?.index
}

/** Pointer lines one search page carries at most. */
export const POINTER_LINES = 4
export type Pointer = {
  /** Query identifiers this page holds literally and the hits above do not. */
  readonly identifiers: readonly string[]
  /** The lean address a fetch takes: an original's page, a thinking page, or a catalog entry. */
  readonly target: string
  readonly home: "conversation" | "tools" | "thinking" | "note"
  /** Already in this result, past the first page of hits. */
  readonly below: boolean
  readonly outsideChain: boolean
  readonly excerpt: string
}
export type PointerFound = {
  readonly places: readonly Pointer[]
  /** On no page of any layer: a typo, or never archived. */
  readonly absent: readonly string[]
  /** Archived, but past the pointer lines: common identifiers are the easiest to find unaided. */
  readonly rest: readonly string[]
}

/** Where the exact query identifiers a search page does not show are archived — in another
 *  layer (tool output, model thinking), or lower in the same result — so a miss at one depth
 *  never reads as a miss everywhere. `hits` are the caller's own ranked results: their tail
 *  needs no fetch. One unbounded probe of every layer finds each identifier anywhere. A merged
 *  hit stands for its copies and carries their identifiers in union, so a place is the concrete
 *  page that literally holds the identifier, kept page first, and only a kept page that holds
 *  one literally shows it; a note is a summary and comes last. `ranked` is that probe's own
 *  result, `search(query, corpus, MAX_SAFE_INTEGER, "full")`, when the caller has run it
 *  already — at the full depth it is the caller's search too, whose limit is applied last —
 *  and is searched for again only when absent. */
export function pointers(query: string, corpus: readonly SearchDocument[], layer: Layer, hits: readonly SearchHit[], ranked?: readonly SearchHit[]): PointerFound {
  const identifiers = identifiersOf(query)
  // A thinking page and a conversation page of one episode share its id, and hold
  // different bytes: a page is its layer and its id together.
  const pageKey = (id: string, thinking?: boolean) => `${thinking ? "t" : "c"}${id}`
  const documents = new Map(corpus.map((document) => [pageKey(document.id, document.thinking), document]))
  // Shown is literal on each kept page: a merged hit carries its copies' identifiers in
  // union, and its line shows the kept page's snippet alone.
  const shown = new Set(hits.slice(0, SEARCH_PAGE_HITS).flatMap((hit) => identifiers.filter((needle) => {
    const document = documents.get(pageKey(hit.id, hit.thinking))
    return document !== undefined && onPage(document, hit.page, needle) !== undefined
  }).map((needle) => needle.raw)))
  // A bare number names nothing specific: counts, dates and line numbers all match one.
  const missing = identifiers.filter((needle) => !shown.has(needle.raw) && !/^\p{N}+$/u.test(needle.raw))
  if (!missing.length) return { places: [], absent: [], rest: [] }
  const below = hits.slice(SEARCH_PAGE_HITS)
  const belowPages = new Set(below.flatMap((hit) => [hit, ...(hit.also ?? [])].map((at) => `${pageKey(at.id, hit.thinking)}#${at.page}`)))
  // An original comes first — the layer's own home, then tool output, then the conversation —
  // ahead of reasoning, and a note is a summary, never an original: it comes after every
  // home that holds one.
  const priority: readonly Pointer["home"][] = layer === "full" ? ["tools", "conversation", "thinking", "note"] : [layer, "tools", "conversation", "thinking", "note"]
  const order = [...below, ...(ranked ?? search(query, corpus, Number.MAX_SAFE_INTEGER, "full"))]
  const located = missing.map((needle) => {
    const candidates: (Omit<Pointer, "identifiers" | "target" | "outsideChain" | "excerpt"> & { readonly id: string; readonly page: number; readonly at: number; readonly document: SearchDocument })[] = []
    const seen = new Set<string>()
    for (const hit of order) {
      if (!hit.identifiers?.includes(needle.raw)) continue
      for (const at of [hit, ...(hit.also ?? [])]) {
        // A copy listed under a hit is a page of the hit's own layer.
        const document = documents.get(pageKey(at.id, hit.thinking)), key = `${pageKey(at.id, hit.thinking)}#${at.page}`
        const offset = document ? onPage(document, at.page, needle) : undefined
        if (!document || offset === undefined || seen.has(key)) continue
        seen.add(key)
        candidates.push({ id: at.id, page: at.page, home: document.thinking ? "thinking" : document.note || document.graduated ? "note" : document.layer ?? "conversation",
          below: belowPages.has(key), at: offset, document })
        break
      }
    }
    // Homes keep their priority; within one, the query's own ranking orders the places.
    return { needle, candidates: candidates.sort((a, b) => priority.indexOf(a.home) - priority.indexOf(b.home)) }
  })
  // The rarest identifier first: its page is the hardest to find unaided.
  const found = located.filter((item) => item.candidates.length).sort((a, b) => a.candidates.length - b.candidates.length)
  const best = new Map(located.map((item) => [item.needle.raw, item.candidates[0]]))
  const places: Pointer[] = [], covered = new Set<string>(), pointed = new Set<string>()
  // One line per identifier; lines left over add a second place in another home.
  for (const second of [false, true]) for (const { needle, candidates } of found) {
    if (places.length >= POINTER_LINES || (second ? !pointed.has(needle.raw) : covered.has(needle.raw))) continue
    const chosen = second ? candidates.find((candidate) => candidate.home !== candidates[0].home) : candidates[0]
    if (!chosen) continue
    // The page also stands for an uncovered identifier it holds literally, as long as this
    // home is that identifier's own best: a summary never absorbs what an original holds.
    const held = missing.filter((other) => other === needle || (!covered.has(other.raw) && best.get(other.raw)?.home === chosen.home && onPage(chosen.document, chosen.page, other) !== undefined))
    for (const other of held) covered.add(other.raw)
    if (!second) pointed.add(needle.raw)
    places.push({ identifiers: held.map((other) => other.raw), target: chosen.document.note ? `catalog ${chosen.id.split("#")[0]} page ${chosen.page}`
      : address(chosen.id, chosen.page, chosen.home === "thinking" ? "thinking" : undefined), home: chosen.home, below: chosen.below,
      outsideChain: !!chosen.document.outsideChain, excerpt: snippet(chosen.document.text, chosen.at, 80, 320) })
  }
  return { places, absent: located.filter((item) => !item.candidates.length).map((item) => item.needle.raw),
    rest: found.filter((item) => !covered.has(item.needle.raw)).map((item) => item.needle.raw) }
}

const quoted = (list: readonly string[]): string => list.map((raw) => `"${raw}"`).join(", ")

/** The pointer lines of a search page. */
export function formatPointers(found: PointerFound, scope?: string): string {
  const lines = found.places.map((place) => `- ${quoted(place.identifiers)} ${place.below ? "lower in this result"
    : place.home === "tools" ? "in tool output" : place.home === "thinking" ? "in model thinking (unverified)" : place.home === "note" ? "in an archive note" : "in the conversation"}${place.outsideChain ? " (outside the active episode chain)" : ""} — recall id=${place.target}: ${place.excerpt}`)
  if (found.rest.length) lines.push(`- ${quoted(found.rest)} ${found.rest.length === 1 ? "is" : "are"} archived too; narrow the query to ${found.rest.length === 1 ? "it" : "them"}.`)
  if (found.absent.length) lines.push(`- ${quoted(found.absent)} ${found.absent.length === 1 ? "appears" : "appear"} on no archived page${scope ? ` in ${scope}` : ""}.`)
  return lines.join("\n")
}

/** A first page without a single hit: say where the query's exact identifiers are archived. */
export function formatMiss(found: PointerFound, scope?: string): string {
  if (found.places.length) return `No matching snippets. Where exact query identifiers appear:\n${formatPointers(found, scope)}`
  if (found.absent.length) return `No matching snippets. ${quoted(found.absent)} ${found.absent.length === 1 ? "appears" : "appear"} on no archived page${scope ? ` in ${scope}` : ""}; try broader keywords.`
  return "No matching snippets. Try broader keywords or exact identifiers."
}

function pageBounds(text: string, pageChars: number): number[] {
  const bounds = [0]
  while (bounds[bounds.length - 1] < text.length) {
    let end = Math.min(text.length, bounds[bounds.length - 1] + pageChars)
    if (splitsPair(text, end)) end--
    bounds.push(end)
  }
  if (bounds.length === 1) bounds.push(0)
  return bounds
}

/** Paginate without splitting UTF-16 surrogate pairs; joining all pages reconstructs the original. */
export function paginate(text: string, page = 1, pageChars = RECALL_PAGE_CHARS): { content: string; page: number; pages: number; nextPage?: number } {
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageChars) || pageChars < 2) throw new RangeError("Invalid page or page size")
  const bounds = pageBounds(text, pageChars)
  const pages = bounds.length - 1
  if (page > pages) throw new RangeError(`Page must be between 1 and ${pages}`)
  return { content: text.slice(bounds[page - 1], bounds[page]), page, pages, ...(page < pages ? { nextPage: page + 1 } : {}) }
}

const pretty = (value: unknown) => JSON.stringify(value, null, 2) ?? "null"
const text = (value: unknown) => typeof value === "string" ? value : ""

/** A conversation tag identifies a call, it does not carry it: inputs past this size (a
 *  hand-rolled script, a long heredoc) reduce to their head plus the omitted count, and
 *  the whole original stays one hop away at the tag's recall pointer. */
export const TAG_INPUT_CHARS = 200
const tagBody = (value: string): string => {
  if (value.length <= TAG_INPUT_CHARS) return value
  let end = TAG_INPUT_CHARS
  if (splitsPair(value, end)) end--
  return `${value.slice(0, end)}… (+${value.length - end} chars)`
}

/** Error text quotes caller input; clip it so a pathological target cannot flood the reply. */
const clip = (value: string, max = 120): string => {
  if (value.length <= max) return value
  let end = max
  if (splitsPair(value, end)) end--
  return `${value.slice(0, end)}…`
}

/** Carry exact attachment and echo offsets through nested formatting; labels may also occur in ordinary text. */
function render(parts: readonly Fragment[], separator: string, files: RecallFile[], echoes: [number, number][] = []): string {
  let offset = 0
  const chunks: string[] = []
  for (const part of parts) {
    if (!part.text) continue
    if (chunks.length) offset += separator.length
    for (const file of part.files ?? []) files.push({ ...file, offset: offset + file.offset })
    for (const range of part.echoes ?? []) echoes.push([offset + range[0], offset + range[1]])
    chunks.push(part.text)
    offset += part.text.length
  }
  return chunks.join(separator)
}

function callOutput(call: ArchivedCall, files: RecallFile[]): string {
  if (call.result.type === "text" && typeof call.result.value === "string") return call.result.value
  if (call.result.type === "content") return toolContent(call.result.value, files)
  if (call.result.type === "error" && object(call.result.value) && Array.isArray(call.result.value.content)) {
    const contentFiles: RecallFile[] = []
    return render([{ text: pretty(call.result.value.error) }, { text: toolContent(call.result.value.content, contentFiles), files: contentFiles }], "\n", files)
  }
  return pretty(call.result.value)
}

export function formatCall(call: ArchivedCall, files: RecallFile[] = [], echoes: [number, number][] = []): string {
  const outputFiles: RecallFile[] = []
  const rendered = render([{ text: `Tool call ${call.id}\nTool: ${call.name}\nInput:\n${pretty(call.input)}\nOutput:\n` }, { text: callOutput(call, outputFiles), files: outputFiles }], "", files)
  // A recall call re-presents evidence archived elsewhere: its query only names what was
  // looked for and its output quotes the original. The whole call is marked as echo so
  // search never ranks it against that original, while pages stay byte-aligned with the fetch.
  if (call.name === "recall") echoes.push([0, rendered.length])
  return rendered
}

const INLINE_TEXT_MIMES = ["text/plain", "application/x-directory"]

/** An inline text attachment decodes so its bytes stay readable and searchable. In the
 *  conversation layer it is a tag like any heavy input; the row original is its home. */
function attachmentPart(value: unknown, layer: Layer, pointer?: string): Fragment {
  if (!object(value)) return { text: "" }
  const source = text(value.uri) || (object(value.source) ? text(value.source.uri) : "")
  const mime = text(value.mime)
  const data = typeof value.data === "string" ? value.data : ""
  const uri = data && mime ? `data:${mime};base64,${data}` : source
  const name = text(value.name) || (source.startsWith("data:") ? "inline attachment" : source) || "inline attachment"
  if (data && INLINE_TEXT_MIMES.includes(mime)) {
    try {
      const decoded = new TextDecoder().decode(Uint8Array.from(atob(data), (char) => char.charCodeAt(0)))
      if (layer === "conversation" && pointer) return { text: `[Attached ${mime}: ${name} (${decoded.length} chars) → recall id=${pointer}]` }
      return { text: `[Attached ${mime}: ${name}]\n${text(value.description)}\n${decoded}` }
    } catch { /* Preserve malformed text as a native attachment rather than lose bytes. */ }
  }
  const files: RecallFile[] = []
  if (uri && mime) files.push({ offset: 0, file: { type: "file", uri, mime, ...(text(value.name) ? { name: text(value.name) } : {}) } })
  return { text: `[Attached ${mime || "file"}: ${name}]`, files }
}

/** An activated skill is injected content, not dialogue: the conversation layer carries a
 *  tag naming it; the row original is the skill text's home. */
function skillText(name: string, body: string, layer: Layer, pointer: string): string {
  if (!body) return `[Skill activated: ${name}]`
  if (layer === "conversation" && pointer) return `[Skill activated: ${name} (${body.length} chars) → recall id=${pointer}]`
  return `[Skill activated: ${name}]\n${body}`
}

function toolContent(value: unknown, files: RecallFile[]): string {
  if (!Array.isArray(value)) return ""
  return render(value.map((item): Fragment => {
    if (!object(item)) return { text: "" }
    if (item.type === "text") return { text: text(item.text) }
    // Tool output attachments always decode inline: the call original is their home.
    return attachmentPart(item, "full")
  }), "\n", files)
}

type Resolve = (id: string) => ArchivedCall | undefined

/** Render one tool call inline as a fragment. The output is sourced from the stored `calls/`
 *  original when a resolver is supplied (the authoritative first original), else from row state. */
function toolPart(part: Record<string, unknown>, layer: Layer, resolve: Resolve | undefined): Fragment {
  const state = object(part.state) ? part.state : {}
  const id = text(part.id), name = text(part.name)
  const input = JSON.stringify(state.input) ?? "null"
  // In the conversation layer a call is only a runnable tag: its output — and, when heavy,
  // its input — is one hop away, never inline. A recall tag carries a query, not evidence:
  // marked as echo so search never surfaces the search itself as a hit.
  if (layer === "conversation") {
    const tag = `[Tool ${name} ${tagBody(input)} → recall id=${shortId(id)}]`
    return name === "recall" ? { text: tag, echoes: [[0, tag.length]] } : { text: tag }
  }
  const outputFiles: RecallFile[] = []
  const original = resolve?.(id)
  let body: string
  if (original) body = callOutput(original, outputFiles)
  else {
    const error = state.status === "error" ? object(state.error) ? text(state.error.message) : text(state.error) : ""
    // The archive stores a completed call's row without its output once the call original is
    // saved. Reaching here means that original cannot be read: a gap, not an empty output.
    const output = text(state.status) === "completed" && !Array.isArray(state.content)
      ? `[Tool output unavailable: its call original cannot be read; recall gap ${shortId(id)}]`
      : ["completed", "error"].includes(text(state.status)) ? toolContent(state.content, outputFiles) : ""
    body = render([{ text: error }, { text: output }], "\n", outputFiles)
  }
  const files: RecallFile[] = []
  const tool = render([{ text: `[Tool ${name} ${input}]:` }, { text: body, files: outputFiles }], "\n", files)
  // A recall rendering is a re-presentation of evidence archived elsewhere: marked as echo so
  // search never ranks it against the original it quotes.
  return { text: tool, files, ...(name === "recall" ? { echoes: [[0, tool.length]] as [number, number][] } : {}) }
}

/** A step's reasoning alone. The thinking layer is the one place past model reasoning
 *  is rendered: labeled by the calls it precedes, so a doubt about a step is settled at
 *  the right page without paging through that step's tool output. Only the block's settled
 *  tail scores: its label and head are echo, so fetch and search agree on pages. */
function thinkingPart(content: readonly unknown[], echoes: [number, number][]): string {
  const thoughts = content.flatMap((part) => object(part) && part.type === "reasoning" && text(part.text) ? [text(part.text)] : [])
  if (!thoughts.length) return ""
  const calls = content.flatMap((part) => object(part) && part.type === "tool" && text(part.name) ? [text(part.name)] : [])
  const label = `[Thinking${calls.length ? ` before ${calls.join(", ")}` : ""}]:\n`
  const body = thoughts.join("\n")
  echoes.push([0, label.length + tailStart(body)])
  return `${label}${body}`
}

/** Render the useful contents of a stored row at a given layer, without transport or provider metadata. */
function transcriptRow(row: unknown, layer: Layer, resolve: Resolve | undefined, files: RecallFile[], echoes: [number, number][] = []): string {
  if (!object(row) || typeof row.type !== "string") throw new Error("Invalid archived row")
  // The thinking layer is reasoning alone: no dialogue, skill or attachment rides along.
  if (layer === "thinking") return row.type === "assistant" && Array.isArray(row.content) ? thinkingPart(row.content, echoes) : ""
  const dialogue = layer !== "tools"
  if (row.type === "user") {
    const pointer = text(row.id) ? shortId(text(row.id)) : ""
    const skills = Array.isArray(row.skills) ? row.skills.flatMap((skill) => object(skill) && text(skill.text)
      ? [{ text: skillText(text(skill.name), text(skill.text), layer, pointer) }] : []) : []
    const attachments = Array.isArray(row.files) ? row.files.map((file) => attachmentPart(file, layer, pointer)) : []
    // The tools layer drops the user's words (they live in the conversation home) but keeps
    // injected content: this row original is the skill and attachment text's home.
    const spoken = dialogue ? [{ text: `[User]: ${text(row.text)}` }] : []
    return render([...skills, ...spoken, ...attachments], "\n", files)
  }
  if (row.type === "assistant") {
    if (!Array.isArray(row.content)) return ""
    return render(row.content.flatMap((part): Fragment[] => {
      if (!object(part)) return []
      if (part.type === "text") return dialogue ? [{ text: `[Assistant]: ${text(part.text)}` }] : []
      if (part.type !== "tool" || !object(part.state)) return []
      return [toolPart(part, layer, resolve)]
    }), "\n", files, echoes)
  }
  if (row.type === "shell") {
    const output = object(row.output) ? text(row.output.output) : ""
    if (layer === "conversation") return `[Shell ${tagBody(text(row.command))} → recall id=${shortId(text(row.id))}]`
    return `[Shell]: ${text(row.command)}\n${output}`
  }
  if (row.type === "synthetic") return dialogue ? `[Synthetic]: ${text(row.text)}` : ""
  if (row.type === "skill") return skillText(text(row.name), text(row.text), layer, text(row.id) ? shortId(text(row.id)) : "")
  if (row.type === "system") return dialogue ? `[System]: ${text(row.text)}` : ""
  if (row.type === "location-switched" && object(row.location)) return dialogue ? `[User]: The working directory has been changed to ${text(row.location.directory)}.` : ""
  if (row.type === "compaction") return dialogue ? `[Checkpoint]: ${text(row.summary)}` : ""
  return ""
}

export type TranscriptOptions = {
  readonly layer?: Layer
  readonly gap?: boolean
  readonly title?: string
  readonly files?: RecallFile[]
  readonly echoes?: [number, number][]
  readonly call?: Resolve
}

/** Render a stored episode. `options` selects the layer, gap disclosure, title, and
 *  the collectors for attachments, echoes, and call originals. */
export function formatTranscript(id: string, rows: readonly { readonly id: string; readonly text?: string }[], options: TranscriptOptions = {}): string {
  const { layer = "full", gap = false, title, files = [], echoes = [], call } = options
  // At the thinking layer only model words score: the header and every gap marker is echo.
  const frame = (text: string): Fragment => ({ text, ...(layer === "thinking" ? { echoes: [[0, text.length]] as [number, number][] } : {}) })
  const head = `Episode ${id}${title ? ` — ${title}` : ""}`
  const parts: Fragment[] = [frame(layer === "tools" ? `${head} — tool output` : layer === "conversation" ? `${head} — conversation`
    : layer === "thinking" ? `${head} — model thinking (past reasoning, unverified; not evidence of results)` : `${head}: raw transcript`)]
  if (gap) parts.push(frame("Recall gap: some raw history was not archived."))
  for (const row of rows) {
    if (row.text === undefined) { parts.push(frame("[Unavailable archived row; recall gap]")); continue }
    try {
      const local: RecallFile[] = [], rowEchoes: [number, number][] = []
      parts.push({ text: transcriptRow(JSON.parse(row.text), layer, call, local, rowEchoes), files: local, echoes: rowEchoes })
    } catch { parts.push(frame("[Invalid archived row; recall gap]")) }
  }
  return render(parts, "\n\n", files, echoes)
}

/** One episode's thinking as a search document: the exact bytes `layer thinking` fetches,
 *  with only each step's settled tail left to score, so a hit's page is the page a fetch
 *  returns. An episode without reasoning yields no document and joins no corpus. The
 *  lexicon caches per document object, so `episodes` is bound here: a spread copy pushed
 *  in its place would be lexed a second time on every rebuild. */
export function thinkingDocument(id: string, rendered: { readonly text: string; readonly echoes?: readonly (readonly [number, number])[] }, episodes: readonly string[] = [id]): SearchDocument | undefined {
  const document: SearchDocument = { id, text: rendered.text, echoes: rendered.echoes, thinking: true, boost: THINKING_BOOST, episodes }
  return pagesOf(document).some((page) => page.length) ? document : undefined
}

/** Render one stored row (its raw JSON) as a standalone tools-layer document:
    the exact text an opaque `recall msg_…` fetch returns, so search pages align.
    For user and skill rows this is the home of injected content (skill text, decoded
    inline attachments); dialogue itself stays in the episode conversation home.
    A row that cannot be parsed or rendered degrades to the transcript's gap
    marker, the same way episodes disclose unreadable rows. */
export function formatRow(raw: string, resolve?: Resolve, files: RecallFile[] = [], echoes: [number, number][] = []): string {
  try {
    return transcriptRow(JSON.parse(raw), "tools", resolve, files, echoes)
  } catch {
    return "[Invalid archived row; recall gap]"
  }
}

/** Search and fetch page this exact, immutable original. Relative age belongs on
 *  the search-result label, never inside the paginated provenance or note bytes. */
export function formatGraduated(note: { readonly id: string; readonly note: string; readonly session: string }): string {
  return `Graduated session note ${note.id} (from session ${shortId(note.session)})\n${note.note}`
}

/** Full opaque IDs are always unambiguous. Prefixes remain accepted as user input. */
export function shortId(id: string): string {
  return id
}

/** The lean, copy-paste-runnable target the system renders everywhere: `E57 layer tools page 2`. */
export function address(id: string, page?: number, layer?: Layer): string {
  let out = shortId(id)
  if (layer && layer !== "conversation") out += ` layer ${layer}`
  if (page !== undefined) out += ` page ${page}`
  return out
}

export type ParsedTarget =
  | { readonly kind: "catalog"; readonly entry?: string; readonly objective?: string; readonly all?: boolean; readonly page?: number }
  | { readonly kind: "episode"; readonly handle: string; readonly layer?: Layer; readonly page?: number }
  | { readonly kind: "opaque"; readonly handle: string; readonly page?: number }
  | { readonly kind: "error"; readonly message: string }

/** Parse a lean target address: a handle plus optional `layer <L>` and `page <n>` pairs.
    `catalog` instead takes one view: `all`, one exact entry label (E<n>), or the objective
    era holding an episode (`objective E<n>`).
    A copied `recall id=…` suggestion may carry its own field marker or command word;
    no real handle starts with either, so both are tolerated and stripped. */
export function parseTarget(input: string): ParsedTarget {
  const tokens = input.trim().replace(/^(recall\s+)?id=/, "").split(/\s+/).filter(Boolean)
  if (!tokens.length) return { kind: "error", message: "Provide a target: catalog, an episode (E57), a tool call, or an archived row." }
  const handle = tokens[0]
  if (handle === "catalog") {
    let entry: string | undefined, objective: string | undefined, all = false, page: number | undefined
    for (let i = 1; i < tokens.length; i++) {
      const key = tokens[i], value = tokens[i + 1]
      if (key === "page" && value !== undefined && /^\d+$/.test(value)) {
        if (!Number.isSafeInteger(Number(value)) || Number(value) < 1) return { kind: "error", message: "Page must be a positive safe integer." }
        page = Number(value)
        i++
      }
      else if (key === "all") all = true
      else if (key === "objective" && value !== undefined && /^E\d+$/.test(value) && objective === undefined) { objective = value; i++ }
      else if (/^E\d+$/.test(key) && entry === undefined) entry = key
      else return { kind: "error", message: `Cannot parse catalog target near "${clip(key)}". Use: catalog [all | E<n> | objective E<n>] [page N].` }
    }
    if ([all, entry !== undefined, objective !== undefined].filter(Boolean).length > 1) return { kind: "error", message: "catalog takes one view: all, one entry label (E<n>), or one objective's episodes (objective E<n>)." }
    return { kind: "catalog", ...(all ? { all: true } : {}), ...(entry !== undefined ? { entry } : {}), ...(objective !== undefined ? { objective } : {}), ...(page !== undefined ? { page } : {}) }
  }
  let layer: Layer | undefined, page: number | undefined
  for (let i = 1; i < tokens.length; i++) {
    const key = tokens[i], value = tokens[i + 1]
    if (key === "layer" && value !== undefined && (LAYERS as readonly string[]).includes(value)) { layer = value as Layer; i++ }
    else if (key === "page" && value !== undefined && /^\d+$/.test(value)) {
      if (!Number.isSafeInteger(Number(value)) || Number(value) < 1) return { kind: "error", message: "Page must be a positive safe integer." }
      page = Number(value)
      i++
    }
    else return { kind: "error", message: `Cannot parse target near "${clip(key)}". Use: <target> [layer conversation|tools|full] [page N].` }
  }
  if (/^E\d/.test(handle)) return { kind: "episode", handle, ...(layer !== undefined ? { layer } : {}), ...(page !== undefined ? { page } : {}) }
  if (layer !== undefined) return { kind: "error", message: "layer applies only to an episode (E57)." }
  return { kind: "opaque", handle, ...(page !== undefined ? { page } : {}) }
}

/** git-style resolution: an exact ID wins, a unique prefix resolves, an ambiguous one lists candidates. */
export function resolveHandle(handle: string, ids: readonly string[]): { readonly id: string } | { readonly error: string } {
  const exact = ids.find((id) => id === handle)
  if (exact) return { id: exact }
  const matches = ids.filter((id) => id.startsWith(handle))
  if (matches.length === 1) return { id: matches[0] }
  if (matches.length > 1) return { error: `Ambiguous target "${clip(handle)}"; candidates: ${matches.slice(0, 5).map(shortId).join(", ")}${matches.length > 5 ? ", …" : ""}` }
  return { error: `No matching episode, tool call, or archived row for "${clip(handle)}". Try a query search by content instead.` }
}

/** Return attachments only on the page where their label starts, never as base64 text.
    Without page, return the whole original up to RECALL_ALL_CHARS in one call; an explicit
    page steps through larger originals in RECALL_PAGE_CHARS pages. A page beyond the last
    is reported as content naming the last page — a range hint, not a failure. `base` is
    the lean target (handle plus any layer), without the page. */
export function recallPage(base: string, text: string, page?: number, files: readonly RecallFile[] = []): RecallContent {
  const bounds = pageBounds(text, RECALL_PAGE_CHARS)
  const pages = bounds.length - 1
  const attach = (from: number, to: number) => files.filter(({ offset }) => offset >= from && offset < to).map(({ file }) => file)
  if (page === undefined) {
    const shown = Math.min(pages, RECALL_ALL_CHARS / RECALL_PAGE_CHARS)
    const end = bounds[shown]
    const attached = attach(0, end)
    // The label reports the call that was made; paging advice stays in the parenthetical,
    // and originals beyond the cap point at query-first retrieval before raw paging.
    const label = shown < pages
      ? `recall id=${base} (whole output too large: first ${end} of ${text.length} characters; use a query to locate the relevant page first, or continue at page ${shown + 1})`
      : `recall id=${base} (whole output)`
    const whole = `${label}\n${text.slice(0, end)}`
    return attached.length ? [{ type: "text", text: whole }, ...attached] : whole
  }
  if (!Number.isSafeInteger(page) || page < 1) throw new RangeError("Invalid page")
  if (page > pages) return `recall id=${base} page ${page} is out of range: this original has ${pages} page${pages === 1 ? "" : "s"}; the last page is ${pages}.`
  const attached = attach(bounds[page - 1], bounds[page])
  const result = paginate(text, page)
  const content = `recall id=${base} page ${page} (page ${page} of ${result.pages}${result.nextPage ? `; next page: ${result.nextPage}` : ""})\n${result.content}`
  return attached.length ? [{ type: "text", text: content }, ...attached] : content
}
