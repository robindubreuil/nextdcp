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
export type SearchHit = { readonly id: string; readonly page: number; readonly score: number; readonly snippet: string
  /** The match's span in `snippet`, not counting its lead ellipsis: a shorter line opens and
   *  closes around it, never inside it. */
  readonly match: readonly [number, number]; readonly note?: boolean; readonly thinking?: boolean; readonly graduated?: { readonly session: string; readonly end: number }; readonly outsideChain?: boolean; readonly also?: readonly Location[]
  /** Query identifiers this page holds literally (an exact path, symbol, version or number). */
  readonly identifiers?: readonly string[] }
export const RECALL_PAGE_CHARS = 6_000
/** Whole-original recall returns up to five pages in one call; only larger originals page. */
export const RECALL_ALL_CHARS = 5 * RECALL_PAGE_CHARS
/** Hits to a page of search results. A line's width follows its rank (lineExcerpt): the
 *  first two carry the whole excerpt, the rest a window around the match, so a page holds
 *  ten at about the size four full lines took — a capped result was ten pages, and the
 *  model turned past the first ten times in 1,670 searches. */
export const SEARCH_PAGE_HITS = 10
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
// A run is read from a table; only a surrogate pair asks the regex, in pieces of at most
// 1024 characters that stay one word: the engine keeps a backtrack entry per character of a
// greedy run on its own stack, so an unbounded run would throw instead of search.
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
// Word characters are found by a scan, not a regex match: a unit of the BMP is a table
// lookup, whatever its script, and only a surrogate asks the Unicode classes at a sticky
// position, since the class of a pair is not its units'. The table's part at or above 0x80
// is read from the regex once a process, at the first such unit met.
/** What a unit is: bit 1 (1) a word character and bit 2 (2) at or above 0x80. So 0 a
 *  separator, 1 an ASCII letter, digit or underscore, 3 a word character of the rest of
 *  the BMP, and 2 alone a surrogate, whose class the regex decides on the string. */
const KIND = new Uint8Array(0x1_0000)
for (let code = 48; code < 58; code++) KIND[code] = 1
for (let code = 65; code < 91; code++) KIND[code] = 1
for (let code = 97; code < 123; code++) KIND[code] = 1
KIND[95] = 1
KIND.fill(2, 0x80)
/** The characters a word is made of. */
const WORD_CHARS = "\\p{L}\\p{M}\\p{N}_"
const anyWord = new RegExp(`[${WORD_CHARS}]{1,1024}`, "uy")
const anyChar = new RegExp(`[${WORD_CHARS}]`, "uy")
/** Whether the units at or above 0x80 outside the surrogates are classified. */
let classified = false
/** Reads their classes from the regex into the table: about 15 ms, once a process. The
 *  regex is not sticky: a sticky one keeps its place across tests of different strings. */
const oneWordChar = new RegExp(`[${WORD_CHARS}]`, "u")
function classify(): void {
  for (let unit = 0x80; unit < 0xd800; unit++) KIND[unit] = oneWordChar.test(String.fromCharCode(unit)) ? 3 : 0
  for (let unit = 0xe000; unit < 0x1_0000; unit++) KIND[unit] = oneWordChar.test(String.fromCharCode(unit)) ? 3 : 0
  classified = true
}
const high = (unit: number) => unit >= 0xd800 && unit <= 0xdbff
const low = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff
/** The units of the word character at `at`: 0 when there is none. A unit of the BMP is a
 *  table lookup; a surrogate asks the regex, since the class of a pair is not its units'. */
const wordUnits = (text: string, at: number): number => {
  const code = text.charCodeAt(at)
  if (code >= 0x80 && !classified) classify()
  const kind = KIND[code]
  if (kind !== 2) return kind ? 1 : 0
  anyChar.lastIndex = at
  return anyChar.test(text) ? (high(code) ? 2 : 1) : 0
}
// A cursor reads a text from a window: the text's units copied once, as UTF-16, into one
// reusable buffer. A unit read from a typed array is a load where charCodeAt is a dispatch
// on the string's representation (measured: 1.3 ns per char against 3.9 for the same loop;
// the copy 0.1). One text is in the window at a time: it holds the text of the last seek.
let buffer: Buffer = Buffer.allocUnsafe(0)
let view = new Uint16Array(buffer.buffer, buffer.byteOffset, 0)
/** Copies text[lo, hi) to the start of the window; the buffer grows to fit. */
function copy(text: string, lo: number, hi: number): Uint16Array {
  const count = hi - lo
  if (view.length < count) {
    buffer = Buffer.allocUnsafe(Math.max(count, view.length * 2) * 2)
    view = new Uint16Array(buffer.buffer, buffer.byteOffset, buffer.length >> 1)
  }
  buffer.write(lo ? text.slice(lo, hi) : text, 0, count * 2, "utf16le")
  return view
}
/** How far past `to` the window reaches: a run open at `to` is read whole, and a longer
 *  one past it has the window doubled until it ends. */
const WINDOW_SLACK = 1024
const NO_ECHOES: readonly (readonly [number, number])[] = []
/** A scan's place in one text: the word runs read in order within [from, to), and the echo
 *  ranges stepped over. A run is the longest sequence of word characters. A run open at
 *  `from` is read from its start and one that opens before `to` is read whole, so a caller
 *  bound to [from, to) keeps a word's true text and drops what lies outside by offset.
 *  `index`, `end` and `ascii` are the run `nextRun` returned last. */
type Cursor = {
  text: string
  /** The window: `units[0, count)` holds the units of `text.slice(base, base + count)`. */
  units: Uint16Array
  base: number; count: number
  from: number; to: number
  echoes: readonly (readonly [number, number])[]
  /** The next unit to read. */
  at: number
  index: number; end: number
  /** The run is one ASCII word, lowercased by the fold alone. */
  ascii: boolean
  /** The first echo range ending after the last word read. */
  echo: number
}
/** Sets the cursor on [from, to) of `text`, backed up to the start of a run open at
 *  `from`; a unit inside a pair steps back to the pair's start. */
function seek(cursor: Cursor, text: string, from: number, to: number, echoes: readonly (readonly [number, number])[]): void {
  cursor.text = text; cursor.from = from; cursor.to = to; cursor.echoes = echoes
  cursor.index = -1; cursor.end = -1; cursor.ascii = true; cursor.echo = 0
  cursor.at = from
  if (from > 0 && wordUnits(text, from)) while (cursor.at > 0) {
    let at = cursor.at - 1
    if (low(text.charCodeAt(at)) && at > 0 && high(text.charCodeAt(at - 1))) at--
    if (!wordUnits(text, at)) break
    cursor.at = at
  }
  cursor.base = cursor.at
  cursor.units = copy(text, cursor.at, Math.min(text.length, to + WINDOW_SLACK))
  cursor.count = Math.min(text.length, to + WINDOW_SLACK) - cursor.at
}
const cursorOver = (text: string, from: number, to: number, echoes: readonly (readonly [number, number])[]): Cursor => {
  const cursor: Cursor = { text: "", units: view, base: 0, count: 0, from: 0, to: 0, echoes: NO_ECHOES, at: 0, index: -1, end: -1, ascii: true, echo: 0 }
  seek(cursor, text, from, to, echoes)
  return cursor
}
/** Advances to the next run that opens before `to`; false once none is left. The units
 *  are read at `i` of the window, which is `base + i` of the text. */
function nextRun(cursor: Cursor): boolean {
  const text = cursor.text, base = cursor.base
  const units = cursor.units
  let i = cursor.at - base
  const stop = Math.min(cursor.to, text.length) - base
  // The run open at `to` is read whole; nothing that opens later is read.
  for (;;) {
    if (i >= stop) { cursor.at = i + base; return false }
    const kind = KIND[units[i]]
    if (kind & 1) break
    // A class of 2 alone is a surrogate, or a unit not classified yet.
    if (kind !== 2) { i++; continue }
    if (!classified) { classify(); continue }
    // A surrogate may open a word: the Unicode classes decide. A well-formed pair that is
    // no word character is stepped over whole; a lone unit is one character wide, so the
    // word after a lone surrogate is not lost.
    const code = units[i]
    anyWord.lastIndex = i + base
    if (anyWord.test(text)) break
    i += high(code) && low(text.charCodeAt(i + base + 1)) ? 2 : 1
  }
  cursor.index = i + base
  const end = runEnd(cursor, i)
  cursor.end = end + base
  cursor.at = cursor.end
  return true
}
/** Reads the run open at window index `from` to its end, which it returns in the window:
 *  a unit of the BMP by the table, a surrogate's word characters by the regex in a match
 *  of at most 1024 characters — the engine keeps a backtrack entry per character of a
 *  greedy run on its own stack — so the pieces of one run stay one word. Sets `ascii`.
 *  A run that runs on past the window, which only one open at `to` does, has the rest of
 *  the text copied. */
function runEnd(cursor: Cursor, from: number): number {
  const text = cursor.text, base = cursor.base
  let units = cursor.units
  let i = from, count = cursor.count, ascii = true
  for (;;) {
    if (i >= count) {
      if (base + count >= text.length) break
      // The window doubles, never jumps to the document's end: a long run straddling a
      // page bound costs copies proportional to its own length under a page scan.
      const until = Math.min(text.length, base + count * 2)
      units = cursor.units = copy(text, base, until)
      count = cursor.count = until - base
      continue
    }
    const kind = KIND[units[i]]
    if (kind === 2) {
      // A class of 2 alone is a surrogate, or a unit not classified yet: a unit at or above
      // 0x80 that classes as no word character ends the run here.
      if (!classified) { classify(); continue }
      anyWord.lastIndex = i + base
      if (!anyWord.test(text)) break
      i = anyWord.lastIndex - base
      ascii = false
      continue
    }
    if (!(kind & 1)) break
    if (kind & 2) ascii = false
    i++
  }
  cursor.ascii = ascii
  return i
}
/** Whether a scan takes the word at `index`: it opens within the cursor's range and outside
 *  its echo ranges. The echo cursor steps to the first range ending after the word. Echoes
 *  of recall output are excluded from scoring only: pages and snippets stay byte-aligned
 *  with the fetchable text, so hit pages always fetch what they name. */
function admits(cursor: Cursor, index: number): boolean {
  if (index < cursor.from || index >= cursor.to) return false
  const echoes = cursor.echoes
  while (cursor.echo < echoes.length && echoes[cursor.echo][1] <= index) cursor.echo++
  return !(cursor.echo < echoes.length && index >= echoes[cursor.echo][0])
}
/** The words of the run [index, end): the run itself when it holds no CJK, else its CJK
 *  unigrams and overlapping bigrams beside its runs of other letters. */
function lexRun(text: string, index: number, end: number, out: Word[]): void {
  const run = text.slice(index, end)
  if (!cjk.test(run)) { out.push({ text: asciiWord(run) ?? run.normalize("NFKC").toLowerCase(), index, end }); return }
  const chars = Array.from(run)
  let at = index, latin = "", from = at
  for (let one = 0; one < chars.length; one++) {
    const char = chars[one]
    if (cjk.test(char)) {
      if (latin) { out.push({ text: latin.normalize("NFKC").toLowerCase(), index: from, end: at }); latin = "" }
      out.push({ text: char.normalize("NFKC"), index: at, end: at + char.length })
      if (chars[one + 1] && cjk.test(chars[one + 1])) out.push({ text: (char + chars[one + 1]).normalize("NFKC"), index: at, end: at + char.length + chars[one + 1].length })
    } else { if (!latin) from = at; latin += char }
    at += char.length
  }
  if (latin) out.push({ text: latin.normalize("NFKC").toLowerCase(), index: from, end: at })
}
/** A document's words with their original offsets. Exported for the differential test
 *  against the regex lexer it replaced. */
export const words = (text: string): Word[] => {
  const found: Word[] = [], cursor = cursorOver(text, 0, text.length, NO_ECHOES)
  while (nextRun(cursor)) lexRun(text, cursor.index, cursor.end, found)
  return found
}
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
/** A literal to locate on a page: an identifier or a phrase, at its index among a query's needles. */
type Needle = { readonly text: string; readonly terms: readonly string[]; readonly at: number }
type Match = { readonly index: number; readonly end: number }
/** A word a scan can resolve: its role in the query (1 carries a term, 2 opens a needle) and
 *  the needles it opens. A word outside the lexicon carries nothing a search reads. */
type Candidate = { readonly text: string; role: number; needles: Needle[] | undefined }
/** The query's words, for the two ways a scan reads one: an ASCII word is folded in place and
 *  looked up by its length and first character; any other comes normalized from the lexer. */
type Lexicon = {
  /** `length * 128 + folded first character`: the ASCII candidates with that key. */
  readonly ascii: (Candidate[] | undefined)[]
  /** `folded first character * 128 + folded second character`: whether an ASCII candidate of
   *  more than one character opens with the pair; a one-character candidate fills its row.
   *  Both characters fold, so a word in capitals in the text still arms. */
  readonly pair: Uint8Array
  readonly byText: Map<string, Candidate>
}
const NO_MATCHES: readonly (Match | undefined)[] = []
const NO_NEEDLES: readonly Needle[] = []
const fold = (code: number): number => code >= 0x41 && code <= 0x5a ? code + 0x20 : code
function lexiconOf(terms: readonly string[], needles: readonly Needle[]): Lexicon {
  const byText = new Map<string, Candidate>()
  const candidate = (word: string, role: number): Candidate => {
    const known = byText.get(word)
    if (known) { known.role |= role; return known }
    const added: Candidate = { text: word, role, needles: undefined }
    byText.set(word, added)
    return added
  }
  for (const term of terms) candidate(term, 1)
  // Every term of a needle is a candidate: a word that equals the next term advances the
  // match and any other word ends it, so no follower text is ever built.
  for (const needle of needles) {
    const first = candidate(needle.terms[0], 2)
    for (const term of needle.terms.slice(1)) candidate(term, 0)
    ;(first.needles ??= []).push(needle)
  }
  // An ASCII candidate is found by its length and first character in a direct table, whose
  // size is that of the longest candidate; a scan arms a run only when a candidate opens
  // with its first two characters, so most words are counted where they close and the rest
  // stop at one table load.
  let longest = 0
  for (const word of byText.values()) if (word.text.length > longest && !/[^\x20-\x7e]/u.test(word.text)) longest = word.text.length
  const ascii = new Array<Candidate[] | undefined>((longest + 1) * 128)
  const pair = new Uint8Array(128 * 128)
  for (const word of byText.values()) {
    if (/[^\x20-\x7e]/u.test(word.text)) continue
    const code = fold(word.text.charCodeAt(0))
    if (word.text.length === 1) pair.fill(1, code * 128, code * 128 + 128)
    else pair[code * 128 + fold(word.text.charCodeAt(1))] = 1
    const key = word.text.length * 128 + code
    const bucket = ascii[key]
    if (bucket) bucket.push(word)
    else ascii[key] = [word]
  }
  return { ascii, pair, byText }
}
/** The lexicon's candidate the ASCII run [index, end) of the window folds to, compared
 *  where it lies. */
function folded(units: Uint16Array, index: number, end: number, lexicon: Lexicon): Candidate | undefined {
  const bucket = lexicon.ascii[(end - index) * 128 + fold(units[index])]
  if (!bucket) return undefined
  outer: for (const word of bucket) {
    for (let at = index + 1; at < end; at++) {
      if (fold(units[at]) !== word.text.charCodeAt(at - index)) continue outer
    }
    return word
  }
  return undefined
}
/** A needle awaiting its next term on the page: where it opened, and the echo cursor there. */
type Open = { readonly needle: Needle; readonly index: number; at: number; readonly echo: number }
/** One query's scan over its documents: the state every scan function reads and writes, so
 *  no scan creates a function per document and each stays one call target to the engine.
 *  Per document only a page's facts stay, once the page has a query word: memory per query
 *  is query-sized. The needles open and a page's matches are empty between ranges. */
type Scan = {
  readonly cursor: Cursor
  readonly lexicon: Lexicon
  readonly needles: readonly Needle[]
  readonly incidental: ReadonlySet<string>
  readonly scratch: Word[]
  /** The pages with a query word, as the ranking reads them. */
  readonly corpus: PageFacts[]
  /** The words read so far, on every page, and the pages so far. */
  total: number
  pages: number
  /** The document being scanned, its pages, and the one open. */
  document: SearchDocument
  bounds: number[]
  page: number
  /** The word count where the page opened; its length is final once it closes. */
  start: number
  facts: PageFacts | undefined
  /** The needles open at the last word, and each needle's first match on the page. */
  opens: Open[]
  found: (Match | undefined)[] | undefined
}
const NO_DOCUMENT: SearchDocument = { id: "", text: "" }
const NO_INCIDENTAL: ReadonlySet<string> = new Set()
const scanner = (lexicon: Lexicon, needles: readonly Needle[], incidental: ReadonlySet<string>): Scan => ({
  cursor: cursorOver("", 0, 0, NO_ECHOES), lexicon, needles, incidental, scratch: [], corpus: [],
  total: 0, pages: 0, document: NO_DOCUMENT, bounds: [0, 0], page: 0, start: 0, facts: undefined, opens: [], found: undefined,
})
/** The open page's facts, created by its first query word or first needle match. */
function openPage(scan: Scan): PageFacts {
  const document = scan.document
  return scan.facts ??= { id: document.id, page: scan.page + 1, text: document.text, length: scan.total - scan.start, counts: new Map(), matched: undefined, weighted: undefined, found: undefined,
    note: !!document.note, thinking: !!document.thinking, boost: document.boost ?? 1, graduated: document.graduated, outsideChain: !!document.outsideChain, echoes: scan.cursor.echoes }
}
/** Closes the open page: its length is final and a needle open on it is forgotten — no
 *  needle spans pages. Returns each needle's first match on the page. */
function closePage(scan: Scan): (Match | undefined)[] | undefined {
  const found = scan.found
  scan.opens.length = 0
  scan.found = undefined
  if (scan.facts) scan.facts.length = scan.total - scan.start
  if (found) openPage(scan).found = found
  return found
}
/** Whether an echo range lies within [index, end). Ranges end in order: the scan starts
 *  at `at`, the first range ending after the match's first word. */
function crosses(echoes: readonly (readonly [number, number])[], at: number, index: number, end: number): boolean {
  for (; at < echoes.length && echoes[at][0] < end; at++) if (echoes[at][1] > index) return true
  return false
}
/** A resolved word's needles: an open advances by its next term or completes, and any
 *  other word ends it; a needle's first word opens or completes it. A needle's words are
 *  consecutive, so its matches complete in start order and the first kept is the first
 *  opened. */
function matchWord(scan: Scan, word: Candidate, index: number, end: number, echo: number): void {
  const text = scan.cursor.text, echoes = scan.cursor.echoes, opens = scan.opens
  if (opens.length) {
    let kept = 0
    for (const open of opens) {
      if (open.needle.terms[open.at] !== word.text) continue
      if (open.at + 1 < open.needle.terms.length) { open.at++; opens[kept++] = open; continue }
      const { needle } = open
      if (!scan.found?.[needle.at] && normalized(text.slice(open.index, end)) === needle.text && !crosses(echoes, open.echo, open.index, end))
        (scan.found ??= new Array(scan.needles.length))[needle.at] = { index: open.index, end }
    }
    opens.length = kept
  }
  for (const needle of word.needles ?? NO_NEEDLES) {
    if (scan.found?.[needle.at]) continue
    if (needle.terms.length > 1) opens.push({ needle, index, echo, at: 1 })
    else if (normalized(text.slice(index, end)) === needle.text && !crosses(echoes, echo, index, end))
      (scan.found ??= new Array(scan.needles.length))[needle.at] = { index, end }
  }
}
/** Closes every page that ends at or before `index` — its length is final and no needle
 *  spans pages — and returns the bound of the page now open. */
function advance(scan: Scan, index: number): number {
  const bounds = scan.bounds
  let page = scan.page
  while (index >= bounds[page + 1]) { closePage(scan); page++; scan.start = scan.total; scan.facts = undefined }
  scan.page = page
  return bounds[page + 1]
}
/** A word the scan takes: it counts on its page, the needles it matches or opens are
 *  recorded, and a word carrying a term is kept with its count. */
function take(scan: Scan, word: Candidate | undefined, index: number, end: number): void {
  advance(scan, index)
  scan.total++
  // An unresolved word is no needle's next term, and a span holding one fails the literal check.
  if (!word) return
  matchWord(scan, word, index, end, scan.cursor.echo)
  if (word.role & 1) {
    const item = openPage(scan)
    if (!item.counts.size) scan.corpus.push(item)
    item.counts.set(word.text, (item.counts.get(word.text) ?? 0) + 1)
    const kept = { text: word.text, index, end }
    ;(item.matched ??= []).push(kept)
    if (scan.incidental.size && !scan.incidental.has(word.text)) (item.weighted ??= []).push(kept)
  }
}
/** Takes the words of the run [opened, end) of the window that lie in the scan's range and
 *  outside its echoes: an ASCII run folds in place against the lexicon, so a word nothing
 *  reads allocates nothing; any other is lexed into its words. */
function closeRun(scan: Scan, opened: number, end: number, ascii: boolean): void {
  const cursor = scan.cursor, base = cursor.base, index = opened + base
  if (ascii) {
    if (admits(cursor, index)) take(scan, folded(cursor.units, opened, end, scan.lexicon), index, end + base)
    return
  }
  const scratch = scan.scratch
  scratch.length = 0
  lexRun(cursor.text, index, end + base, scratch)
  for (const word of scratch) if (admits(cursor, word.index)) take(scan, scan.lexicon.byText.get(word.text), word.index, word.end)
}
/** Scans [from, to) of `document` from its `page`th page's opening (0 for a whole document):
 *  every word counts toward its page's length, a word carrying a term is kept, and each
 *  needle's first match is located as it completes, so a draft needs no second pass. A
 *  word outside [from, to) is not taken; one opening before `to` is read whole. Returns
 *  the last page's matches.
 *
 *  One pass reads the window's units by kind, and its loop proper sees separators and ASCII
 *  word characters alone: a unit of the kind before it steps on, a separator closes the run
 *  open at `start`, and an ASCII run that no query word opens with — by its first two
 *  characters — is counted where it closes. Everything else — such a run, any unit at or
 *  above 0x80, a run still open at `to` — is read to its end and taken by `closeRun`. The
 *  word count and the open page's bound stay in locals, written back around each call that
 *  reads them. */
/** The first index in [i, stop) whose unit's kind is not `prev`, else `stop`: the stepping on of
 *  `scanRange`, on its own because a loop with no call lets TurboFan check its two typed arrays
 *  once instead of per unit, which measured a third of the cost per unit. */
function nextShift(units: Uint16Array, i: number, stop: number, prev: number): number {
  while (i < stop && KIND[units[i]] === prev) i++
  return i
}
function scanRange(scan: Scan, document: SearchDocument, page: number, from: number, to: number): (Match | undefined)[] | undefined {
  const cursor = scan.cursor, text = document.text, lexicon = scan.lexicon, pair = lexicon.pair, bounds = pageBounds(text, RECALL_PAGE_CHARS)
  scan.document = document
  scan.bounds = bounds
  scan.pages += bounds.length - 1
  scan.page = page
  scan.start = scan.total
  scan.facts = undefined
  seek(cursor, text, from, to, document.echoes ?? NO_ECHOES)
  let units = cursor.units
  const base = cursor.base, limit = cursor.from - base, stop = Math.min(to, text.length) - base, plain = cursor.echoes.length === 0
  let i = cursor.at - base, prev = 0, start = 0, armed = false, total = scan.total, pageEnd = bounds[page + 1]
  while ((i = nextShift(units, i, stop, prev)) < stop) {
    const kind = KIND[units[i]]
    if (kind === 0) {
      if (armed) {
        scan.total = total
        closeRun(scan, start, i, true)
        total = scan.total; pageEnd = bounds[scan.page + 1]; armed = false
      } else if (start >= limit && (plain || admits(cursor, start + base))) {
        if (start + base >= pageEnd) { scan.total = total; pageEnd = advance(scan, start + base) }
        total++
      }
    } else if (kind === 1) { start = i; armed = pair[(fold(units[i]) << 7) | (fold(units[i + 1]) & 127)] !== 0 }
    else {
      // A unit at or above 0x80 ends the loop's own shapes. A run open at `start` runs on
      // from `i`; else the run opening at or after `i` is sought over the units that are no
      // word character, as `nextRun` seeks one.
      let end: number
      if (prev) end = runEnd(cursor, i)
      else {
        cursor.at = i + base
        if (!nextRun(cursor)) break
        start = cursor.index - base; end = cursor.end - base
      }
      units = cursor.units
      scan.total = total
      closeRun(scan, start, end, cursor.ascii)
      total = scan.total; pageEnd = bounds[scan.page + 1]
      i = end; prev = 0
      continue
    }
    prev = kind
    i++
  }
  // A run open at `to` is read whole.
  scan.total = total
  if (prev) closeRun(scan, start, runEnd(cursor, i), cursor.ascii)
  return closePage(scan)
}
/** Whether any word of `text` lies outside `echoes`: read to the first one, no further. */
function hasWords(text: string, echoes: readonly (readonly [number, number])[]): boolean {
  const cursor = cursorOver(text, 0, text.length, echoes), scratch: Word[] = []
  while (nextRun(cursor)) {
    if (cursor.ascii) { if (admits(cursor, cursor.index)) return true; continue }
    scratch.length = 0
    lexRun(text, cursor.index, cursor.end, scratch)
    for (const word of scratch) if (admits(cursor, word.index)) return true
  }
  return false
}

/** An excerpt of `text` around the match from `index` to `till`, cut on word boundaries;
 *  `match` is the match's span in it, not counting the lead ellipsis. */
function snippet(text: string, index: number, before = 160, span = 900, till = index): { readonly text: string; readonly match: readonly [number, number] } {
  let start = Math.max(0, index - before)
  if (splitsPair(text, start)) start--
  let end = Math.min(text.length, start + span)
  if (splitsPair(text, end)) end++
  // Cut on word boundaries: a snippet never opens or closes on a word fragment, and never
  // inside the match. A run without whitespace — a minified blob — is no word to keep
  // whole: it runs into the match, the excerpt opens at the match and closes at its end.
  // Whitespace is never half a surrogate pair, so these adjustments cannot split one.
  if (start > 0 && !/\s/u.test(text[start - 1]) && !/\s/u.test(text[start])) {
    const gap = text.slice(start, end).search(/\s/u)
    if (gap !== -1 && start + gap + 1 < end) start = Math.min(index, start + gap + 1)
  }
  if (end < text.length && !/\s/u.test(text[end]) && !/\s/u.test(text[end - 1])) {
    const gap = text.slice(start, end).search(/\s\S*$/u)
    if (gap > 0) end = start + gap >= till ? start + gap : till
    else if (end < till) end = till
  }
  const body = text.slice(start, end).replace(/\s+/gu, " ")
  // The span counts the characters the excerpt shows before it — collapsed and trimmed as
  // the excerpt is, so it addresses the excerpt whatever whitespace the page held.
  const offset = (at: number) => text.slice(start, Math.max(start, Math.min(at, end))).replace(/\s+/gu, " ").trimStart().length
  return { text: `${start ? "…" : ""}${body.trim()}${end < text.length ? "…" : ""}`, match: [offset(index), offset(till)] }
}

/** The hits a page held at full width: a result this small hid nothing and keeps whole excerpts. */
export const FULL_LINES = 4
/** What one hit line shows of its excerpt, by the hit's rank in the result. The first two
 *  lines keep the whole excerpt — five fetches in six come from there — the next four show
 *  a sentence around the match, the rest the match in its opening: depth where a page is
 *  read, location where it only helps choose. A shorter line is a window inside the stored
 *  excerpt, cut on word boundaries like it, that holds the whole match; the line's id still
 *  fetches the whole page. */
export function lineExcerpt(hit: SearchHit, rank: number): string {
  const [before, span] = rank <= 2 ? [0, 0] : rank <= 6 ? [100, 300] : [60, 200]
  if (!span) return hit.snippet
  // The stored excerpt's ellipses say what it cut; the window's own say what it cuts further.
  const stored = hit.snippet, lead = stored.startsWith("…") ? 1 : 0, tail = stored.endsWith("…") ? 1 : 0
  const text = stored.slice(lead, stored.length - tail), [index, close] = hit.match, till = Math.min(close, text.length)
  let start = Math.max(0, index - before), end = Math.max(till, Math.min(text.length, start + span))
  if (start > 0 && !/\s/u.test(text[start - 1]) && !/\s/u.test(text[start])) {
    const gap = text.slice(start, end).search(/\s/u)
    if (gap !== -1 && start + gap + 1 < end) start = Math.min(index, start + gap + 1)
  }
  // Past the match a window closes at a word end, never before the match: a run that
  // carries the match to the window's edge closes the window at the match's end.
  if (end > till && end < text.length && !/\s/u.test(text[end]) && !/\s/u.test(text[end - 1])) {
    const back = start + text.slice(start, end).search(/\s\S*$/u)
    end = back >= till ? back : till
  }
  return `${lead || start > 0 ? "…" : ""}${text.slice(start, end).trim()}${tail || end < text.length ? "…" : ""}`
}

/** The excerpt of the hit at `at` in a result's `hits` as its line shows it. A result that
 *  fits on a page of full lines keeps them: width follows rank only where full lines would
 *  hide hits. */
export function shownExcerpt(hits: readonly SearchHit[], at: number): string {
  return lineExcerpt(hits[at], hits.length <= FULL_LINES ? 1 : at + 1)
}

/** What one page bears of a query, built by search's scan alone: its word count, each
 *  term's count with the words carrying one, and each needle's first literal match. A page
 *  without a query word allocates nothing and never drafts; it still counts toward the
 *  number of pages and the average length, which the IDF and BM25 read. */
type PageFacts = {
  readonly id: string; readonly page: number; readonly text: string
  /** The page's words outside echoes, as the scan counted them. */
  length: number
  readonly counts: Map<string, number>
  matched: Word[] | undefined
  weighted: Word[] | undefined
  found: (Match | undefined)[] | undefined
  readonly note: boolean; readonly thinking: boolean; readonly boost: number
  readonly graduated: SearchDocument["graduated"]; readonly outsideChain: boolean
  readonly echoes: readonly (readonly [number, number])[]
}

/** What a search reads of a query: its terms; its needles — the identifiers and phrases it
 *  locates literally — at their indexes; and its incidental digits. */
type Query = {
  readonly terms: readonly string[]
  readonly needles: readonly Needle[]
  readonly identifiers: readonly Identifier[]
  readonly phrases: readonly Literal[]
  readonly incidental: ReadonlySet<string>
}
/** A query and what one scan over the documents read for it: the pages with a query word —
 *  each with its word count, its terms' counts and each needle's first match — and the pages
 *  and words read in all. Exported for the differential test against a plain reference scan;
 *  undefined for a query without a word or documents without a home at that layer. */
export type ScanFacts = Query & { readonly corpus: readonly PageFacts[]; readonly pages: number; readonly total: number }
/** Reads `query` and scans `documents` for it once. `layer` selects which homes a search
 *  covers; `full` (default) covers every home plus notes. */
export function scanFacts(query: string, documents: readonly SearchDocument[], layer: Layer = "full"): ScanFacts | undefined {
  const terms = [...new Set(words(query).map((word) => word.text))]
  const quoted = [...query.matchAll(/"([^"]+)"|“([^”]+)”/gu)].map((match) => match[1] ?? match[2])
  const phrases = (quoted.length ? quoted : [query]).map(literal).filter((needle) => needle.terms.length > 1)
  const identifiers = identifiersOf(query)
  // Digits from inside a longer identifier (the "7" of "gamma-7") weigh nothing unless the
  // page holds a query identifier whole: they are another identifier's digits, or a count.
  const incidental = incidentalOf(query)
  // Archive notes are the author's conclusions and thinking tails the model's settled
  // reasoning: both rank at every depth, labeled. A thinking-layer query ranks tails alone.
  const homes = documents.filter((document) => layer === "thinking" ? document.thinking === true
    : layer === "full" || document.note === true || document.thinking === true || document.layer === layer)
  if (!terms.length || !homes.length) return undefined
  const needles: Needle[] = [...identifiers, ...phrases].map((needle, at) => ({ text: needle.text, terms: needle.terms, at }))
  // One scan per document reads its text in place: every word counts toward its page's
  // length, a word carrying a term is kept, and each needle's first match is located as it
  // completes. A draft then needs no second pass over the page, and nothing stays allocated
  // per document once the scan returns: memory per query is query-sized.
  const scan = scanner(lexiconOf(terms, needles), needles, incidental)
  for (const document of homes) scanRange(scan, document, 0, 0, document.text.length)
  return { terms, needles, identifiers, phrases, incidental, corpus: scan.corpus, pages: scan.pages, total: scan.total }
}

/** Rank small passages, not whole histories. Prefer a cluster covering the query over its first word. */
export function search(query: string, documents: readonly SearchDocument[], limit = 10, layer: Layer = "full"): SearchHit[] {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Search limit must be a positive integer")
  const facts = scanFacts(query, documents, layer)
  if (!facts) return []
  const { terms, identifiers, phrases, incidental, corpus, pages, total } = facts
  const average = total / pages || 1
  // Pages without a query word are no corpus entry but still count: the IDF and an
  // identifier's rarity read every page, as the average does.
  const weights = new Map(terms.map((term) => {
    const count = corpus.filter((item) => item.counts.has(term)).length
    return [term, Math.log(1 + (pages - count + 0.5) / (count + 0.5))]
  }))
  const totalWeight = [...weights.values()].reduce((sum, value) => sum + value, 0)
  const idealSpan = terms.reduce((sum, term) => sum + term.length + 1, 0)
  const k = 1.2, b = 0.75
  type Draft = { hit: SearchHit; readonly core: string; readonly size: number; readonly body: string }
  // An identifier is counted on the pages bearing a term alone — the only ones that draft.
  // One the corpus lacks altogether (a date, a typo) lifts nothing.
  const bearing = identifiers.map(() => 0)
  for (const { found, counts } of corpus) if (found && counts.size) for (let at = 0; at < identifiers.length; at++) if (found[at]) bearing[at]++
  const live = bearing.map((count, at) => (count > 0 ? at : -1)).filter((at) => at >= 0)
  // An identifier is weighted by how rarely the corpus holds it: a page carrying the
  // rare one of two query identifiers ranks near a page carrying both, and is not held
  // back by a common one (a version string on hundreds of pages).
  const rarity = bearing.map((count) => Math.log(1 + (pages - count + 0.5) / (count + 0.5)))
  const rarityTotal = live.reduce((sum, at) => sum + rarity[at], 0)
  const identifierBoost = (held: readonly number[]): number => held.length ? 4 * (held.reduce((sum, at) => sum + rarity[at], 0) / rarityTotal) ** 2 : 0
  const drafts = corpus.flatMap((item): Draft[] => {
    const { id, page, text, counts, matched, weighted, note, thinking, boost, graduated, outsideChain, echoes, length } = item
    const found = item.found ?? NO_MATCHES
    // The query identifiers this page holds literally, as their indexes in query order.
    const held = live.filter((at) => found[at] !== undefined)
    const weighIncidental = incidental.size > 0 && !held.length
    const weighed = weighIncidental ? (term: string) => !incidental.has(term) : () => true
    let score = 0
    for (const term of terms) {
      const count = counts.get(term) ?? 0
      if (!count || !weighed(term)) continue
      const idf = weights.get(term)!
      score += idf * (count * (k + 1)) / (count + k * (1 - b + b * length / average))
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
    const phraseMatches = phrases.flatMap((_, at) => { const match = found[identifiers.length + at]; return match ? [match] : [] })
    // Keep lexical recall (no new hard filter), but repeated generic words must not
    // overwhelm complete, compact evidence or an exact path/symbol/error identifier.
    score *= 0.25 + 0.75 * (best / totalWeight) ** 2
    if (terms.length > 1) score *= 1 + 0.5 * Math.min(1, idealSpan / Math.max(idealSpan, end - index))
    score *= 1 + (phrases.length ? 2 * phraseMatches.length / phrases.length : 0)
    score *= 1 + identifierBoost(held)
    const preferred = phraseMatches[0] ?? (held.length ? found[held[0]] : undefined)
    if (preferred) { index = preferred.index; end = preferred.end }
    // The matched core is what identifies the evidence; its surroundings differ per transcript.
    const core = words(text.slice(index, end)).map((word) => word.text), excerpt = snippet(text, index, 160, 900, end)
    return [{ hit: { id, page, score: score * boost, snippet: excerpt.text, match: excerpt.match, ...(note ? { note: true } : {}), ...(thinking ? { thinking: true } : {}), ...(graduated ? { graduated } : {}), ...(outsideChain ? { outsideChain: true } : {}),
      ...(held.length ? { identifiers: held.map((at) => identifiers[at].raw) } : {}) },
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

/** First literal offset of `needle` on one page of a document: the page alone is scanned,
 *  echoes excluded, exactly as search sees the page. */
function onPage(document: SearchDocument, page: number, needle: Literal): number | undefined {
  const bounds = pageBounds(document.text, RECALL_PAGE_CHARS)
  if (page < 1 || page >= bounds.length) return undefined
  const needles: Needle[] = [{ text: needle.text, terms: needle.terms, at: 0 }]
  // From the page's opening: no word of an earlier page is taken, and none opens a next page.
  return scanRange(scanner(lexiconOf([], needles), needles, NO_INCIDENTAL), document, page - 1, bounds[page - 1], bounds[page])?.[0]?.index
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
  // Shown is literal in a rendered line, not merely on its page: a merged hit carries its
  // copies' identifiers in union and its line shows the kept page's excerpt alone — a window
  // of it at the lower ranks — so an identifier outside every window still gets its place.
  const shown = new Set(hits.slice(0, SEARCH_PAGE_HITS).flatMap((hit, at) => identifiers.filter((needle) => shownExcerpt(hits, at).includes(needle.raw)).map((needle) => needle.raw)))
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
      outsideChain: !!chosen.document.outsideChain, excerpt: snippet(chosen.document.text, chosen.at, 80, 320).text })
  }
  return { places, absent: located.filter((item) => !item.candidates.length).map((item) => item.needle.raw),
    rest: found.filter((item) => !covered.has(item.needle.raw)).map((item) => item.needle.raw) }
}

/** Episode lines a capped first page's map carries at most. */
export const EPISODE_LINES = 8
/** A query is echoed into the map's lead up to this many characters, on one line. */
const ECHO_CHARS = 200

/** The episode map of a capped unscoped first page: where the matches lie by episode, so the
 *  caller can scope the same query to one that comes back whole — the one narrowing a census
 *  found to work, and never suggested. `all` is the page's own unbounded ranking. A hit counts
 *  for every episode a page of it belongs to — its kept page and its copies — since a scoped
 *  search filters documents by `episodes` before ranking. Lines follow the ranking: an episode
 *  is listed at its first appearance, at most `EPISODE_LINES` of them, each saying whether a
 *  scoped run comes back whole (at most `MAX_SEARCH_HITS` hits) or caps again; `episodes`
 *  maps a label to the catalog's own line. The tail counts what the list leaves out. A hit
 *  whose pages all lie in documents without `episodes` — a graduated note, a kept tail's
 *  original, a reverted branch's — is outside every episode: no scope reaches it. */
export function episodeMap(all: readonly SearchHit[], documents: readonly SearchDocument[], episodes: ReadonlyMap<string, string>, query: string, layer: Layer): string {
  if (!all.length) return ""
  // A thinking page and a conversation page of one episode share its id: a page is its
  // layer and its id together.
  const pageKey = (id: string, thinking?: boolean) => `${thinking ? "t" : "c"}${id}`
  const byPage = new Map(documents.map((document) => [pageKey(document.id, document.thinking), document]))
  // Insertion order is the ranking's: an episode is listed where it first appears.
  const counts = new Map<string, number>()
  // Each hit's episodes, in the document's own order, after its kept page and then its copies.
  const homes: string[][] = []
  let outside = 0
  for (const hit of all) {
    const held = new Set<string>()
    for (const at of [hit, ...(hit.also ?? [])]) for (const episode of byPage.get(pageKey(at.id, hit.thinking))?.episodes ?? []) held.add(episode)
    if (!held.size) { outside++; continue }
    homes.push([...held])
    for (const episode of held) counts.set(episode, (counts.get(episode) ?? 0) + 1)
  }
  const total = all.length, hits = (count: number) => `${count} hit${count === 1 ? "" : "s"}`
  const outsidePart = outside ? `${hits(outside)} outside every episode (narrow the query to reach them)` : ""
  const listed = [...counts.keys()].slice(0, EPISODE_LINES)
  if (!listed.length) return outsidePart ? `- ${outsidePart}` : ""
  const shown = new Set(listed)
  let other = 0
  const others = new Set<string>()
  for (const held of homes) {
    if (held.some((episode) => shown.has(episode))) continue
    other++
    for (const episode of held) others.add(episode)
  }
  const lines = listed.map((episode) => `- ${episodes.get(episode) ?? episode} — ${hits(counts.get(episode)!)}, ${counts.get(episode)! <= MAX_SEARCH_HITS ? "comes back whole" : "still capped"}`)
  const otherPart = other ? `${hits(other)} in ${others.size} other episode${others.size === 1 ? "" : "s"}` : ""
  const tail = [otherPart, outsidePart].filter(Boolean).join("; ")
  if (tail) lines.push(`- and ${tail}`)
  // The lead's example names an episode that comes back whole, wherever it sits in the list.
  const whole = listed.find((episode) => counts.get(episode)! <= MAX_SEARCH_HITS)
  const echoed = query.length <= ECHO_CHARS && !/[\r\n]/.test(query) ? `"${query.replace(/"/g, '\\"')}"` : "<the same query>"
  const example = `recall episode=${whole ?? listed[0]} query=${echoed}${layer === "conversation" ? "" : ` layer=${layer}`}`
  const advice = whole ? `The same query inside one episode: ${example}` : `No listed episode comes back whole—narrow the query inside one: ${example}`
  const counted = listed.reduce((sum, episode) => sum + counts.get(episode)!, 0) + other + outside
  return `Matches by episode, ${total.toLocaleString("en-US")} in all (the ${MAX_SEARCH_HITS} shown included${counted > total ? "; a hit in several episodes counts in each" : ""}). ${advice}\n${lines.join("\n")}`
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
 *  returns. An episode without reasoning yields no document and joins no corpus. */
export function thinkingDocument(id: string, rendered: { readonly text: string; readonly echoes?: readonly (readonly [number, number])[] }, episodes: readonly string[] = [id]): SearchDocument | undefined {
  const document: SearchDocument = { id, text: rendered.text, echoes: rendered.echoes, thinking: true, boost: THINKING_BOOST, episodes }
  return hasWords(document.text, document.echoes ?? NO_ECHOES) ? document : undefined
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
  | { readonly kind: "catalog"; readonly entry?: string; readonly objective?: string; readonly all?: boolean; readonly page?: Pages }
  | { readonly kind: "episode"; readonly handle: string; readonly layer?: Layer; readonly page?: Pages }
  | { readonly kind: "opaque"; readonly handle: string; readonly page?: Pages }
  | { readonly kind: "error"; readonly message: string }

/** One page, or a run of pages: first and last, both inclusive. */
export type Pages = number | readonly [number, number]

/** The `page` value of an address: `N`, or the range `N-M` — any dash a model may type for it
 *  (the page map's en dash, an em dash, a minus sign) reads as the range's hyphen. */
const PAGE_WORDS = /^(\d+)(?:[-\u2010-\u2015\u2212](\d+))?$/

/** A page word as Pages, or the message refusing it; a range of one page is that page. */
function pagesOf(value: string): Pages | string {
  const [, first, last] = PAGE_WORDS.exec(value)!, from = Number(first), to = last === undefined ? from : Number(last)
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < 1) return "Page must be a positive safe integer."
  return to < from ? `Page range "${clip(value)}" is reversed: the first page comes first, as page <n>-<m>.` : from === to ? from : [from, to]
}

/** Parse a lean target address: a handle plus optional `layer <L>` and `page <n>` pairs,
    a page being one page (`page 3`) or a range (`page 3-7`).
    `catalog` instead takes one view: `all`, one exact entry label (E<n>), or the objective
    era holding an episode (`objective E<n>`).
    A copied `recall id=…` suggestion may carry its own field marker or command word;
    no real handle starts with either, so both are tolerated and stripped. */
export function parseTarget(input: string): ParsedTarget {
  const tokens = input.trim().replace(/^(recall\s+)?id=/, "").split(/\s+/).filter(Boolean)
  if (!tokens.length) return { kind: "error", message: "Provide a target: catalog, an episode (E57), a tool call, or an archived row." }
  const handle = tokens[0]
  if (handle === "catalog") {
    let entry: string | undefined, objective: string | undefined, all = false, page: Pages | undefined
    for (let i = 1; i < tokens.length; i++) {
      const key = tokens[i], value = tokens[i + 1]
      if (key === "page" && value !== undefined && PAGE_WORDS.test(value)) {
        const pages = pagesOf(value)
        if (typeof pages === "string") return { kind: "error", message: pages }
        page = pages
        i++
      }
      else if (key === "all") all = true
      else if (key === "objective" && value !== undefined && /^E\d+$/.test(value) && objective === undefined) { objective = value; i++ }
      else if (/^E\d+$/.test(key) && entry === undefined) entry = key
      else return { kind: "error", message: `Cannot parse catalog target near "${clip(key)}". Use: catalog [all | E<n> | objective E<n>] [page N | N-M].` }
    }
    if ([all, entry !== undefined, objective !== undefined].filter(Boolean).length > 1) return { kind: "error", message: "catalog takes one view: all, one entry label (E<n>), or one objective's episodes (objective E<n>)." }
    return { kind: "catalog", ...(all ? { all: true } : {}), ...(entry !== undefined ? { entry } : {}), ...(objective !== undefined ? { objective } : {}), ...(page !== undefined ? { page } : {}) }
  }
  let layer: Layer | undefined, page: Pages | undefined
  for (let i = 1; i < tokens.length; i++) {
    const key = tokens[i], value = tokens[i + 1]
    if (key === "layer" && value !== undefined && (LAYERS as readonly string[]).includes(value)) { layer = value as Layer; i++ }
    else if (key === "page" && value !== undefined && PAGE_WORDS.test(value)) {
      const pages = pagesOf(value)
      if (typeof pages === "string") return { kind: "error", message: pages }
      page = pages
      i++
    }
    else return { kind: "error", message: `Cannot parse target near "${clip(key)}". Use: <target> [layer conversation|tools|full] [page N | N-M].` }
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

/** Where a transcript's blocks open: every line begun by a marker the transcript writes — a row,
 *  a call, a thought, an attachment, a skill, a gap — the first line included when it is one.
 *  The transcript's head line (the episode's title) is not: the note above the map already
 *  names it. A marker quoted inside a tool's body counts too: the line still says what starts
 *  there. */
const BLOCK_OPENING = /(?:^|\n)(?=\[(?:Tool |Shell|User\]:|Assistant\]:|Thinking|Attached|Skill activated|Synthetic\]:|System\]:|Checkpoint\]:|Un(?:available|valid) archived row))/g

/** One line of a page map at most. */
const MAP_LINE_CHARS = 300

/** The page map of a long transcript, one line per page: the page, then the line that opens each
 *  block starting there, clipped, with its page range when it runs on — a lone opening that runs
 *  on is that range, its first page being the page. A page that only continues a block reads
 *  `  n … ` and the first line starting on it — or what it holds when none does: `(blank)`,
 *  `(no line starts here)` (a line's tail), `(one long line continues)` (inside one line). Pages
 *  continuing alike share one `  n–m … ` line. Over 40 lines every ⌈lines/40⌉-th stays, and the last. */
export function pageLeads(text: string, pageChars = RECALL_PAGE_CHARS): string[] {
  const bounds = pageBounds(text, pageChars), pages = bounds.length - 1
  const openings = [...text.matchAll(BLOCK_OPENING)].map((match) => (match.index ?? 0) + match[0].length)
  const line = (offset: number) => {
    const end = text.indexOf("\n", offset)
    return clip(text.slice(offset, end === -1 ? undefined : end).trim())
  }
  const lines: string[] = []
  let at = 0, run: { from: number; to: number; lead: string } | undefined
  const flush = () => {
    if (!run) return
    lines.push(`  ${run.from === run.to ? run.from : `${run.from}–${run.to}`} … ${run.lead}`)
    run = undefined
  }
  for (let page = 0; page < pages; page++) {
    const here: string[] = []
    let lone = false
    while (at < openings.length && openings[at]! < bounds[page + 1]!) {
      // A block runs to the page holding the character before the next opening, or the end.
      const end = openings[at + 1] ?? text.length
      let last = page
      while (last + 1 < pages && bounds[last + 1]! < end) last++
      const range = last > page ? `${page + 1}–${last + 1} ` : ""
      here.push(`${range}${line(openings[at]!)}`)
      lone = range !== ""
      at++
    }
    if (here.length) { flush(); lines.push(clip(here.length === 1 && lone ? here[0]! : `${page + 1} ${here.join(" | ")}`, MAP_LINE_CHARS)) }
    else {
      const body = text.slice(bounds[page], bounds[page + 1])
      // A page opening mid-line begins inside the previous page's line: that line did not start here.
      const starts = page === 0 || text[bounds[page]! - 1] === "\n" ? body.split("\n") : body.split("\n").slice(1)
      const first = starts.find((piece) => piece.trim())
      const lead = first !== undefined ? clip(first.trim()) : !body.trim() ? "(blank)" : starts.length ? "(no line starts here)" : "(one long line continues)"
      if (run && run.lead === lead) run.to = page + 1
      else { flush(); run = { from: page + 1, to: page + 1, lead } }
    }
  }
  flush()
  const every = Math.ceil(lines.length / 40)
  return lines.length > 40 ? lines.filter((_, index) => index % every === 0 || index === lines.length - 1) : lines
}

/** A page word as an address prints it: one page alone, a range first-last. */
const pageWord = (first: number, last: number) => first === last ? `${first}` : `${first}-${last}`

/** An episode too long for one call, asked for whole: its archive note — the catalog entry, cut
 *  at its first page — then the page map and how to go on. The transcript's head is not
 *  returned: a reader picks a page or a query from the map before spending calls on raw pages. */
function overview(base: string, text: string, oversized: { readonly id: string; readonly entry: string }): string {
  const pages = pageBounds(text, RECALL_PAGE_CHARS).length - 1, most = RECALL_ALL_CHARS / RECALL_PAGE_CHARS
  const note = paginate(oversized.entry)
  const space = base.indexOf(" ")
  const narrow = space === -1 ? `id=${base}` : `episode=${base.slice(0, space)} ${base.slice(space + 1)}`
  return [
    `recall id=${base} (whole output too large: ${text.length} characters in ${pages} pages; overview: the archive note, then a page map)`,
    `Archive note for ${oversized.id} — the catalog entry, an archive note, not original evidence${note.pages > 1 ? `; the rest: recall id=catalog ${oversized.id} page ${pageWord(2, note.pages)}` : ""}:`,
    note.content,
    "Pages (one line per page: a block's opening line, clipped, with its page range when it runs on; `  n …` a page inside a longer block — then the first line starting on it, or `(blank)`, `(no line starts here)` or `(one long line continues)`):",
    ...pageLeads(text),
    `Fetch pages: recall id=${base} page <n> (${pages} is the last), or page <n>-<m> for up to ${most} pages in one call; or narrow: recall ${narrow} query="<keywords or an exact identifier>".`,
  ].join("\n")
}

/** Return attachments only on the pages where their label starts, never as base64 text.
    Without page, return the whole original up to RECALL_ALL_CHARS in one call; an explicit
    page steps through larger originals in RECALL_PAGE_CHARS pages, and a range returns its
    pages in one call — cut at the cap of an unpaged read and at the last page, never refused.
    A range starting beyond the last page is reported as content naming the last page — a
    range hint, not a failure. `base` is the lean target (handle plus any layer), without
    the page. `oversized` — an episode's label and catalog entry — turns an unpaged read
    too large for one call into an overview. */
export function recallPage(base: string, text: string, page?: Pages, files: readonly RecallFile[] = [], oversized?: { readonly id: string; readonly entry: string }): RecallContent {
  const bounds = pageBounds(text, RECALL_PAGE_CHARS)
  const pages = bounds.length - 1
  const attach = (from: number, to: number) => files.filter(({ offset }) => offset >= from && offset < to).map(({ file }) => file)
  if (page === undefined) {
    const shown = Math.min(pages, RECALL_ALL_CHARS / RECALL_PAGE_CHARS)
    if (shown < pages && oversized) return overview(base, text, oversized)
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
  const first = typeof page === "number" ? page : page[0], last = typeof page === "number" ? page : page[1]
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first) throw new RangeError("Invalid page")
  if (first > pages) return `recall id=${base} page ${pageWord(first, last)} is out of range: this original has ${pages} page${pages === 1 ? "" : "s"}; the last page is ${pages}.`
  // The pages returned: cut where an unpaged read ends, and at the last page. The label
  // names what was returned — it is the address that fetches it again — and the cap when
  // the cap, not the last page, ended it; the last page needs no note beside `of <pages>`.
  const to = Math.min(last, first + RECALL_ALL_CHARS / RECALL_PAGE_CHARS - 1, pages)
  const attached = attach(bounds[first - 1], bounds[to])
  // The cap note when the cap, and not the last page, ended the range: a range that ends
  // at the last page says so by `of <pages>` alone.
  const parenthetical = `${to === first ? `page ${first} of ${pages}` : `pages ${pageWord(first, to)} of ${pages}`}${last > to && to === first + RECALL_ALL_CHARS / RECALL_PAGE_CHARS - 1 && to < pages ? `; a fetch returns ${RECALL_ALL_CHARS / RECALL_PAGE_CHARS} pages at most` : ""}${to < pages ? `; next page: ${to + 1}` : ""}`
  const content = `recall id=${base} page ${pageWord(first, to)} (${parenthetical})\n${text.slice(bounds[first - 1], bounds[to])}`
  return attached.length ? [{ type: "text", text: content }, ...attached] : content
}
