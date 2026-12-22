// What `ocq census` reports of the plugin's two tools — `checkpoint_now` and `recall` — day by
// day, over rows the sweep has already read: how many calls were made each day, how each ended,
// how long recall's searches took, and what the calls blamed. A leaf like `health`: nothing here
// reads the host or the database — the caller hands over every call and every compaction row.

import { classOf, endings, fold, type Call, type Cut, type Place } from "./health.ts"
import { CLASSES, head, reasons, type Class } from "./outcome.ts"

/** What one recall result is: `fetch` and `search` are what fit, `overview` an episode too
 *  long for one call answered by its archive note and a page map, `trunc` a read or a search
 *  cut for size, `miss` an answer that nothing matched, `refused` an answer about the input,
 *  `error` a call that failed. They partition the recall calls of a day. */
export type RecallClass = "fetch" | "search" | "overview" | "trunc" | "miss" | "refused" | "error"
export const RECALL_CLASSES: readonly RecallClass[] = ["fetch", "search", "overview", "trunc", "miss", "refused", "error"]

/** What one stored recall result says. */
export type RecallReading = {
  class: RecallClass
  /** Its text parts joined, in characters: an answer's size, whatever its class. */
  out: number
  /** True of a search — a cut one too: its time counts with the searches'. */
  search: boolean
  /** Why a refusal or a failure answered as it did, the head of its text; no other class reports one. */
  why: string[]
}

/** One recall call as the sweep read it: what its result said, and where and when it was made. */
export type RecallCall = Place & {
  seq: number; ordinal: number; created: number; id: string | null
  /** The tool's own time, from the record the host keeps beside the call: null where there is none. */
  exec: number | null
  reading: RecallReading
}

/** The checkpoint calls and the compactions of one day. */
export type CheckpointDay = {
  calls: number
  /** The root sessions that made one: a fork's calls are its root's. */
  sessions: number
  /** A staged call by how it ended, one that staged nothing by its class. */
  classes: Record<Class, number>
  /** The completed compactions by author — legacy and one this ocq cannot attribute as other —
   *  and those no later row read. */
  cuts: { total: number; main: number; compactor: number; native: number; other: number; unread: number }
}

/** The recall calls of one day. */
export type RecallDay = {
  calls: number
  classes: Record<RecallClass, number>
  /** The tool's time over the day's searches, a cut one too, at the half and the ninth decile:
   *  null where none of them is timed. */
  p50: number | null; p90: number | null
  /** The characters the day's results hold. */
  out: number
}

export type Day = { day: string; checkpoint: CheckpointDay; recall: RecallDay }
/** A reason a call named — a checkpoint call's as `health` reads them, a recall call's refusal
 *  or failure — and how many calls in the window named it. */
export type Reason = { tool: "checkpoint_now" | "recall"; why: string; calls: number }
export type Census = {
  /** The days shown: the `--limit` ending today, or from the first with a call to today. */
  window: { from: string; to: string; days: number }
  /** Over the window: what stands — a fork's repeats folded away — and the raw rows beside it. */
  totals: {
    checkpoint_now: { rows: number; folded: number } & CheckpointDay
    recall: { rows: number; folded: number } & RecallDay
  }
  /** Oldest first, a silent day with its zero counts. */
  days: readonly Day[]
  /** By calls, the greatest first — checkpoint_now before recall where they tie. */
  why: readonly Reason[]
}

const DAY = 86_400_000

/** A result's label: its first line, where the tool says what it answers. A marker quoted in the
 *  evidence below it — an archived page quoting an earlier result — says nothing. */
const label = (text: string) => {
  const end = text.indexOf("\n")
  return end === -1 ? text : text.slice(0, end)
}

/** What a recall result is, decided in this order from the call's status and the joined text
 *  parts of its result. A failure is named as `health` names one: its type, then the head of
 *  its message or of its answer. */
export function classify(status: unknown, text: string, errorType: unknown = null, errorMessage: unknown = null): RecallReading {
  const out = text.length
  const state = typeof status === "string" ? status : ""
  if (state !== "completed" || !text || text.startsWith("Recall unavailable")) {
    const said = [typeof errorType === "string" ? errorType : "", head((typeof errorMessage === "string" && errorMessage) || text)].filter(Boolean).join(": ")
    return { class: "error", out, search: false, why: [`error: ${said || (state === "completed" ? "completed with no text" : state || "no status")}`] }
  }
  const first = label(text)
  if (text.startsWith("recall ") || text.startsWith("Archive catalog")) {
    // A page past the last opens like a read but reads nothing: it counts with the answers about the input.
    if (first.includes("is out of range")) return { class: "refused", out, search: false, why: [`refused: ${head(text)}`] }
    return { class: first.includes("whole output too large: first") ? "trunc" : first.includes("whole output too large") ? "overview" : "fetch", out, search: false, why: [] }
  }
  if (text.startsWith("Historical evidence")) {
    return { class: first.includes("matches only") ? "trunc" : "search", out, search: true, why: [] }
  }
  if (text.startsWith("No ") || text.startsWith("Nothing is archived") || text.endsWith("recall gap.")) return { class: "miss", out, search: false, why: [] }
  return { class: "refused", out, search: false, why: [`refused: ${head(text) || "no reason given"}`] }
}

/** The local day a moment falls in — the process's zone, `TZ=UTC` giving UTC — as YYYY-MM-DD. */
export function dayOf(time: number): string {
  const date = new Date(time)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}

/** The local midnight of the day a moment falls in, `back` days earlier by the calendar's own
 *  count: a month's end and a year's are crossed right, and no day of 23 or 25 hours adds up. */
const midnight = (time: number, back = 0) => {
  const date = new Date(time)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - back).getTime()
}

/** The value at a share's rank among values — the nearest one observed, never one interpolated;
 *  null for none. */
export function percentile(values: readonly number[], share: number): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((one, other) => one - other)
  return Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * share) - 1)]!)
}

const zeros = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>
const noCuts = () => ({ total: 0, main: 0, compactor: 0, native: 0, other: 0, unread: 0 })
/** Counts summed key by key. */
const added = <T extends Record<string, number>>(rows: readonly T[]): T =>
  rows.reduce((sum, row) => Object.fromEntries(Object.keys(row).map((key) => [key, (sum[key] ?? 0) + row[key]!])) as T, {} as T)

export function census(calls: readonly Call[], cuts: readonly Cut[], recalls: readonly RecallCall[], today: number, limit: number | undefined): Census {
  const { kept: keptCalls, ended } = endings(calls, cuts)
  const { kept: counted } = fold(cuts, (cut) => `${cut.root}:${cut.seq}:${cut.created}`)
  const { kept: keptRecalls } = fold(recalls, (call) => call.id)
  // The window: the last `limit` days, or from the first day a call was made — one day at least,
  // so a store without any shows today as a zero row.
  const to = midnight(today)
  const first = [...keptCalls, ...keptRecalls].reduce((earliest, call) => Math.min(earliest, call.created), Infinity)
  const length = limit ?? (Number.isFinite(first) ? Math.max(1, Math.round((to - midnight(first)) / DAY) + 1) : 1)
  const days = Array.from({ length }, (_, at) => dayOf(midnight(today, length - 1 - at)))

  type CheckpointTally = { calls: number; roots: Set<string>; classes: Record<Class, number>; cuts: CheckpointDay["cuts"] }
  type RecallTally = { calls: number; classes: Record<RecallClass, number>; exec: number[]; out: number }
  const tallies = new Map<string, { checkpoint: CheckpointTally; recall: RecallTally }>(days.map((day) => [day, {
    checkpoint: { calls: 0, roots: new Set(), classes: zeros(CLASSES), cuts: noCuts() },
    recall: { calls: 0, classes: zeros(RECALL_CLASSES), exec: [], out: 0 },
  }]))
  // A row before the window, after it or still to come has none of these days.
  let rawCalls = 0, rawRecalls = 0
  for (const call of calls) if (tallies.has(dayOf(call.created))) rawCalls++
  for (const call of recalls) if (tallies.has(dayOf(call.created))) rawRecalls++
  for (const call of keptCalls) {
    const day = tallies.get(dayOf(call.created))?.checkpoint
    if (!day) continue
    day.calls++
    day.roots.add(call.root)
    day.classes[classOf(call, ended)]++
  }
  for (const cut of counted) {
    const day = tallies.get(dayOf(cut.created))?.checkpoint
    if (!day) continue
    day.cuts.total++
    day.cuts[cut.author === "main" || cut.author === "compactor" || cut.author === "native" ? cut.author : "other"]++
    if (cut.unread) day.cuts.unread++
  }
  for (const call of keptRecalls) {
    const day = tallies.get(dayOf(call.created))?.recall
    if (!day) continue
    day.calls++
    day.classes[call.reading.class]++
    day.out += call.reading.out
    if (call.reading.search && call.exec !== null) day.exec.push(call.exec)
  }

  const report: Day[] = days.map((day) => {
    const { checkpoint, recall } = tallies.get(day)!
    const { roots, ...counts } = checkpoint, { exec, ...searched } = recall
    return {
      day,
      checkpoint: { ...counts, sessions: roots.size },
      recall: { ...searched, p50: percentile(exec, 0.5), p90: percentile(exec, 0.9) },
    }
  })
  const checkpoints = report.map((day) => day.checkpoint), searches = report.map((day) => day.recall)
  const times = [...tallies.values()].flatMap((row) => row.recall.exec)
  const count = (rows: readonly { calls: number }[]) => rows.reduce((total, row) => total + row.calls, 0)
  const totals: Census["totals"] = {
    checkpoint_now: {
      rows: rawCalls, folded: rawCalls - count(checkpoints), calls: count(checkpoints),
      sessions: new Set([...tallies.values()].flatMap((row) => [...row.checkpoint.roots])).size,
      classes: added(checkpoints.map((day) => day.classes)), cuts: added(checkpoints.map((day) => day.cuts)),
    },
    recall: {
      rows: rawRecalls, folded: rawRecalls - count(searches), calls: count(searches),
      classes: added(searches.map((day) => day.classes)), p50: percentile(times, 0.5), p90: percentile(times, 0.9),
      out: searches.reduce((total, day) => total + day.out, 0),
    },
  }

  const blamed = new Map<string, Reason>()
  const named = (tool: Reason["tool"], why: string) => {
    const key = `${tool}\u0000${why}`
    const reason = blamed.get(key) ?? { tool, why, calls: 0 }
    reason.calls++
    blamed.set(key, reason)
  }
  // Only the days shown are asked what the calls blamed.
  for (const call of keptCalls) {
    if (!tallies.has(dayOf(call.created))) continue
    for (const why of reasons(call.reading)) named("checkpoint_now", why)
  }
  for (const call of keptRecalls) {
    if (!tallies.has(dayOf(call.created))) continue
    for (const why of call.reading.why) named("recall", why)
  }
  const order = (one: Reason, other: Reason) =>
    one.tool === other.tool ? other.calls - one.calls || (one.why < other.why ? -1 : 1) : one.tool === "checkpoint_now" ? -1 : 1
  return {
    window: { from: days[0]!, to: days[days.length - 1]!, days: days.length },
    totals,
    days: report,
    why: [...blamed.values()].sort(order),
  }
}
