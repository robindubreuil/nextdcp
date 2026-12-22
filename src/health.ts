// What `ocq health` reports of the plugin's checkpoint calls, over rows the sweep has already
// read: which build made each call, how each staged call ended, under what class a call
// refused, failed or staged no edit, what the calls that staged nothing blamed, and who wrote
// the cuts. A leaf: nothing here reads the host, and no row is read from the database — the
// caller hands over every call and every compaction row. The rule that lays a call to a build
// is `ocq calls --build`'s too.

import { CLASSES, reasons, refusal, REFUSALS, type Class, type Reading } from "./outcome.ts"

/** Where a row was written: its session, and the session it was first written in — the same,
 *  unless the session was forked from another, whose rows it repeats up to the fork. */
export type Place = { session: string; root: string }

/** One checkpoint call as the sweep read it: what its result said, and where it was made. */
export type Call = Place & { seq: number; ordinal: number; created: number; id: string | null; reading: Reading }

/** One compaction row: its author as `ocq cuts` names it, the build that wrote it — null
 *  before 0.35.0 and for a native cut — and the flags `ocq cuts` shows. */
export type Cut = Place & {
  seq: number; created: number; author: string; build: string | null; sub: boolean; unread: boolean
}

/** How a staged call ended: the class it falls into, and the build that wrote the compaction
 *  answering it — null when none did, or the host's own did. */
export type End = { class: Class; build: string | null }

/** One build shown: its calls by class, and when it last made one. */
export type Build = { build: string; calls: number; classes: Record<Class, number>; latest: number | null }
/** The stretch between two neighbouring builds: from the last cut of the older one to the first
 *  cut of the newer, and the checkpoint calls made in it that the rule lays to the older one —
 *  though the newer may have made them, the upgrade having fallen somewhere in the stretch. A
 *  staged call answered by the newer build's cut is not among them: that cut tells its build. */
export type Window = { from: string; to: string; lastCut: number; firstCut: number; calls: number }
/** One reason, and how many calls of each build in the order named it. */
export type Reason = { why: string; total: number; byBuild: number[] }
/** One class of refusal, and how many calls of each build in the order named it. */
export type Refusal = { class: string; total: number; byBuild: number[] }
export type Author = { author: string; cuts: number; sub: number; unread: number }

export type Health = {
  calls: { rows: number; folded: number; sessions: number; first: number | null; latest: number | null }
  cuts: { rows: number; folded: number }
  /** The builds shown, newest first, then `older` when builds were folded into it, then `none`. */
  builds: readonly Build[]
  /** Oldest first: one for each pair of neighbouring builds among the cuts. */
  windows: readonly Window[]
  /** The classes a call refused, failed or staged no edit under: each class once, a call once,
   *  the classes in the order they are read, then what no class names by total. */
  refusals: readonly Refusal[]
  /** By total, the greatest first. */
  reasons: readonly Reason[]
  /** By cuts, the greatest first. */
  authors: readonly Author[]
}

/** Cuts written before the first build to record its version. */
export const PRE = "pre-0.35"
const OLDER = "older", NONE = "none", WINDOW = 6

/** A build label's place among the others: pre-0.35 lowest, then the numbers of its version. */
function newer(one: string, other: string): number {
  const numbers = (build: string) => (build === PRE ? [-1] : build.split(".").map(Number))
  const a = numbers(one), b = numbers(other)
  for (let at = 0; at < Math.max(a.length, b.length); at++) {
    const difference = (b[at] ?? 0) - (a[at] ?? 0)
    if (difference) return difference
  }
  return one === other ? 0 : one < other ? -1 : 1
}

function groupBy<K, V>(rows: Iterable<V>, key: (row: V) => K): Map<K, V[]> {
  const groups = new Map<K, V[]>()
  for (const row of rows) {
    const group = groups.get(key(row))
    if (group) group.push(row)
    else groups.set(key(row), [row])
  }
  return groups
}

/** The copy of each row that stands, and how many repeats were folded away. A session forked
 *  from another repeats that session's rows up to the fork; the row in the session that was
 *  not forked stands and, among copies of one, the one in the lowest session id — so a read
 *  is the same whatever order the rows came in. A row without a key is never folded. `census`
 *  folds by it too. */
export function fold<T extends Place>(rows: readonly T[], key: (row: T) => string | null): { kept: T[]; folded: number } {
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const id = key(row)
    if (id === null) continue
    const group = groups.get(id)
    if (group) group.push(row)
    else groups.set(id, [row])
  }
  const repeats = new Set<T>()
  for (const group of groups.values()) {
    const own = group.filter((row) => row.root === row.session)
    const standing = (own.length ? own : group).reduce((lowest, row) => (row.session < lowest.session ? row : lowest))
    for (const row of group) if (row !== standing) repeats.add(row)
  }
  return { kept: rows.filter((row) => !repeats.has(row)), folded: repeats.size }
}

/** A cut's build label: the build that wrote it, or pre-0.35 for one an earlier build left
 *  without a version. A native cut — and one this ocq cannot attribute — names none, so it
 *  anchors no call. */
function label(cut: Cut): string | null {
  return cut.build || (cut.author === "main" || cut.author === "compactor" || cut.author === "legacy" ? PRE : null)
}

/** A row's place in its session, as both commands read it: session, seq and ordinal. */
const rowKey = (row: { session: string; seq: number; ordinal: number }) => `${row.session}:${row.seq}:${row.ordinal}`

/** A call's class once the rows after it are read: a staged call's is how it ended. */
export const classOf = (call: Call, ended: ReadonlyMap<string, End>): Class =>
  call.reading.class === "staged" ? ended.get(rowKey(call))!.class : call.reading.class

/** The calls that stand — a fork's repeats folded away — and how each staged call ended, by the
 *  rows after it in its own session: a compaction landed before a later call staged again — the
 *  plugin's, or the host's own, which read no staged state —, a later call staged first, or
 *  nothing followed. `ended` holds every staged row, a repeat by how the copy that stands ended. */
export function endings(calls: readonly Call[], cuts: readonly Cut[]): { kept: Call[]; folded: number; ended: Map<string, End> } {
  const { kept, folded } = fold(calls, (call) => call.id)
  // Every compaction row of a session in order, the copies a fork repeats included: a fork
  // repeats its parent's rows up to the fork.
  const written = new Map([...groupBy(cuts, (cut) => cut.session)].map(([session, rows]) => [session, [...rows].sort((one, other) => one.seq - other.seq)]))
  const byCall = new Map<Call, End>()
  for (const [session, staged] of groupBy(kept, (call) => call.session)) {
    if (!staged.some((call) => call.reading.class === "staged")) continue
    staged.sort((one, other) => one.seq - other.seq)
    for (const [index, call] of staged.entries()) {
      if (call.reading.class !== "staged") continue
      const answer = written.get(session)?.find((cut) => cut.seq > call.seq), next = staged.slice(index + 1).find((call_) => call_.reading.class === "staged")
      if (answer !== undefined && (next === undefined || answer.seq < next.seq)) {
        byCall.set(call, { class: answer.author === "native" ? "native" : "cut", build: label(answer) })
      } else byCall.set(call, { class: next === undefined ? "open" : "superseded", build: null })
    }
  }
  const standing = new Map(kept.filter((call) => call.id !== null).map((call) => [call.id, call]))
  const ended = new Map<string, End>()
  for (const call of calls) {
    if (call.reading.class !== "staged") continue
    const end = byCall.get((call.id !== null ? standing.get(call.id) : undefined) ?? call)
    if (end) ended.set(rowKey(call), end)
  }
  return { kept, folded, ended }
}

/** The builds of a store and the rule that lays a call to one: the build that wrote the latest
 *  labelled cut at or before the call anywhere in the store — by time, then seq, then session —
 *  and none before the first. A staged call answered by a compaction takes that compaction's
 *  build instead: its cut lands right after the call, and is that call's own work. */
export class Builds {
  /** The labelled cuts in the order they were written, each with its build. */
  private readonly marks: { time: number; build: string }[]
  /** Every build among the cuts, newest first — pre-0.35 last of them — then none. */
  readonly labels: string[]
  /** How each staged call ended, by `ocq calls`' key of its row. */
  private readonly ends: ReadonlyMap<string, End>

  constructor(cuts: readonly Cut[], ends: ReadonlyMap<string, End>) {
    this.ends = ends
    this.marks = cuts
      .filter((cut) => label(cut) !== null)
      .sort((one, other) => one.created - other.created || one.seq - other.seq || (one.session < other.session ? -1 : one.session > other.session ? 1 : 0))
      .map((cut) => ({ time: cut.created, build: label(cut)! }))
    this.labels = [...new Set(this.marks.map((mark) => mark.build))].sort(newer).concat(NONE)
  }

  /** The build at a moment: that of the latest labelled cut at or before it. */
  at(time: number): string {
    const { marks } = this
    let low = 0, high = marks.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (marks[middle]!.time <= time) low = middle + 1
      else high = middle
    }
    return low === 0 ? NONE : marks[low - 1]!.build
  }

  /** The build a call is laid to. */
  of(call: Pick<Call, "session" | "seq" | "ordinal" | "created">): string {
    return this.ends.get(rowKey(call))?.build || this.at(call.created)
  }
}

export function health(calls: readonly Call[], cuts: readonly Cut[], every: boolean): Health {
  const { kept: keptCalls, folded: foldedCalls, ended } = endings(calls, cuts)
  const { kept: counted, folded: foldedCuts } = fold(cuts, (cut) => `${cut.root}:${cut.seq}:${cut.created}`)
  const store = new Builds(cuts, ended)

  const buildOf = (call: Call): string => store.of(call)
  const named = new Set(keptCalls.map(buildOf))
  const versions = store.labels.filter((build) => build !== NONE)
  const shown = every ? versions : versions.slice(0, WINDOW)
  const window = [...shown, ...(versions.length > shown.length ? [OLDER] : []), ...(named.has(NONE) ? [NONE] : [])]
  const place = (build: string) => (shown.includes(build) ? build : build === NONE ? NONE : OLDER)

  const byBuild = new Map(window.map((build, index) => [build, index]))
  const builds: Build[] = window.map((build) => ({ build, calls: 0, classes: Object.fromEntries(CLASSES.map((class_) => [class_, 0])) as Record<Class, number>, latest: null }))
  const counted_ = new Map<string, Reason>()
  const refused_ = new Map<string, Refusal>()
  const sessions = new Set<string>()
  let first: number | null = null, latest: number | null = null
  for (const call of keptCalls) {
    const index = byBuild.get(place(buildOf(call)))!
    builds[index]!.calls++
    builds[index]!.classes[classOf(call, ended)]++
    builds[index]!.latest = Math.max(builds[index]!.latest ?? 0, call.created)
    sessions.add(call.session)
    first = first === null ? call.created : Math.min(first, call.created)
    latest = latest === null ? call.created : Math.max(latest, call.created)
    const class_ = refusal(call.reading)
    if (class_ !== undefined) {
      const row = refused_.get(class_) ?? { class: class_, total: 0, byBuild: window.map(() => 0) }
      row.total++
      row.byBuild[index]!++
      refused_.set(class_, row)
    }
    for (const why of reasons(call.reading)) {
      const reason = counted_.get(why) ?? { why, total: 0, byBuild: window.map(() => 0) }
      reason.total++
      reason.byBuild[index]!++
      counted_.set(why, reason)
    }
  }
  // Each build's first and last cut, for the stretch between it and its successor: a call made
  // there is laid to the older build, the newer one having written no cut yet.
  const firstCut = new Map<string, number>(), lastCut = new Map<string, number>()
  for (const cut of counted) {
    const build = label(cut)
    if (build === null) continue
    firstCut.set(build, Math.min(firstCut.get(build) ?? Infinity, cut.created))
    lastCut.set(build, Math.max(lastCut.get(build) ?? -Infinity, cut.created))
  }
  const windows: Window[] = []
  for (let at = versions.length - 1; at > 0; at--) {
    const from = versions[at]!, to = versions[at - 1]!, opened = lastCut.get(from)!, closed = firstCut.get(to)!
    windows.push({ from, to, lastCut: opened, firstCut: closed, calls: keptCalls.filter((call) => opened < call.created && call.created < closed && buildOf(call) === from).length })
  }
  const authors = new Map<string, Author>()
  for (const cut of counted) {
    const author = authors.get(cut.author) ?? { author: cut.author, cuts: 0, sub: 0, unread: 0 }
    author.cuts++
    if (cut.sub) author.sub++
    if (cut.unread) author.unread++
    authors.set(cut.author, author)
  }
  const after = (one: { why: string }, other: { why: string }) => (one.why < other.why ? -1 : 1)
  // A class by its place in the order they are read; what no class names comes after them all.
  const rank = (row: Refusal) => { const at = REFUSALS.indexOf(row.class); return at === -1 ? REFUSALS.length : at }
  return {
    calls: { rows: calls.length, folded: foldedCalls, sessions: sessions.size, first, latest },
    cuts: { rows: cuts.length, folded: foldedCuts },
    builds,
    windows,
    refusals: [...refused_.values()].sort((one, other) => rank(one) - rank(other) || other.total - one.total || (one.class < other.class ? -1 : 1)),
    reasons: [...counted_.values()].sort((one, other) => other.total - one.total || after(one, other)),
    authors: [...authors.values()].sort((one, other) => other.cuts - one.cuts || (one.author < other.author ? -1 : 1)),
  }
}
