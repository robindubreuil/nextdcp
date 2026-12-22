import { formatSpan } from "./time.ts"
import { lanesOf, nearObjective, sameLane, wording, type Lane, type WorkingMemory } from "./working.ts"

/** One archived episode as the catalog reads it: its label fields and whole note,
 *  and the working state in force at its cut, from which the hierarchy is derived.
 *  A record from before states were kept carries none. */
export type CatalogEntry = {
  readonly id: string
  readonly title?: string
  readonly start?: number
  readonly end?: number
  readonly note: string
  readonly working?: WorkingMemory
}

/** A handoff's Title line names an episode; a title-less entry is an adopted native
 *  (or pre-plugin) summary and says so, never a silent blank. */
export const catalogLine = (entry: CatalogEntry): string =>
  `${entry.id} — ${entry.title ?? "(native summary)"}${entry.start !== undefined && entry.end !== undefined ? ` (${formatSpan(entry.start, entry.end)})` : ""}`

/** One entry's label and whole note: the fetchable original behind a catalog line. */
export function formatCatalogEntry(entry: CatalogEntry): string {
  return `${catalogLine(entry)}\n${entry.note}`
}

/** Ids the counter allocated but no committed checkpoint carries — failed pre-reservation
 *  cycles or reverted branches — explain themselves instead of reading as corruption.
 *  Bounded by sanity: a range dwarfing the entry count says non-sequential ids, not gaps. */
const gapLine = (entries: readonly CatalogEntry[]): string | undefined => {
  const ids = entries.map((entry) => /^E\d+$/.test(entry.id) ? Number(entry.id.slice(1)) : NaN).filter((id) => Number.isSafeInteger(id) && id > 0)
  if (ids.length < 2 || ids.length < entries.length) return undefined
  const low = ids.reduce((min, id) => Math.min(min, id), Infinity), high = ids.reduce((max, id) => Math.max(max, id), 0)
  const range = high - low + 1
  if (!Number.isSafeInteger(range) || range > ids.length * 2 || range > 10_000) return undefined
  const present = new Set(ids)
  const missing = Array.from({ length: range }, (_, offset) => low + offset)
    .filter((id) => !present.has(id))
  if (!missing.length || missing.length > ids.length) return undefined
  return `${missing.map((id) => `E${id}`).join(", ")} — allocated but never committed (failed cycles before reservations, or reverted branches)`
}

/** Along the active chain ids only grow — the counter allocates them in cut order
 *  and a reverted branch leaves the chain — so numeric order is the chain's own. */
const byAge = (a: CatalogEntry, b: CatalogEntry): number => Number(a.id.slice(1)) - Number(b.id.slice(1)) || (a.id < b.id ? -1 : 1)

export type Era = {
  readonly objective?: string
  readonly entries: readonly CatalogEntry[]
  /** The working state the era's first episode started from: the last one before it, if any. */
  readonly before?: WorkingMemory
  /** Every lane name the later eras give, absent on the last one: a lane they name
   *  again was carried past the objective, not left open at its end. */
  readonly after?: readonly string[]
}

const objectiveOf = (entry: CatalogEntry): string | undefined => entry.working?.objective.trim() || undefined

/** Objective eras along the chain, oldest first — derived, never stored. An era is a
 *  run of episodes whose objective is near the one before it or the run's first one
 *  (`nearObjective`). An episode without an objective — from before states, or a
 *  native cut — continues the run it is in; a stated objective joins no goal-less run,
 *  so episodes from before states keep a line of their own. In doubt a split: a false
 *  one keeps every goal findable under its own line, a false merge hides one. */
export function erasOf(entries: readonly CatalogEntry[]): Era[] {
  const eras: { objective?: string; entries: CatalogEntry[]; before?: WorkingMemory; after?: readonly string[] }[] = []
  let previous: string | undefined, before: WorkingMemory | undefined
  for (const entry of [...entries].sort(byAge)) {
    const objective = objectiveOf(entry), era = eras.at(-1)
    if (objective === undefined) {
      if (era) era.entries.push(entry); else eras.push({ entries: [entry], ...(before ? { before } : {}) })
    } else if (era?.objective !== undefined && previous !== undefined && (nearObjective(objective, era.objective) || nearObjective(objective, previous))) era.entries.push(entry)
    else eras.push({ objective, entries: [entry], ...(before ? { before } : {}) })
    previous = objective ?? previous
    before = entry.working ?? before
  }
  let after: string[] = []
  for (let at = eras.length - 1; at >= 0; at--) {
    if (at < eras.length - 1) eras[at].after = after
    after = [...eras[at].entries.flatMap((entry) => lanesOf(entry.working).map((lane) => lane.lane)), ...after]
  }
  return eras
}

/** The era an episode belongs to. Any id of the era names it, so a drill line stays
 *  runnable as the era grows with the next cut. */
export const eraAt = (entries: readonly CatalogEntry[], id: string): Era | undefined =>
  erasOf(entries).find((era) => era.entries.some((entry) => entry.id === id))

type LaneGroup = { name: string; status: Lane["status"]; closed: boolean; last: number; episodes: CatalogEntry[]; mark?: string }

/** The era's lanes, most recently kept first: the latest wording and status the plan
 *  gave a lane, and the episodes cut under it — while it was active, or closing it.
 *  Lanes join across episodes as the plan joins them (`settleLanes`) and never within one state, where the
 *  plan itself keeps two apart.
 *
 *  The plan has the last word on an open lane, and the column says so. A plan is an
 *  episode carrying a working state: its lanes list is the plan at its cut, and a
 *  state without one names nothing — an edit that emptied the list is stored without
 *  it. An open lane the era's last plan no longer names was let go at the first plan
 *  after its last, and its cut's note says so; an open lane in a past objective's
 *  last plan was left open at the objective's end — unless a later era names it
 *  again: carried, not left. */
const laneGroups = (era: Era): LaneGroup[] => {
  const groups: LaneGroup[] = []
  era.entries.forEach((entry, at) => {
    for (const lane of entry.working?.lanes ?? []) {
      // Only a lane an earlier episode kept is joined — two names in one state are two lanes, as
      // the plan keeps them. Its own precedence (settleLanes): the lane in this state's wording,
      // else the one loose match; a name matching two kept lanes — or none — opens one.
      const kept = groups.filter((group) => group.last < at)
      const exact = kept.find((group) => wording(lane.lane) === wording(group.name))
      const loose = exact ? [exact] : kept.filter((group) => sameLane(lane.lane, group.name))
      const hit = loose.length === 1 ? loose[0] : undefined
      // A lane already done where the era began was closed before it; the era never credits an episode with it.
      const closedBefore = (era.before?.lanes ?? []).some((prior) => prior.status === "done" && sameLane(lane.lane, prior.lane))
      const group = hit ?? { name: lane.lane, status: lane.status, closed: closedBefore, last: 0, episodes: [] }
      if (!hit) groups.push(group)
      if (lane.status === "active" || lane.status === "done" && !group.closed) group.episodes.push(entry)
      group.name = lane.lane
      group.status = lane.status
      group.closed = lane.status === "done"
      group.last = at
    }
  })
  const plans = era.entries.flatMap((entry, at) => entry.working ? [at] : []), lastPlan = plans.at(-1)
  for (const group of groups) {
    if (group.status === "done") continue
    const carried = era.after?.some((name) => sameLane(name, group.name))
    if (lastPlan !== undefined && group.last < lastPlan) group.mark = `left the plan at ${era.entries[plans.find((at) => at > group.last)!].id} (${group.status})`
    else if (era.after !== undefined && !carried) group.mark = `open when the objective ended (${group.status})`
  }
  return groups.sort((a, b) => b.last - a.last)
}

/** The era's episodes no lane took: cut while every lane was merely queued. */
const unlaned = (era: Era, groups: readonly LaneGroup[]): CatalogEntry[] => {
  const listed = new Set(groups.flatMap((group) => group.episodes))
  return era.entries.filter((entry) => !listed.has(entry))
}

/** An objective or lane name as the catalog shows it: on one line, the first 200
 *  characters cut at a character boundary so a surrogate pair is never split;
 *  the whole text is in the notes. */
const NAME_CHARS = 200
const brief = (text: string): string => {
  const flat = text.trim().replace(/\s+/g, " "), chars = [...flat]
  return chars.length <= NAME_CHARS ? flat : `${chars.slice(0, NAME_CHARS - 1).join("").trimEnd()}…`
}
/** `E612–E714` across a run of episodes, the one id for a single one. */
const range = (episodes: readonly CatalogEntry[]): string => {
  const first = episodes[0], last = episodes.at(-1)!
  return first === last ? first.id : `${first.id}–${last.id}`
}
const count = (episodes: readonly CatalogEntry[]): string => `${episodes.length} episode${episodes.length === 1 ? "" : "s"}`

/** The era's one line: the goal as first stated — not the running task list — over
 *  its span, the earliest start to the latest end its episodes recorded; an era
 *  from before states says so instead of a blank. */
const eraLine = (era: Era): string => {
  const starts = era.entries.flatMap((entry) => entry.start === undefined ? [] : [entry.start]), ends = era.entries.flatMap((entry) => entry.end === undefined ? [] : [entry.end])
  const time = starts.length && ends.length ? `, ${formatSpan(Math.min(...starts), Math.max(...ends))}` : ""
  return `Objective ${range(era.entries)} (${count(era.entries)}${time}): ${era.objective ? brief(era.objective) : "(none recorded)"}`
}

const laneLine = (group: LaneGroup): string =>
  `${group.mark ?? group.status}  ${brief(group.name)}  (${group.episodes.length ? `${range(group.episodes)} | ${count(group.episodes)}` : group.closed ? "closed before this era" : "no episode yet"})`

const drill = (era: Era): string => `  episodes: recall id=catalog objective ${era.entries.at(-1)!.id}`

export const CATALOG_HEADER =
  "Archive catalog (newest first) — an objective's lanes and episodes: recall id=catalog objective E<n>; one entry's note: recall id=catalog E<n>; every note: recall id=catalog all"

/** The summary surface, three views: the hierarchy by default — one block per
 *  objective era, newest first, each lane one line — every whole note under `all`,
 *  one era's episodes under an episode of it (`formatObjective`). All plain text that
 *  recallPage pages like any other target; nothing ever drops silently. */
export function formatCatalog(entries: readonly CatalogEntry[], view: "compact" | "all" = "compact"): string {
  const gaps = gapLine(entries)
  const head = [CATALOG_HEADER, ...(gaps ? [`Missing ids: ${gaps}`] : [])]
  if (view === "all") {
    const ordered = [...entries].sort((a, b) => byAge(b, a) || (a.id < b.id ? -1 : 1))
    return [...head, ...ordered.map(formatCatalogEntry)].join("\n\n")
  }
  return [...head, ...erasOf(entries).reverse().map((era) => {
    const groups = laneGroups(era), loose = unlaned(era, groups)
    return [eraLine(era), ...groups.map((group) => `  ${laneLine(group)}`),
      ...(loose.length ? [`  under no lane: ${count(loose)}`] : []), drill(era)].join("\n")
  })].join("\n\n")
}

/** One era whole: its objective, each lane with the episodes cut under it, newest
 *  first, then the episodes no lane took. */
export function formatObjective(era: Era): string {
  const groups = laneGroups(era), loose = unlaned(era, groups)
  const listed = (episodes: readonly CatalogEntry[]): string[] => episodes.slice().reverse().map((entry) => `    ${catalogLine(entry)}`)
  const body = groups.length
    ? [
      "Episodes newest first, each under the lane it was cut under; one episode's note: recall id=catalog E<n>.",
      ...groups.flatMap((group) => [`  ${laneLine(group)}`, ...listed(group.episodes)]),
      ...(loose.length ? [`  under no lane: ${count(loose)}`, ...listed(loose)] : []),
    ]
    : ["Episodes newest first; one episode's note: recall id=catalog E<n>.", ...listed(era.entries)]
  return [eraLine(era), ...body].join("\n")
}
