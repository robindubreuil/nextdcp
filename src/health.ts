// What `ocq health` reports of the plugin's checkpoint calls, over rows the sweep has already
// read: which build made each call, how each staged call ended, what the calls that staged
// nothing blamed, and who wrote the cuts. A leaf: nothing here reads the host, and no row is
// read from the database — the caller hands over every call and every compaction row.

import { CLASSES, reasons, type Class, type Reading } from "./outcome.ts"

/** Where a row was written: its session, and the session it was first written in — the same,
 *  unless the session was forked from another, whose rows it repeats up to the fork. */
type Place = { session: string; root: string }

/** One checkpoint call as the sweep read it: what its result said, and where it was made. */
export type Call = Place & { seq: number; created: number; id: string | null; reading: Reading }

/** One compaction row: its author as `ocq cuts` names it, the build that wrote it — null
 *  before 0.35.0 and for a native cut — and the flags `ocq cuts` shows. */
export type Cut = Place & {
  seq: number; created: number; author: string; build: string | null; sub: boolean; unread: boolean
}

/** One build shown: its calls by class, and when it last made one. */
export type Build = { build: string; calls: number; classes: Record<Class, number>; latest: number | null }
/** One reason, and how many calls of each build in the order named it. */
export type Reason = { why: string; total: number; byBuild: number[] }
export type Author = { author: string; cuts: number; sub: number; unread: number }

export type Health = {
  calls: { rows: number; folded: number; sessions: number; first: number | null; latest: number | null }
  cuts: { rows: number; folded: number }
  /** The builds shown, newest first, then `older` when builds were folded into it, then `none`. */
  builds: readonly Build[]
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
  return one < other ? -1 : 1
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
 *  is the same whatever order the rows came in. A row without a key is never folded. */
function fold<T extends Place>(rows: readonly T[], key: (row: T) => string | null): { kept: T[]; folded: number } {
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

export function health(calls: readonly Call[], cuts: readonly Cut[], every: boolean): Health {
  const { kept: keptCalls, folded: foldedCalls } = fold(calls, (call) => call.id)
  const { kept: counted, folded: foldedCuts } = fold(cuts, (cut) => `${cut.root}:${cut.seq}:${cut.created}`)

  // Every compaction row of a session in order, the copies a fork repeats included: a fork
  // repeats its parent's rows up to the fork.
  const written = new Map([...groupBy(cuts, (cut) => cut.session)].map(([session, rows]) => [session, [...rows].sort((one, other) => one.seq - other.seq)]))

  // How each staged call ended, by the rows after it in its own session: a compaction landed
  // before a later call staged again — the plugin's, or the host's own, which read no staged
  // state —, a later call staged first, or nothing followed.
  const ended = new Map<Call, { class: Class; build: string | null }>()
  for (const [session, staged] of groupBy(keptCalls, (call) => call.session)) {
    if (!staged.some((call) => call.reading.class === "staged")) continue
    staged.sort((one, other) => one.seq - other.seq)
    for (const [index, call] of staged.entries()) {
      if (call.reading.class !== "staged") continue
      const answer = written.get(session)?.find((cut) => cut.seq > call.seq), next = staged.slice(index + 1).find((call_) => call_.reading.class === "staged")
      if (answer !== undefined && (next === undefined || answer.seq < next.seq)) {
        ended.set(call, { class: answer.author === "native" ? "native" : "cut", build: label(answer) })
      } else ended.set(call, { class: next === undefined ? "open" : "superseded", build: null })
    }
  }
  const classOf = (call: Call): Class => (call.reading.class === "staged" ? ended.get(call)!.class : call.reading.class)

  // The build that made a call is the one that wrote the compaction answering it — a staged
  // cut lands right after its call — else the one that wrote the nearest plugin cut in its
  // session, the first after it, else the last before it; a session without one has none.
  const anchors = new Map([...written].map(([session, rows]) => [session, rows.flatMap((cut) => {
    const build = label(cut)
    return build === null ? [] : [{ seq: cut.seq, build }]
  })]))
  const buildOf = (call: Call): string => {
    const own = ended.get(call)?.build
    if (own) return own
    const rows = anchors.get(call.session) ?? []
    return rows.find((row) => row.seq > call.seq)?.build ?? rows.findLast((row) => row.seq < call.seq)?.build ?? NONE
  }

  const named = new Set(keptCalls.map(buildOf))
  const versions = [...named].filter((build) => build !== NONE).sort(newer)
  const shown = every ? versions : versions.slice(0, WINDOW)
  const window = [...shown, ...(versions.length > shown.length ? [OLDER] : []), ...(named.has(NONE) ? [NONE] : [])]
  const place = (build: string) => (shown.includes(build) ? build : build === NONE ? NONE : OLDER)

  const byBuild = new Map(window.map((build, index) => [build, index]))
  const builds: Build[] = window.map((build) => ({ build, calls: 0, classes: Object.fromEntries(CLASSES.map((class_) => [class_, 0])) as Record<Class, number>, latest: null }))
  const counted_ = new Map<string, Reason>()
  const sessions = new Set<string>()
  let first: number | null = null, latest: number | null = null
  for (const call of keptCalls) {
    const index = byBuild.get(place(buildOf(call)))!
    builds[index]!.calls++
    builds[index]!.classes[classOf(call)]++
    builds[index]!.latest = Math.max(builds[index]!.latest ?? 0, call.created)
    sessions.add(call.session)
    first = first === null ? call.created : Math.min(first, call.created)
    latest = latest === null ? call.created : Math.max(latest, call.created)
    for (const why of reasons(call.reading)) {
      const reason = counted_.get(why) ?? { why, total: 0, byBuild: window.map(() => 0) }
      reason.total++
      reason.byBuild[index]!++
      counted_.set(why, reason)
    }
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
  return {
    calls: { rows: calls.length, folded: foldedCalls, sessions: sessions.size, first, latest },
    cuts: { rows: cuts.length, folded: foldedCuts },
    builds,
    reasons: [...counted_.values()].sort((one, other) => other.total - one.total || after(one, other)),
    authors: [...authors.values()].sort((one, other) => other.cuts - one.cuts || (one.author < other.author ? -1 : 1)),
  }
}
