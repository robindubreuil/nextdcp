import type { ArchivedCall } from "./tokens.ts"
import { planCut, renderHandoff, resolveMemory, type Checkpoint, type Episode, type Pending, type Row } from "./memory.ts"
import { object } from "./guards.ts"
import { episodeNote } from "./working.ts"
import { createLruCache, type LruCache } from "./lru.ts"
import type { UserSource } from "./user-sources.ts"
import { closeCycle, effectiveBudget, thermostatModels, type BudgetBounds, type ThermostatEntry, type ThermostatModels } from "./thermostat.ts"

// The v2 storage domain accepts JSON; storing serialized records also keeps rows as plain text.
export type Storage = {
  readonly get: (key: string) => Promise<unknown>
  readonly set: (key: string, value: string) => Promise<void>
  readonly remove: (key: string) => Promise<void>
  readonly scan: (options: { readonly prefix: string; readonly after?: string; readonly limit?: number }) => Promise<{
    readonly entries: readonly { readonly key: string; readonly value: unknown }[]
    readonly next?: string
  }>
}

export type DeferredCompaction = {
  readonly checkpoint: string | null
  readonly after: string
  readonly tokens: number
  /** A zero threshold is an unconditional marker: a repayment or staged cut
   *  that already earned its compaction fires at the next prompt regardless. */
  readonly threshold: number
}

/** A staged checkpoint cut — the model's own call-time boundary with the edit it validated — as a
 *  session keeps it across plugin instances (0.64.0): a reload loses no cut already staged.
 *  `checkpoint` is the active checkpoint at the staging; one that landed since, or rows rebuilt,
 *  is what makes a kept staging stale where it is restored. The proposal is the staged edit as
 *  far as a restore reads it: the handoff's own shape is the cut's business, checked again there. */
export type StagedCut = {
  readonly boundary: string
  readonly round: { readonly busy: number; readonly idle?: number }
  readonly at: number
  readonly checkpoint: string | null
  readonly proposal?: {
    readonly checkpoint: string | null
    readonly evidence: readonly (readonly [string, string])[]
    readonly publication: { readonly messageID: string; readonly id: string }
    readonly handoff: { readonly working: { readonly next: readonly unknown[] } }
    readonly steps: readonly unknown[]
    readonly archiveStep: string
  }
  readonly resumed?: boolean
}

export type SessionOwner = {
  readonly projectID: string
  readonly location: { readonly directory: string; readonly workspaceID?: string }
  readonly subagent: boolean
}

/** A graduated episode note under `projects/<projectID>/episodes/P<n>`: the pointer that
 *  outlives its session. Notes only — raw transcripts and calls die with the session. */
export type GraduatedNote = { readonly id: string; readonly note: string; readonly session: string; readonly end: number }
/** The project archive keeps at most this many graduated notes, most recent first. */
export const GRADUATE_CAP = 200

/** Per-session counts of budget-gate outcomes. Telemetry only: never a trigger input. */
export type GateStats = {
  gates: number; silent: number; continued: number; repaid: number
  spikeHeld: number
  checkpoints: number
  capacity: number
}

const ZERO_STATS: GateStats = {
  gates: 0, silent: 0, continued: 0, repaid: 0,
  spikeHeld: 0,
  checkpoints: 0,
  capacity: 0,
}
const statsShape = (value: unknown): value is GateStats =>
  object(value) && Object.keys(ZERO_STATS).every((key) => typeof value[key] === "number" && Number.isFinite(value[key]) && (value[key] as number) >= 0)

const encode = (value: unknown): string => {
  const text = JSON.stringify(value)
  if (text === undefined) throw new Error("Record is not JSON serializable")
  return text
}
const decode = <T>(value: unknown, key: string): T | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== "string") throw new Error(`Invalid stored record: ${key}`)
  try { return JSON.parse(value) as T } catch { throw new Error(`Invalid stored JSON: ${key}`) }
}
const archivedCall = (value: unknown, id: string): ArchivedCall => {
  if (!object(value) || value.id !== id || typeof value.name !== "string" || !("input" in value) ||
      !object(value.result) || typeof value.result.type !== "string" || !("value" in value.result)) throw new Error("Invalid archived call")
  return value as ArchivedCall
}
/** The same original under one id: its name, input and result, byte for byte. */
const sameCall = (existing: ArchivedCall, call: ArchivedCall): boolean =>
  existing.name === call.name && encode(existing.input) === encode(call.input) && encode(existing.result) === encode(call.result)
/** Whether a stored value is the very original a row's call names. Bad data is not, and never throws. */
const holdsOriginal = (stored: unknown, call: ArchivedCall): boolean => {
  if (typeof stored !== "string") return false
  try { return sameCall(archivedCall(JSON.parse(stored), call.id), call) } catch { return false }
}
type Reporter = (message: string, error?: unknown) => void
const defaultReport: Reporter = (message, error) => {
  const detail = error instanceof Error ? `: ${error.message}` : ""
  console.warn(`[nextdcp] ${message}${detail}`)
}

// Host contexts wrap the same plugin namespace in different objects. Share locks
// across contexts AND hot-reloaded modules; idle queues remove themselves.
const QUEUES = Symbol.for("nextdcp.write-queues.v1")
const shared = globalThis as typeof globalThis & { [QUEUES]?: Map<string, Promise<void>> }
const queues = shared[QUEUES] ??= new Map<string, Promise<void>>()
export function exclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
  const result = (queues.get(key) ?? Promise.resolve()).then(work)
  const tail = result.then(() => undefined, () => undefined)
  queues.set(key, tail)
  return result.finally(() => { if (queues.get(key) === tail) queues.delete(key) })
}

// A write journal names, in write order, every row and call this process archived under a
// session, so a search corpus is refreshed from what changed instead of a new full scan.
// Shared across store instances and hot-reloaded modules like the write queues; dropped with
// its session or controller, after which the next corpus is a full scan. An entry is
// "r <id>" (a row archived), "c <id>" (a call saved) or "s <id>" (a row stripped of output
// copies its calls hold, which changes nothing a corpus renders). `base` is the absolute
// sequence number of `ids[0]`: entries a corpus consumed are removed, and past the cap the
// rest fold into `base`, so a corpus older than that rebuilds in full.
export type WriteJournal = { base: number; ids: string[] }
const JOURNALS = Symbol.for("nextdcp.write-journals.v1")
const journals = (globalThis as typeof globalThis & { [JOURNALS]?: Map<string, WriteJournal> })[JOURNALS] ??= new Map()
const JOURNAL_CAP = 100_000
/** The session's journal, created on first use. */
export const writeJournal = (sessionID: string): WriteJournal => {
  let journal = journals.get(sessionID)
  if (journal === undefined) journals.set(sessionID, journal = { base: 0, ids: [] })
  return journal
}
// A checkpoint record changes only through a session store's saveCheckpoint, in whichever host
// context or module copy, so it is parsed once per storage: a cache per session and record id,
// filled by a read and written through by a save once it has landed. An entry belongs to the
// storage object it was last read or written through: the stores over one storage share it, and
// a save through any storage replaces it, so none serves a record another storage holds
// differently. It holds what storage holds, frozen all the way down: a reader gets it as is and
// cannot change what others share. Shared and dropped like the journals. Past its limit the least
// recently used records go, so a chain larger than it is read again at each query, as every
// chain was before.
type CachedCheckpoint = { readonly record: Checkpoint; readonly chars: number; readonly storage: Storage }
const CHECKPOINTS = Symbol.for("nextdcp.checkpoints.v1")
const checkpointCaches = (globalThis as typeof globalThis & { [CHECKPOINTS]?: Map<string, LruCache<CachedCheckpoint>> })[CHECKPOINTS] ??= new Map()
/** Per session. The largest real chain measured, 973 records, is 13 MB of JSON. */
const CHECKPOINT_CHARS = 32_000_000
/** ...and for the sessions used most recently alone: a server outlives many sessions, and
 *  each would else keep its chain parsed for the process's life. One dropped is read again
 *  on its return, as a chain past `CHECKPOINT_CHARS` is. */
const CHECKPOINT_SESSIONS = 8
const checkpointCache = (sessionID: string) => {
  let cache = checkpointCaches.get(sessionID)
  // Touched sessions leave and re-enter, so a Map's insertion order is its order of use.
  checkpointCaches.delete(sessionID)
  if (cache === undefined) {
    cache = createLruCache<CachedCheckpoint>(CHECKPOINT_CHARS, (cached) => cached.chars)
    for (const oldest of checkpointCaches.keys()) {
      if (checkpointCaches.size < CHECKPOINT_SESSIONS) break
      checkpointCaches.delete(oldest)
    }
  }
  checkpointCaches.set(sessionID, cache)
  return cache
}
/** A decoded record's JSON values, each frozen with all it holds. */
const frozen = (value: unknown): void => {
  if (value === null || typeof value !== "object") return
  Object.freeze(value)
  for (const item of Object.values(value)) frozen(item)
}
/** A session's in-process state goes with it: its write journal and its checkpoint cache. */
export const dropWriteJournal = (sessionID: string) => { journals.delete(sessionID); checkpointCaches.delete(sessionID) }
export const dropWriteJournals = () => { journals.clear(); checkpointCaches.clear() }
const record = (sessionID: string, mark: string) => {
  const journal = writeJournal(sessionID)
  if (journal.ids.length >= JOURNAL_CAP) { journal.base += journal.ids.length; journal.ids = [] }
  journal.ids.push(mark)
}

/** A tool part rows convert to a call: identified, named, with an object state. */
type CallablePart = { id: string; name: string; state: Record<string, unknown> }
const callablePart = (part: unknown): CallablePart | undefined =>
  object(part) && part.type === "tool" && typeof part.id === "string" && typeof part.name === "string" && object(part.state) ? part as CallablePart : undefined

// Match v2's conversion of completed rows to provider tool results, while retaining errors too.
// A completed part without `content` is one the archive stored through `withoutToolOutput`:
// its id still leads to the original under `calls/`, but the empty result mapped here is no
// original, so a call is saved from a live row only.
export function rowCalls(row: Row): ArchivedCall[] {
  if (row.type !== "assistant") return []
  const calls: ArchivedCall[] = []
  for (const part of row.content ?? []) {
    const tool = callablePart(part)
    if (!tool) continue
    const state = tool.state
    if (state.status === "completed") {
      const content = Array.isArray(state.content) ? state.content : []
      const single = content.length === 1 ? content[0] : undefined
      const result = content.length === 0 ? { type: "text", value: "" } : object(single) && single.type === "text" && typeof single.text === "string"
        ? { type: "text", value: single.text }
        : { type: "content", value: content }
      calls.push({ id: tool.id, name: tool.name, input: state.input, result })
    } else if (state.status === "error") {
      calls.push({ id: tool.id, name: tool.name, input: state.input, result: { type: "error", value: { error: state.error, content: state.content ?? [] } } })
    }
  }
  return calls
}

/** A copy of the row without the output of its completed tool calls. Their originals under
 *  `calls/` are the only copy anything reads: search documents and every rendered page take
 *  a call's output from there, so the row's own copy was 56 % of all row bytes stored for
 *  nothing. An error keeps its text, a pending part has no output yet. Never the caller's
 *  object: the live row still feeds the handoff transcript. */
function withoutToolOutput(row: Row): Row {
  if (row.type !== "assistant" || !Array.isArray(row.content)) return row
  let content: unknown[] | undefined
  for (const [index, part] of row.content.entries()) {
    const tool = callablePart(part)
    if (!tool || tool.state.status !== "completed" || !Array.isArray(tool.state.content)) continue
    content ??= [...row.content]
    content[index] = { ...tool, state: Object.fromEntries(Object.entries(tool.state).filter(([name]) => name !== "content")) }
  }
  return content ? { ...row, content } : row
}

/** A project-scoped, JSON-only wrapper: records shared by every session of this
 *  project instance. Failure-tolerant by contract — the callers treat these as
 *  advisory and must never let them block a trigger or a cut. */
export function createProjectStore(storage: Storage, projectID: string, report: Reporter = defaultReport) {
  if (!projectID) throw new Error("Missing project ownership")
  const root = `projects/${encodeURIComponent(projectID)}/`
  const thermostatKey = `${root}thermostat`
  const episodesPrefix = `${root}episodes/`
  const revisionKey = `${root}episodes-revision`, counterKey = `${root}episode-counter`
  const graduatedKey = (id: string) => `${episodesPrefix}${id}`
  const get = async <T>(name: string) => decode<T>(await storage.get(name), name)
  const put = async (name: string, value: unknown) => storage.set(name, encode(value))
  // A record that cannot even be decoded is treated as absent: the next write
  // self-heals over it rather than permanently blocking the loop.
  const readModels = async (): Promise<ThermostatModels> => {
    try { return thermostatModels(await get<unknown>(thermostatKey)) }
    catch (error) { report("Unable to read the budget thermostat; using defaults", error); return {} }
  }
  const graduatedRecord = (value: unknown, id: string): GraduatedNote | undefined =>
    object(value) && value.id === id && typeof value.note === "string" && value.note &&
    typeof value.session === "string" && value.session && typeof value.end === "number" && Number.isFinite(value.end) && value.end >= 0
      ? { id, note: value.note, session: value.session, end: value.end } : undefined
  const scanGraduated = async (): Promise<GraduatedNote[]> => {
    const found: GraduatedNote[] = []
    let after: string | undefined
    do {
      const page = await storage.scan({ prefix: episodesPrefix, after, limit: 500 })
      for (const entry of page.entries) {
        if (!entry.key.startsWith(episodesPrefix)) throw new Error("Invalid storage scan entry")
        const id = decodeURIComponent(entry.key.slice(episodesPrefix.length))
        // One undecodable record is skipped, not fatal: the rest of the archive stays readable.
        try {
          const record = graduatedRecord(decode<unknown>(entry.value, entry.key), id)
          if (record) found.push(record)
        } catch { /* unreadable note */ }
      }
      if (page.next !== undefined && page.next === after) throw new Error("Storage scan did not advance")
      after = page.next
    } while (after !== undefined)
    return found
  }
  return {
    graduatedRevision: () => storage.get(revisionKey),
    /** The learned thermostat state per model, dropping corrupt entries. */
    readThermostat: () => readModels(),
    /** Fold one completed cycle into a model's entry and persist it. Returns the
     *  new entry, or undefined when storage failed (reported, never thrown). */
    closeCycle: async (model: string, tokens: number, turns: number, bounds: BudgetBounds, baseline: number): Promise<ThermostatEntry | undefined> => {
      try {
        return await exclusive(thermostatKey, async () => {
          const models = await readModels()
          const entry = closeCycle(models[model], tokens, turns, bounds, baseline)
          await put(thermostatKey, { ...models, [model]: entry })
          return entry
        })
      } catch (error) {
        report(`Unable to record a thermostat cycle for ${model}`, error)
        return undefined
      }
    },
    /** The project's graduated notes, dropping corrupt records. */
    graduatedNotes: async (): Promise<GraduatedNote[]> => {
      try { return await scanGraduated() }
      catch (error) { report("Unable to read graduated notes", error); return [] }
    },
    /** Fetch a single original without scanning or decoding the rest of the project. */
    graduatedNote: async (id: string): Promise<GraduatedNote | undefined> => {
      if (!/^P[1-9]\d*$/.test(id)) return undefined
      try { return graduatedRecord(await get<unknown>(graduatedKey(id)), id) }
      catch (error) { report(`Unable to read graduated note ${id}`, error); return undefined }
    },
    /** Graduate episode notes into the project archive: notes only, deduplicated by
     *  exact text (fork copies), numbered above the highest existing P<n>, kept to
     *  the 200 most recent. Returns how many notes were added; failures are
     *  reported, never thrown. */
    graduate: async (notes: readonly { readonly note: string; readonly end: number }[], session: string): Promise<number> => {
      try {
        return await exclusive(episodesPrefix, async () => {
          const existing = await scanGraduated()
          const texts = new Set(existing.map((one) => one.note))
          const previous = await get<number>(counterKey) ?? 0
          if (!Number.isSafeInteger(previous) || previous < 0) throw new Error("Invalid project episode counter")
          let next = Math.max(previous, existing.reduce((highest, one) => Math.max(highest, Number(/^P(\d+)$/.exec(one.id)?.[1] ?? 0)), 0))
          const kept = [...existing]
          let added = 0
          try {
            for (const item of notes) {
              if (!item.note || texts.has(item.note)) continue
              if (!Number.isSafeInteger(next + 1)) throw new Error("Project episode counter exhausted")
              texts.add(item.note)
              const record: GraduatedNote = { id: `P${++next}`, note: item.note, session, end: item.end }
              // Reserve before writing so even partial failures cannot recycle an ID.
              await put(counterKey, next)
              kept.push(record)
              await put(graduatedKey(record.id), record)
              added++
            }
            for (const old of kept.sort((a, b) => b.end - a.end).slice(GRADUATE_CAP)) await storage.remove(graduatedKey(old.id))
          } finally {
            // Invalidate other instances' caches even after a partially written batch.
            await storage.set(revisionKey, JSON.stringify(next))
          }
          return added
        })
      } catch (error) {
        report("Unable to graduate session notes", error)
        return 0
      }
    },
  }
}

/** A session-scoped, JSON-only wrapper over the verified v2 plugin storage API. */
export function createStore(storage: Storage, sessionID: string, report: Reporter = defaultReport) {
  const root = `sessions/${encodeURIComponent(sessionID)}/`
  const key = (kind: string, id: string) => `${root}${kind}/${encodeURIComponent(id)}`
  const counterKey = `${root}episode-counter`
  const deferredKey = `${root}deferred-compaction`
  const statsKey = `${root}gate-stats`
  const get = async <T>(name: string) => decode<T>(await storage.get(name), name)
  const put = async (name: string, value: unknown) => storage.set(name, encode(value))
  /** An archived original's write: journaled once it has landed, never after a failure. */
  const archive = (kind: "r" | "c" | "s", id: string, text: string) =>
    storage.set(key(kind === "c" ? "calls" : "rows", id), text).then(() => record(sessionID, `${kind} ${id}`))
  const getDeferredCompaction = async (): Promise<DeferredCompaction | undefined> => {
    const value = await get<unknown>(deferredKey)
    if (value === undefined) return undefined
    if (!object(value) || (value.checkpoint !== null && typeof value.checkpoint !== "string") ||
        typeof value.after !== "string" || typeof value.tokens !== "number" || !Number.isFinite(value.tokens) || value.tokens < 0 ||
        typeof value.threshold !== "number" || !Number.isFinite(value.threshold) || value.threshold < 0) {
      throw new Error("Invalid deferred compaction")
    }
    return value as DeferredCompaction
  }
  const saveDeferredCompaction = (value: DeferredCompaction) => put(deferredKey, value)
  const stagedCutKey = `${root}staged-cut`
  const pairs = (value: unknown) => Array.isArray(value) && value.every((pair) => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && typeof pair[1] === "string")
  /** The shape a restore, the judge and the idle backstop read, and nothing deeper: the rest is this
   *  plugin's own write, judged again at the cut that applies it. */
  const stagedCut = (value: unknown): value is StagedCut => {
    if (!object(value) || typeof value.boundary !== "string" || !value.boundary || !object(value.round) ||
        typeof value.round.busy !== "number" || !Number.isFinite(value.round.busy) ||
        (value.round.idle !== undefined && (typeof value.round.idle !== "number" || !Number.isFinite(value.round.idle))) ||
        typeof value.at !== "number" || !Number.isFinite(value.at) || (value.checkpoint !== null && typeof value.checkpoint !== "string")) return false
    const proposal = value.proposal
    if (proposal === undefined) return true
    return object(proposal) && (proposal.checkpoint === null || typeof proposal.checkpoint === "string") && pairs(proposal.evidence) &&
      object(proposal.publication) && typeof proposal.publication.messageID === "string" && typeof proposal.publication.id === "string" &&
      object(proposal.handoff) && object(proposal.handoff.working) && Array.isArray(proposal.handoff.working.next) &&
      Array.isArray(proposal.steps) && typeof proposal.archiveStep === "string"
  }
  /** A record that is not a staging — unreadable, or of another shape — is told apart from a read that
   *  failed: the first is removed by the restore and forgotten, the second is read again. */
  const getStagedCut = async (): Promise<StagedCut | undefined> => {
    const raw = await storage.get(stagedCutKey)
    if (raw === undefined) return undefined
    let value: unknown
    try { if (typeof raw !== "string") throw new Error(); value = JSON.parse(raw) } catch { throw new Error("Invalid staged cut") }
    if (!stagedCut(value)) throw new Error("Invalid staged cut")
    return value as StagedCut
  }
  const saveStagedCut = (value: StagedCut) => put(stagedCutKey, value)
  const clearStagedCut = () => storage.remove(stagedCutKey)
  const getOwner = async (): Promise<SessionOwner | undefined> => {
    const owner = await get<SessionOwner>(`${root}owner`)
    if (owner === undefined) return undefined
    if (!object(owner) || typeof owner.projectID !== "string" || !owner.projectID || !object(owner.location) ||
        typeof owner.location.directory !== "string" || !owner.location.directory || typeof owner.subagent !== "boolean" ||
        (owner.location.workspaceID !== undefined && typeof owner.location.workspaceID !== "string")) throw new Error("Invalid session ownership")
    return owner
  }
  const saveOwner = (owner: SessionOwner) => put(`${root}owner`, owner)
  const backfillKey = `${root}users-backfill`
  /** The user sources of rows archived before checkpoints recorded theirs with
   *  each record: read from the archive once, when a rule needs them, then cached. */
  const getUsersBackfill = async (): Promise<UserSource[] | undefined> => {
    const value = await get<unknown>(backfillKey)
    if (value === undefined) return undefined
    if (!Array.isArray(value) || !value.every((item) => object(item) && typeof item.id === "string" && typeof item.text === "string"))
      throw new Error("Invalid archived user sources")
    return value as UserSource[]
  }
  const saveUsersBackfill = (users: readonly UserSource[]) => put(backfillKey, users)
  /** Count one gate event and return the new totals. Failures are reported, never thrown:
   *  telemetry must not break a trigger. A stored record that no longer matches the
   *  shape — corrupt, or from before a field swap — restarts from zero rather than
   *  poisoning or blocking telemetry; the next count overwrites it well-formed. */
  const countGate = async (field: keyof GateStats): Promise<GateStats | undefined> => {
    try {
      return await exclusive(statsKey, async () => {
        const stored = await get<unknown>(statsKey)
        const stats: GateStats = statsShape(stored) ? stored : { ...ZERO_STATS }
        const next = { ...stats, [field]: stats[field] + 1 }
        await put(statsKey, next)
        return next
      })
    } catch (error) {
      report(`Unable to count gate event "${field}"`, error)
      return undefined
    }
  }
  const getGateStats = async (): Promise<GateStats> => {
    const stored = await get<unknown>(statsKey)
    return statsShape(stored) ? stored : { ...ZERO_STATS }
  }
  const hasInherited = async () => {
    const source = await get<unknown>(`${root}fork`)
    if (source !== undefined && typeof source !== "string") throw new Error("Invalid fork archive marker")
    return source !== undefined
  }

  const getRow = async (id: string): Promise<string | undefined> => {
    const name = key("rows", id), value = await storage.get(name)
    if (value !== undefined && typeof value !== "string") throw new Error(`Invalid archived row: ${name}`)
    return value as string | undefined
  }
  const getCall = async (id: string): Promise<ArchivedCall | undefined> => {
    const value = await get<unknown>(key("calls", id))
    return value === undefined ? undefined : archivedCall(value, id)
  }
  const saveCall = async (call: ArchivedCall): Promise<boolean> => {
    try {
      return await exclusive(key("calls", call.id), async () => {
        // The first complete original wins.
        const existing = await getCall(call.id)
        if (existing === undefined) {
          archivedCall(JSON.parse(encode(call)), call.id)
          await archive("c", call.id, encode(call))
          return true
        }
        if (sameCall(existing, call)) return true
        report(`Conflicting archived tool call id ${call.id}; keeping the first original`)
        return false
      })
    } catch (error) {
      report(`Unable to archive tool call ${call.id}`, error)
      return false
    }
  }
  const archiveRows = async (rows: readonly Row[]): Promise<boolean> => {
    const seen = new Set<string>()
    let complete = true
    for (const row of rows) {
      if (!object(row) || typeof row.id !== "string" || seen.has(row.id)) {
        report("Invalid or duplicate archived row id")
        complete = false
        continue
      }
      seen.add(row.id)
      // Calls first, the row second: a row is stored without its completed tool output only
      // once every one of its calls is in the archive, else whole, so no failed call costs
      // the last copy of an output.
      let whole = false
      try {
        for (const call of rowCalls(row)) if (!await saveCall(call)) { whole = true; complete = false }
      } catch (error) {
        report(`Unable to index calls in row ${row.id}`, error)
        whole = true
      }
      // Under the row's own lock, the one compactRow takes: a strip of an older copy of this
      // id cannot land between its read and this newer archive.
      try {
        await exclusive(key("rows", row.id), () => archive("r", row.id, encode(whole ? row : withoutToolOutput(row))))
      } catch (error) {
        report(`Unable to archive row ${row.id}`, error)
        complete = false
      }
    }
    return complete
  }
  /** Drop the output copies a row archived whole, before 0.35, still carries, once every
   *  one of its calls holds that same output under `calls/`. `raw` is the row as scanned.
   *  Strip-only: a missing, conflicting or unreadable call keeps the row whole, as it kept
   *  it whole when archived. Bad data never throws and never writes; only a storage failure
   *  does, so that a sweep stops at the row and returns to it. A scanned value that is not
   *  text is bad data by that rule, not a failed read: the host hands back the stored record
   *  as written — every row of the largest real archive is a JSON string literal — so a read
   *  that fails throws and never yields another type, and stopping there would hold a whole
   *  session's sweep behind one hand-edited row. */
  const compactRow = async (id: string, raw: unknown): Promise<"stripped" | "clean" | "kept"> => exclusive(key("rows", id), async () => {
    let row: Row
    try {
      if (typeof raw !== "string") return "kept"
      row = JSON.parse(raw) as Row
      if (!object(row) || row.id !== id) return "kept"
    } catch { return "kept" }
    const stripped = withoutToolOutput(row)
    if (stripped === row) return "clean"
    for (const call of rowCalls(row)) {
      // Reads sit outside any catch: a failed one is not bad data. It throws, so the sweep
      // stops at this row and returns to it instead of passing it by.
      if (!holdsOriginal(await storage.get(key("calls", call.id)), call)) return "kept"
    }
    // The lock is per process: another process may have re-archived this id meanwhile.
    if (await storage.get(key("rows", id)) !== raw) return "kept"
    await archive("s", id, encode(stripped))
    return "stripped"
  })
  /** Compact one page of this session's rows in key order, from after `after`. Null once
   *  nothing follows `after`. `aborted` is asked before every row but the first, so a page
   *  always advances: cut short, it reports the last key reached; complete, the first key
   *  beyond the page, or none once nothing follows. It carries no clock: a page begun is a
   *  page finished, whatever else the machine does meanwhile. */
  const sweepRows = async (after: string | undefined, limit: number, aborted?: () => boolean): Promise<{ next?: string; stripped: number } | null> => {
    const base = `${root}rows/`
    const page = await storage.scan({ prefix: base, after, limit })
    if (page.next !== undefined && page.next === after) throw new Error("Storage scan did not advance")
    // A page can come back empty with more behind it: a backend that pages past what it hides,
    // as one that drops expired keys, says so by its cursor. Only a page with neither ends the archive.
    if (page.entries.length === 0 && page.next === undefined) return null
    let cursor = after, stripped = 0
    for (const [index, entry] of page.entries.entries()) {
      if (!entry.key.startsWith(base)) throw new Error("Invalid storage scan entry")
      if (index && aborted?.()) return { next: cursor, stripped }
      cursor = entry.key
      let id: string
      try { id = decodeURIComponent(entry.key.slice(base.length)) } catch { continue } // a key this plugin never wrote
      if (await compactRow(id, entry.value) === "stripped") stripped++
    }
    return { next: page.next, stripped }
  }
  const getPending = (id: string) => get<Pending>(key("pending", id))
  /** `rowIDs` is a staged cut's own span (the planned cut otherwise) and `kept` the tail
   *  it leaves live beside its summary. The same cut prepared twice must name the same
   *  boundary; a record older than kept tails names none, which equals none. */
  const prepareArchive = async (rows: readonly Row[], rowIDs?: readonly string[], kept?: readonly string[]): Promise<Pending> => {
    // An explicit span is the model's own call-time cut: its episode ends there even
    // when newer rows already ride the conversation.
    const planned = planCut(rows)
    const cut = rowIDs ? { ...planned, rowIDs: [...rowIDs] } : planned
    const previous = await getPending(cut.checkpoint)
    if (previous && (previous.parent !== cut.parent || JSON.stringify(previous.rowIDs) !== JSON.stringify(cut.rowIDs) ||
        JSON.stringify(previous.kept ?? []) !== JSON.stringify(kept ?? []))) throw new Error("Compaction boundary changed")
    const pending: Pending = { id: cut.checkpoint, parent: cut.parent, rowIDs: cut.rowIDs, archived: false,
      ...(previous?.episode ? { episode: previous.episode } : {}), ...(kept?.length ? { kept: [...kept] } : {}) }
    await put(key("pending", pending.id), pending)
    // Historical rows keep their content: a legacy row at most loses an output copy its
    // calls hold identically. Re-save only this cut, its kept tail and its completed
    // parent (which was still running when the preceding cut was archived).
    const needed = new Set([...cut.rowIDs, ...(kept ?? []), ...(cut.parent ? [cut.parent] : [])])
    const complete = await archiveRows(rows.filter((row) => needed.has(row.id)))
    if (!complete) return pending
    const archived = { ...pending, archived: true }
    await put(key("pending", pending.id), archived)
    return archived
  }
  /** A record is read from storage once; only one whose id matches is kept. */
  const getCheckpoint = async (id: string) => {
    const cache = checkpointCache(sessionID), cached = cache.use(id)
    if (cached !== undefined && cached.storage === storage) return cached.record
    const name = key("checkpoints", id), raw = await storage.get(name), record = decode<Checkpoint>(raw, name)
    if (record?.id === id) { frozen(record); cache.set(id, { record, chars: (raw as string).length, storage }) }
    return record
  }
  /** The one write to a record. It lands before the cache holds it, and the cache holds the record as stored. */
  const saveCheckpoint = async (checkpoint: Checkpoint) => {
    const name = key("checkpoints", checkpoint.id), text = encode(checkpoint)
    await storage.set(name, text)
    const record = decode<Checkpoint>(text, name) as Checkpoint
    frozen(record)
    checkpointCache(sessionID).set(checkpoint.id, { record, chars: text.length, storage })
  }
  /** Every committed episode's note text and end time, unreadable records skipped:
   *  the graduation input when this session is deleted. */
  const episodeNotes = async (): Promise<{ readonly note: string; readonly end: number }[]> => (await all("checkpoints")).flatMap(({ id, value }) => {
    try {
      const record = decode<Checkpoint>(value, key("checkpoints", id))
      if (!record || record.id !== id || !object(record.episode) || typeof record.episode.summary !== "string") return []
      const { title, body } = episodeNote(record.episode.summary)
      const note = [title, body].filter(Boolean).join("\n")
      if (!note) return []
      const end = record.episode.end
      return [{ note, end: typeof end === "number" && Number.isFinite(end) && end >= 0 ? end : Date.now() }]
    } catch { return [] }
  })
  const chain = async (id: string | null): Promise<Map<string, Checkpoint>> => {
    const result = new Map<string, Checkpoint>()
    while (id !== null) {
      if (result.has(id)) throw new Error("Cyclic checkpoint chain")
      const checkpoint = await getCheckpoint(id)
      if (!checkpoint || checkpoint.id !== id) throw new Error("Missing checkpoint in memory chain")
      result.set(id, checkpoint)
      id = checkpoint.parent
    }
    return result
  }
  const nextEpisode = () => exclusive(counterKey, async () => {
    const previous = await get<unknown>(counterKey) ?? 0
    if (typeof previous !== "number" || !Number.isSafeInteger(previous) || previous < 0 || previous >= Number.MAX_SAFE_INTEGER) throw new Error("Invalid episode counter")
    const next = previous + 1
    await put(counterKey, next)
    return `E${next}`
  })
  /** Record the episode id a cycle reserved, inside its pending record: a native
   *  fallback adopting that checkpoint reuses the id, so the counter never burns
   *  a number on a failed generation and the catalog shows no holes. */
  const pendingEpisode = async (id: string, episode: string) => {
    const stored = await getPending(id)
    if (stored && stored.episode !== episode) await put(key("pending", id), { ...stored, episode })
  }
  type Entry = { id: string; value: unknown }
  /** Every record of a kind, a page at a time in key order, for a caller that consumes a
   *  page before asking for the next. A scan that stalls, runs back or returns a key twice
   *  is refused before its page is handed over, as a collected read refuses it whole: a
   *  build that renders as it reads never renders from such a page. */
  async function* pages(kind: string, handle = ""): AsyncGenerator<Entry[]> {
    const base = `${root}${kind}/`, prefix = `${base}${encodeURIComponent(handle)}`
    let after: string | undefined, top = ""
    do {
      const page = await storage.scan({ prefix, after, limit: 500 })
      if (page.next !== undefined && page.next <= (after ?? "")) throw new Error("Storage scan did not advance")
      const entries: Entry[] = []
      for (const entry of page.entries) {
        if (!entry.key.startsWith(prefix) || entry.key <= top) throw new Error("Invalid storage scan entry")
        top = entry.key
        entries.push({ id: decodeURIComponent(entry.key.slice(base.length)), value: entry.value })
      }
      yield entries
      after = page.next
    } while (after !== undefined)
  }
  const all = async (kind: string, handle = ""): Promise<Entry[]> => {
    const result: Entry[] = []
    for await (const page of pages(kind, handle)) result.push(...page)
    return result
  }
  /** Reconstruct only the checkpoint and tail at a historical fork boundary.
   * Pending cuts retain chronological row IDs, even after compaction or revert. A
   * staged cut's kept tail follows its span and precedes its cut row, as written.
   */
  const forkSnapshot = async (boundary: { readonly messageID: string; readonly type: "before" | "through" }, live: readonly Row[]): Promise<readonly Row[]> => {
    const index = live.findIndex((row) => row.id === boundary.messageID)
    if (index >= 0) return live.slice(0, index + (boundary.type === "through" ? 1 : 0))
    const cuts = (await all("pending")).map(({ id, value }) => {
      const cut = decode<Pending>(value, key("pending", id))
      if (!cut || cut.id !== id || !Array.isArray(cut.rowIDs) || !cut.rowIDs.every((rowID) => typeof rowID === "string") ||
          (cut.parent !== null && typeof cut.parent !== "string") ||
          (cut.kept !== undefined && (!Array.isArray(cut.kept) || !cut.kept.every((rowID) => typeof rowID === "string")))) throw new Error("Invalid archived fork boundary")
      return cut
    })
    const cut = cuts.find((cut) => cut.id === boundary.messageID) ?? cuts.find((cut) => cut.rowIDs.includes(boundary.messageID))
      ?? cuts.find((cut) => cut.kept?.includes(boundary.messageID))
    if (!cut) throw new Error("Fork boundary is unavailable in the parent history and archive")
    const ids = [...(cut.parent ? [cut.parent] : []), ...cut.rowIDs, ...(cut.kept ?? []), cut.id]
    const end = ids.indexOf(boundary.messageID) + (boundary.type === "through" ? 1 : 0)
    const snapshot: Row[] = []
    for (const id of ids.slice(0, end)) {
      const raw = await getRow(id)
      if (raw === undefined) {
        if (id === cut.parent || id === cut.id) {
          // A revert may hide a completed checkpoint before the next cut saves its
          // native row. Recreate only its matching summary from durable records;
          // do not manufacture or store an allegedly original transcript row.
          const record = await getCheckpoint(id)
          if (!record) throw new Error("Missing archived fork checkpoint")
          const summary = record.episode.native ? record.episode.summary : renderHandoff(resolveMemory(id, await chain(id)))
          snapshot.push({ id, type: "compaction", status: "completed", summary })
          continue
        }
        // A missing live-tail row is still copied by OpenCode into the child.
        // Completed episodes already disclose their archive gaps separately.
        continue
      }
      const row = JSON.parse(raw) as Row
      if (row.id !== id) throw new Error("Invalid archived fork row")
      snapshot.push(row)
    }
    return snapshot
  }
  // Forks get fresh row IDs and a new plugin-storage namespace. Match checkpoint
  // summaries against the parent's fork-boundary snapshot, then copy only that branch.
  const inherit = (sourceSessionID: string, rows: readonly Row[], sourceRows: readonly Row[] = rows): Promise<void> => exclusive(`${root}fork`, async () => {
    if (await hasInherited()) return
    if (sourceSessionID === sessionID) throw new Error("Cyclic fork ancestry")
    const source = createStore(storage, sourceSessionID, report)
    const rowIDs = new Set(rows.map((row) => row.id))
    const sourceCheckpoints = sourceRows.filter((row) => row.type === "compaction" && row.status === "completed")
    const aliases = new Map<string, string>()
    let before = sourceCheckpoints.length
    for (const row of rows.filter((row) => row.type === "compaction" && row.status === "completed").reverse()) {
      const index = sourceCheckpoints.findLastIndex((item, index) => index < before &&
        (item.id === row.id || typeof row.summary === "string" && item.summary === row.summary))
      if (index < 0) continue // A pre-existing fork may already have checkpoints of its own.
      aliases.set(sourceCheckpoints[index].id, row.id)
      before = index
    }
    if (sourceCheckpoints.length && !aliases.size) throw new Error("Unable to match inherited checkpoint")
    const tail = sourceRows.findLastIndex((row) => row.type === "compaction" && row.status === "completed") + 1
    for (const row of sourceRows.slice(tail)) rowIDs.add(row.id)
    const checkpoints = new Set<string>()
    let highest = 0
    const collect = (episodes: readonly Episode[]) => {
      for (const episode of episodes) {
        const match = /^E(\d+)$/.exec(episode.id)
        if (!match) throw new Error("Invalid inherited episode ID")
        highest = Math.max(highest, Number(match[1]))
        for (const rowID of episode.rowIDs) rowIDs.add(rowID)
      }
    }
    let active: string | null = [...aliases.keys()][0] ?? null
    while (active !== null) {
      if (checkpoints.has(active)) throw new Error("Cyclic checkpoint chain")
      checkpoints.add(active)
      rowIDs.add(active)
      const record = await source.getCheckpoint(active)
      const boundary = await source.getPending(active)
      const id = aliases.get(active) ?? active
      if (record) {
        collect([record.episode])
        if (!await getCheckpoint(id)) await saveCheckpoint({ ...record, id, parent: record.parent === null ? null : aliases.get(record.parent) ?? record.parent })
      }
      if (boundary) {
        for (const rowID of [...boundary.rowIDs, ...(boundary.kept ?? [])]) rowIDs.add(rowID)
        if (!await getPending(id)) await put(key("pending", id), { ...boundary, id, parent: boundary.parent === null ? null : aliases.get(boundary.parent) ?? boundary.parent })
      }
      active = record ? record.parent : boundary?.parent ?? null
    }
    const calls = new Set<string>()
    for (const row of [...rows, ...sourceRows.slice(tail)]) for (const call of rowCalls(row)) calls.add(call.id)
    for (const id of rowIDs) {
      const raw = await source.getRow(id)
      if (raw === undefined) continue
      if (await getRow(id) === undefined) await archive("r", id, raw)
      for (const call of rowCalls(JSON.parse(raw) as Row)) calls.add(call.id)
    }
    for (const id of calls) {
      const call = await source.getCall(id)
      if (call && !await saveCall(call)) throw new Error(`Unable to inherit tool call ${id}`)
    }
    // Reserve above inherited IDs, including episodes hidden by merges/reverts.
    await exclusive(counterKey, async () => {
      const own = await get<number>(counterKey) ?? 0
      const parent = await get<number>(`sessions/${encodeURIComponent(sourceSessionID)}/episode-counter`) ?? 0
      if (!Number.isSafeInteger(own) || own < 0 || !Number.isSafeInteger(parent) || parent < 0) throw new Error("Invalid episode counter")
      if (!Number.isSafeInteger(highest)) throw new Error("Invalid inherited episode ID")
      await put(counterKey, Math.max(own, parent, highest))
    })
    // Last write is the commit marker; partial imports are safe to retry.
    await put(`${root}fork`, sourceSessionID)
  })
  /** The archived rows a page at a time; one the archive holds unreadable is reported and left out. */
  async function* rowPages(): AsyncGenerator<{ id: string; text: string }[]> {
    for await (const page of pages("rows")) yield page.flatMap(({ id, value }) => {
      if (typeof value !== "string") { report(`Skipping unreadable archived row ${id}`); return [] }
      return [{ id, text: value }]
    })
  }
  /** The archived calls a page at a time, on the same terms. */
  async function* callPages(): AsyncGenerator<ArchivedCall[]> {
    for await (const page of pages("calls")) yield page.flatMap(({ id, value }) => {
      try { return [archivedCall(decode<unknown>(value, key("calls", id)), id)] }
      catch (error) { report(`Skipping unreadable archived call ${id}`, error); return [] }
    })
  }
  const getRows = async (): Promise<{ id: string; text: string }[]> => {
    const rows: { id: string; text: string }[] = []
    for await (const page of rowPages()) rows.push(...page)
    return rows
  }
  /** Prefix resolution needs keys, not decoded payloads. An unreadable original
   *  still participates in ambiguity checks; only fetching it validates its bytes. */
  const matchingIDs = async (handle: string): Promise<string[]> => (await Promise.all([all("calls", handle), all("rows", handle)])).flatMap((entries) => entries.map(({ id }) => id))
  /** Remove every record of a deleted session, including keys written outside this store. */
  const clear = async () => {
    // A prefix scan of the session root replaces any per-kind list: preferences and
    // warnings live under the same root but are not written through this store.
    const keys: string[] = []
    let after: string | undefined
    do {
      const page = await storage.scan({ prefix: root, after, limit: 500 })
      for (const entry of page.entries) {
        if (!entry.key.startsWith(root)) throw new Error("Invalid storage scan entry")
        keys.push(entry.key)
      }
      if (page.next !== undefined && page.next === after) throw new Error("Storage scan did not advance")
      after = page.next
    } while (after !== undefined)
    for (const key of keys) await storage.remove(key)
    dropWriteJournal(sessionID)
  }
  return { getRow, getRows, rowPages, getCall, callPages, matchingIDs, saveCall, archiveRows, compactRow, sweepRows, prepareArchive, getPending, pendingEpisode, getCheckpoint, saveCheckpoint, chain, nextEpisode, episodeNotes, hasInherited, inherit, forkSnapshot, getOwner, saveOwner, getUsersBackfill, saveUsersBackfill, getDeferredCompaction, saveDeferredCompaction, getStagedCut, saveStagedCut, clearStagedCut, countGate, getGateStats, clear }
}
