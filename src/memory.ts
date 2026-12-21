import { readFileSync } from "node:fs"
import { asRule, episodeNote, foldKey, renderWorking, type Retirement, type Rule, type WorkingMemory } from "./working.ts"
import type { UserSource } from "./user-sources.ts"

/** The build that writes a record: the package version, read once. A build that
 *  cannot find its own package still loads — a diagnostic must never take the
 *  plugin down — and writes `unknown`. */
export const BUILD: string = (() => {
  try { return (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown }).version as string ?? "unknown" }
  catch { return "unknown" }
})()

/** The fields a stored row is read through; `metadata` is the host's, uninterpreted. */
export type Row = { readonly id: string; readonly type: string; readonly status?: string; readonly summary?: string; readonly content?: readonly unknown[]; readonly time?: { readonly created?: number }; readonly metadata?: unknown }
export type Episode = {
  readonly id: string
  readonly summary: string
  readonly rowIDs: readonly string[]
  readonly native?: boolean
  readonly gap?: boolean
  /** Episode span from its rows' time.created — one pair per episode, used only to render time. */
  readonly start?: number
  readonly end?: number
}
/** `users` are the user sources of the episode's span, recorded with the record so
 *  a rule quoted from a message that left the context stays provable. A record
 *  without them predates that, and a one-time archive read completes its chain. */
export type Checkpoint = {
  readonly id: string
  readonly parent: string | null
  readonly episode: Episode
  readonly author?: "main" | "compactor"
  /** The nextdcp build that wrote the record. A record without it predates 0.35.0. */
  readonly build?: string
  readonly working?: WorkingMemory
  /** The standing rules a structured state left, when the working state itself
   *  did not survive: bare rule texts in records older than formulations. */
  readonly constraints?: readonly (string | Rule)[]
  readonly retiredConstraints?: readonly Retirement[]
  readonly users?: readonly UserSource[]
  /** The stateless model that generated the working state, when one did. */
  readonly generator?: string
  /** What the cut itself found — a state in the zone past three quarters of its
   *  ceiling, entries dropped at the cut, a staged edit left unused. It rides into the next context with the
   *  summary, where a warning row never reaches the model. */
  readonly note?: string
  /** The rows a staged cut kept live beside its summary, oldest first: archived at the
   *  cut, they open the next episode. The same list its pending holds, written with the
   *  record so a lost pending loses no tail. A record without it kept none, or predates it. */
  readonly kept?: readonly string[]
}
/** Every key a record's top level can hold: what a reader may find stored, bound to the type. */
export const RECORD_FIELDS: Record<keyof Checkpoint, true> = {
  id: true, parent: true, episode: true, author: true, build: true, working: true, constraints: true, retiredConstraints: true, users: true, generator: true, note: true, kept: true,
}
/** A cut prepared before its record exists. `rowIDs` are its own span. `kept` names the
 *  rows a staged cut left live beside its summary, oldest first: archived at the cut —
 *  the last moment they are in hand — they open the next episode. */
export type Pending = { readonly id: string; readonly parent: string | null; readonly rowIDs: readonly string[]; readonly archived: boolean; readonly episode?: string; readonly kept?: readonly string[] }

/** The episode ends at the selected checkpoint (default: running), not at native compaction's retained-tail cut. */
export function planCut(rows: readonly Row[], checkpoint?: string): { checkpoint: string; parent: string | null; rowIDs: string[] } {
  const end = rows.findLastIndex((row) => row.type === "compaction" && (checkpoint === undefined ? row.status === "running" : row.id === checkpoint))
  if (end < 0) throw new Error(checkpoint === undefined ? "No running compaction row" : "Missing compaction row")
  let start = -1
  for (let i = end - 1; i >= 0; i--) if (rows[i].type === "compaction" && rows[i].status === "completed") { start = i; break }
  return { checkpoint: rows[end].id, parent: start < 0 ? null : rows[start].id, rowIDs: rows.slice(start + 1, end).map((row) => row.id) }
}

/** The stable half of a working state as a native cut continues it: objective, lanes,
 *  constraints, references and the spill pointer. State and next start empty — the native summary
 *  is authoritative and carries the conclusions; a stale "patch mode is active" or
 *  "run the suite" must not resume as if nothing had been cut. The pointer stays: its items are
 *  on disk, verbatim, and no native summary carries them. */
const carried = (parent: WorkingMemory): WorkingMemory => ({ ...parent, state: [], next: [] })
export const carriedNote = (id: string): string => `Native compaction ran without a nextdcp handoff; the working state is carried over from ${id}.`

/** A pending record preserves the old chain and archive boundary if generation fell back to native. */
export function adoptNative(row: Row, episodeID: string, pending?: Pending, inherited?: Pick<Checkpoint, "episode" | "working" | "constraints" | "retiredConstraints">, users: readonly UserSource[] = []): Checkpoint {
  if (row.type !== "compaction" || row.status !== "completed" || typeof row.summary !== "string") throw new Error("Not a completed native checkpoint")
  if (pending && pending.id !== row.id) throw new Error("Pending checkpoint does not match")
  return {
    id: row.id,
    parent: pending?.parent ?? null,
    build: BUILD,
    episode: { id: episodeID, summary: row.summary, rowIDs: pending?.rowIDs ?? [], native: true, ...(!pending?.archived ? { gap: true } : {}) },
    // The summary is authoritative now. The working state continues as the parent's
    // stable half; a parent without one leaves its standing rules behind, which
    // survive until new user evidence retires them.
    ...(inherited?.working
      ? { working: carried(inherited.working), note: carriedNote(inherited.episode.id) }
      : inherited?.constraints?.length ? { constraints: inherited.constraints } : {}),
    ...(inherited?.retiredConstraints?.length ? { retiredConstraints: inherited.retiredConstraints } : {}),
    ...(pending?.kept?.length ? { kept: pending.kept } : {}),
    users,
  }
}

/** Follow only the current checkpoint's ancestry, so a reverted branch cannot leak into memory. */
export function resolveMemory(current: string | null, records: ReadonlyMap<string, Checkpoint>) {
  const chain: Checkpoint[] = []
  const visited = new Set<string>()
  for (let id = current; id !== null;) {
    if (visited.has(id)) throw new Error("Cyclic checkpoint chain")
    visited.add(id)
    const record = records.get(id)
    if (!record || record.id !== id) throw new Error("Missing checkpoint in memory chain")
    chain.push(record)
    id = record.parent
  }
  const episodes: Episode[] = []
  const catalog = new Map<string, Episode>()
  const add = (episode: Episode) => {
    if (catalog.has(episode.id)) throw new Error("Duplicate episode id")
    catalog.set(episode.id, episode)
  }
  const lineage = chain.reverse()
  for (const record of lineage) {
    add(record.episode)
    episodes.push(record.episode)
  }
  const latest = current === null ? undefined : records.get(current)
  // A native record saved before a cut kept its parent's stable half holds no working
  // state of its own. It is completed in memory from the nearest ancestor that holds
  // one, as a cut now adopts it: nothing is written, and every read path stays read-only.
  let near: WorkingMemory | undefined, origin = "", working = latest?.working, note = latest?.note
  /** The working state in force at each record's cut, by episode id: its own, or for a
   *  native record holding none the carried state the loop completes it with. */
  const atCut = new Map<string, WorkingMemory>()
  for (const record of lineage) {
    if (record.working) { near = record.working; origin = record.episode.id }
    else if (record.episode.native && near) {
      // Records older than formulations hold bare rule texts where a state holds rules.
      near = { ...carried(near), ...(record.constraints ? { constraints: record.constraints as readonly Rule[] } : {}) }
      if (record === latest) { working = near; note ??= carriedNote(origin) }
    } else near = undefined
    const state = record.working ?? (record.episode.native ? near : undefined)
    if (state) atCut.set(record.episode.id, state)
  }
  // A record's list is cumulative and replaces what came before it — a restore writes the rule out of
  // the list it is in, even when that leaves the list empty — and a record without one inherits.
  let retired: Retirement[] = []
  for (const record of lineage) if (record.retiredConstraints !== undefined) retired = record.retiredConstraints.slice()
  const uniqueRetired = new Map<string, Retirement>()
  for (const one of retired) { const key = foldKey(one.constraint); uniqueRetired.delete(key); uniqueRetired.set(key, one) }
  return { episodes, catalog, working, /** The active checkpoint is a native cut: its summary is the host's, not a handoff. */
    native: latest?.episode.native === true,
    constraints: working?.constraints ?? latest?.constraints ?? [], through: latest?.episode.id, note,
    /** The rules still retired at the current checkpoint, from the whole lineage, each once. */
    retired: [...uniqueRetired.values()],
    atCut,
    /** The chain's user sources, oldest first, each once: a kept tail's ride with the
     *  staged cut that archived them and again with the episode that owns them. Complete
     *  only when every record brought its own. */
    users: [...new Map(lineage.flatMap((record) => record.users ?? []).map((source) => [JSON.stringify(source), source])).values()],
    usersComplete: lineage.every((record) => record.users !== undefined) }
}

/** The working state followed by the cut's own findings. The summary a host
 *  stores and the one re-rendered from records alone share this composition. */
export const noted = (summary: string, note?: string): string => note ? `${summary}\n\nLast cut: ${note}` : summary

/** Only the latest working state is visible, carrying the last cut's conclusions — a
 *  native cut's summary body over the stable half it continues; without one, adopted
 *  native summaries render as the bounded episode chain. */
export function renderHandoff(memory: ReturnType<typeof resolveMemory>): string {
  const gap = [...memory.catalog.values()].some((episode) => episode.gap)
  if (!memory.working || !memory.through) {
    const constraints = memory.constraints.length ? `Applicable user constraints (preserve unless explicitly retired):\n${memory.constraints.map((item) => `- ${asRule(item).rule}`).join("\n")}\n\n` : ""
    return constraints + renderMemory(memory.episodes)
  }
  return noted(renderWorking(memory.working, memory.through, gap, episodeNote(memory.catalog.get(memory.through)?.summary ?? "").body), memory.note)
}

/** The stable half a native cut continues — objective, lanes, constraints, references,
 *  no conclusions: the native summary in the context carries those. Empty without one. */
export const renderCarried = (memory: ReturnType<typeof resolveMemory>): string => {
  if (!memory.native || !memory.working || !memory.through) return ""
  return renderWorking(carried(memory.working), memory.through, [...memory.catalog.values()].some((episode) => episode.gap))
}

/** Without a working state the episode chain stands in for it, bounded the same way:
 *  older episodes keep only their headings and titles, and the latest note stays whole,
 *  so accumulating native summaries cannot blow past the memory budget. */
export function renderMemory(episodes: readonly Episode[]): string {
  return episodes.map((episode, index) => {
    const { title, body } = episodeNote(episode.summary)
    const heading = `## Episode ${episode.id}${title ? ` — ${title}` : ""}${episode.native ? " (native)" : ""}${episode.gap ? " (recall gap: some raw history was not archived)" : ""}`
    return body && index === episodes.length - 1 ? `${heading}\n${body}` : heading
  }).join("\n\n")
}

/** Resolve an episode's raw rows without concealing a known archive gap. */
export function episodeRows(id: string, catalog: ReadonlyMap<string, Episode>): { rowIDs: string[]; gap: boolean } {
  const episode = catalog.get(id)
  if (!episode) throw new Error("Missing episode")
  return { rowIDs: [...episode.rowIDs], gap: episode.gap === true }
}
