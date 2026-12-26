// spill.ts — state items too heavy for the ceiling, moved verbatim into the session's spill
// file. The plan is pure: it takes the fewest of the merged state's longest items whose removal
// lands the author's rendered state, pointer included, under the ceiling — the kept rules apart,
// riding whole: they are not an author's to cut. The write happens for an edit that stages, and
// for none refused.

import { access, appendFile, mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { dataHome } from "./host.ts"
import { tokens } from "./tokens.ts"
import { measureWorking, SPILL_KEPT, type Handoff, type Section, type SpillBatch, type WorkingMemory } from "./working.ts"

/** A landed spill: the handoff as it stands after it and its measure, the items that moved and
 *  the batch naming them — and the state as it stood before, for the refusal when the write fails.
 *  The archive note is the same before and after: a spill moves state items alone. */
export type Spill = {
  readonly file: string
  readonly handoff: Handoff
  readonly size: number
  readonly rules: number
  readonly note: number
  readonly sections: readonly Section[]
  /** The items moved, in the batch's order: longest first. */
  readonly moved: readonly string[]
  readonly batch: SpillBatch
  readonly before: { readonly size: number; readonly rules: number; readonly note: number; readonly sections: readonly Section[] }
}
/** Room under the ceiling the plan insists on: the estimate is not exact, and the cut
 *  re-judges the same state under its own headings. */
const MARGIN = 100
/** What the State block left behind must still weigh: below it the spill has emptied the state
 *  to save an edit whose weight sits elsewhere. */
const FLOOR = 150

/** A path as a state item names it: absolute, or a file:line. */
const PATHRE = /(?:\/[\w.\-]+)+|\b[\w\-]+\.(?:ts|js|mjs|md|json|py|sh|go|rs|txt):\d+/
const words = (text: string, count: number): string => text.split(/\s+/).filter(Boolean).slice(0, count).join(" ")
/** What names an item in a few tokens: its lead to the first `;` or `:`, ten words at most;
 *  UNVERIFIED prefixed when the item carries it beyond that lead; its first path in brackets
 *  when the lead does not already hold it, a long one cut to its last characters. Enough to
 *  know whether the file is worth reading for it — never the item itself. */
export function gist(item: string): string {
  const lead = words((/^([^;:]+)/.exec(item)?.[1] ?? item).trim(), 10) || words(item, 10)
  const named = /UNVERIFIED/.test(item) && !lead.startsWith("UNVERIFIED") ? `UNVERIFIED ${lead}` : lead
  const path = (PATHRE.exec(item) ?? [])[0]
  return !path || named.includes(path) ? named : `${named} (${path.length > 48 ? `…${path.slice(-45)}` : path})`
}

/** The minute of a write, UTC: a batch's name, and the heading the file holds it under. */
export const minute = (now: Date): string => `${now.toISOString().slice(0, 16)}Z`

/** The plan, or undefined when no spill lands: the merged state's items longest first, the first
 *  count whose removal leaves the rendered state under the ceiling with a State block still worth
 *  carrying — the author's state, kept rules apart. One item alone cannot spill — the pointer would outlive the state pointing at it —
 *  and the pointer's own weight is counted, so a state of many small items plans against it too. */
export function planSpill(handoff: Handoff, budget: number, through: string, gap: boolean, conclusions: string | undefined, file: string, at: string): Spill | undefined {
  const { working } = handoff
  const before = measureWorking(working, through, gap, conclusions)
  const order = working.state.map((item, index) => ({ item, index })).sort((one, other) => tokens(other.item) - tokens(one.item) || one.index - other.index)
  for (let count = 1; count < order.length; count++) {
    const moved = order.slice(0, count), gone = new Set(moved.map(({ index }) => index))
    const batch: SpillBatch = { at, gists: moved.map(({ item }) => gist(item)) }
    const trial: WorkingMemory = { ...working, state: working.state.filter((_, index) => !gone.has(index)),
      spilled: { file, batches: [...(working.spilled?.file === file ? working.spilled.batches : []), batch].slice(-SPILL_KEPT) } }
    const { size, sections, rules } = measureWorking(trial, through, gap, conclusions)
    if (size <= budget - MARGIN && (sections.find((section) => section.name === "state")?.size ?? 0) >= FLOOR)
      return { file, handoff: { ...handoff, working: trial }, size, rules, note: before.note, sections, moved: moved.map(({ item }) => item), batch, before: { size: before.size, rules: before.rules, note: before.note, sections: before.sections } }
  }
  return undefined
}

/** Where the spill files live: one per session, under the plugin's own data directory. */
export function spillDir(): string { return join(dataHome(), "opencode", "nextdcp", "spill") }
/** The session's spill file, named for the session. An id that is no file name — one that
 *  would leave the directory — is refused, and the edit above the ceiling with it. */
export function spillFile(sessionID: string): string {
  if (!/^[\w.-]+$/.test(sessionID)) throw new Error("spill: the session id is not a file name")
  return join(spillDir(), `${sessionID}.md`)
}
/** The file's opening, written once: what it is and how a working state points at it. */
const opening = (sessionID: string): string =>
  `# nextdcp spilled state — session ${sessionID}\nState items a working state could not hold under its token ceiling, moved here verbatim by nextdcp; the working state names each batch by the minute of its heading.\n`
/** One batch as the file holds it: its minute — the heading the state's pointer names — its
 *  gists in the items' order, then the items themselves, numbered and verbatim. */
export function batchText(batch: SpillBatch, items: readonly string[]): string {
  return `\n## ${batch.at} — ${items.length} item${items.length === 1 ? "" : "s"}\nGists: ${batch.gists.join("; ")}\n${items.map((item, index) => `${index + 1}. ${item}`).join("\n")}\n`
}
/** Append a batch to the session's file, opened with its heading when new. The directory is
 *  0700 and the file 0600: a state holds the user's words and their paths. Never deleted. */
export async function writeSpill(file: string, sessionID: string, batch: SpillBatch, items: readonly string[]): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const fresh = await access(file).then(() => false, () => true)
  await appendFile(file, (fresh ? opening(sessionID) : "") + batchText(batch, items), { mode: 0o600 })
}
