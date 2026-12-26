// The words that carry meaning, as every loose comparison reads them: a rule
// re-sent, a lane named again, an objective reworded, a quote located in the
// user's words. A leaf: nothing here knows a handoff or a source.

/** The words that carry a rule's meaning. A negation is one word, "not"; the
 *  words left are stemmed, so that "searching" and "search" are one. Digits are
 *  never stemmed: a number is a fact of its own, and a dot between two digits is
 *  part of it — `0.34.4` is one word, as it is to recall's identifier search. */
const SPLIT = /[^\p{L}\p{N}.]+|\.(?!\p{N})|(?<!\p{N})\./u
export const token = (text: string): string[] => text.normalize("NFKC").replace(/\u2019/g, "'").toLowerCase()
  .replace(/\bwon't\b/g, "will not").replace(/\bcan't\b/g, "can not").replace(/n't\b/g, " not").split(SPLIT).filter(Boolean)
export const NEG = new Set(["not", "no", "never", "none", "nothing", "neither", "nor", "without", "unless", "cannot"])
/** Pure function words. NOT here: modality (must, should, can, may, always, only),
 *  time and condition (if, when, until, before, after, instead) — "ask before
 *  publishing" and "ask after publishing" are two rules. */
const STOP = new Set(("a an the i me my mine myself we us our ours ourselves you your yours yourself he him his himself she her hers herself it its itself they them their theirs themselves " +
  "this that these those who whom whose which what there each every all any some more most many much few several other another " +
  "and or but so such also both either am is are was were be been being do does did done have has had having will would shall " +
  "in on at by for with about against between into through during above below to from up down out off over under of as than onto upon per via among across along around beyond within " +
  "s t re ve ll d m").split(" "))
export const stem = (word: string): string => {
  if (!/^\p{L}+$/u.test(word) || word.length < 4) return word
  let kept = word
  if (kept.endsWith("sses")) kept = kept.slice(0, -2)
  else if (kept.endsWith("ies")) kept = `${kept.slice(0, -3)}i`
  else if (!/ss|us|is$/u.test(kept) && kept.endsWith("s")) kept = kept.slice(0, -1)
  if (kept.length >= 6 && kept.endsWith("ing")) kept = kept.slice(0, -3)
  else if (kept.length >= 5 && kept.endsWith("ed")) kept = kept.slice(0, -2)
  if (kept.length >= 5 && kept.endsWith("e")) kept = kept.slice(0, -1)
  if (kept.length > 3 && /(.)\1$/u.test(kept) && !/[aeiou]|ss|ll|ff|zz$/u.test(kept)) kept = kept.slice(0, -1)
  return kept
}
/** One word of running text: what `token` would read whole — a number with its dots, an
 *  identifier with its underscores, a contraction with its apostrophe. */
const WORDING = /[\p{L}\p{N}][\p{L}\p{N}\p{M}.'’_]*/gu
export type Stem = { readonly stem: string; readonly start: number; readonly end: number }
/** The significant words of a text as it lies in it: each negation as "not", the rest
 *  stemmed, with the [start, end) span of the word it came from. A word yields its
 *  stems in order — `0.34.4` is one, `don't` is "not" alone — so the stems of a
 *  text are the same, in the same order, wherever its word boundaries fall. */
export const stemsOf = (text: string): Stem[] => [...text.matchAll(WORDING)].flatMap((match) => {
  const start = match.index ?? 0, end = start + match[0].length
  return token(match[0]).map((word) => NEG.has(word) ? "not" : STOP.has(word) ? "" : stem(word)).filter(Boolean)
    .map((stem) => ({ stem, start, end }))
})
/** The significant words of a text, stemmed, each negation as "not". */
export const sig = (text: string): string[] => stemsOf(text).map((one) => one.stem)
/** `one` minus `other`, as multisets: what `one` holds that `other` does not. */
export const minus = (one: readonly string[], other: readonly string[]): string[] => {
  const left = new Map<string, number>()
  for (const word of other) left.set(word, (left.get(word) ?? 0) + 1)
  return one.filter((word) => { const times = left.get(word) ?? 0; if (times > 0) left.set(word, times - 1); return times === 0 })
}
export const digit = (word: string) => /\p{N}/u.test(word)
/** One run in which two lists differ: the [from, to) items each holds — either empty, never both. */
export type Run = { readonly lost: readonly [number, number]; readonly gained: readonly [number, number] }
const alike = (one: unknown, other: unknown) => one === other
/** Where two lists differ, left to right, over their longest common subsequence: items replaced
 *  are one run that lost and gained; items only removed or only added are a run of their own.
 *  Equal lists give none. */
export function runsOf<T>(one: readonly T[], other: readonly T[], equal: (x: T, y: T) => boolean = alike): Run[] {
  const n = one.length, m = other.length
  // shared[i][j]: what one[i..] and other[j..] hold in common, longest.
  const shared = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    shared[i][j] = equal(one[i], other[j]) ? shared[i + 1][j + 1] + 1 : Math.max(shared[i + 1][j], shared[i][j + 1])
  const runs: Run[] = []
  let lostAt = -1, gainedAt = -1, i = 0, j = 0
  const close = () => {
    if (lostAt >= 0 || gainedAt >= 0) runs.push({ lost: [lostAt < 0 ? i : lostAt, i], gained: [gainedAt < 0 ? j : gainedAt, j] })
    lostAt = gainedAt = -1
  }
  while (i < n && j < m) {
    if (equal(one[i], other[j])) { close(); i++; j++ }
    else if (shared[i + 1][j] >= shared[i][j + 1]) { if (lostAt < 0) lostAt = i; i++ }
    else { if (gainedAt < 0) gainedAt = j; j++ }
  }
  if (i < n) { if (lostAt < 0) lostAt = i; i = n }
  if (j < m) { if (gainedAt < 0) gainedAt = j; j = m }
  close()
  return runs
}
/** Multiset Dice of two bags of words: twice what they share over their total. */
export const dice = (one: readonly string[], other: readonly string[]): number => one.length + other.length ? (2 * (one.length - minus(one, other).length)) / (one.length + other.length) : 0
