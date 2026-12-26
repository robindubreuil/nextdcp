import { tokens } from "./tokens.ts"
import { object } from "./guards.ts"
import { droppedEntry, QUEUED, WHY, type DroppedKind } from "./outcome.ts"
import { echoesRule, matchSource, userSources, type SourceRow, type UserSource } from "./user-sources.ts"
import { dice, digit, minus, runsOf, sig, stem } from "./words.ts"

export const DEFAULT_MEMORY_BUDGET = 2_000
export class HandoffError extends Error {}
/** A generated handoff dropped rules nothing standing repeats: the one repair is
 *  spent on proving them, with the generator that proposed them. */
export class LostRules extends HandoffError {}
/** A standing user rule as the next context reads it, with its proof: the user's
 *  own words, pinned to their source, that state it. A rule that merges standing
 *  rules is its own quote, with no message. `replaces` names the standing rules a
 *  main model's edit gathered into this one — kept so a staged edit re-judged at
 *  the cut merges the same way twice. `sources` are the proofs of the rules it
 *  gathered: where they were the user's, the merge is proven there too. */
export type Rule = { readonly rule: string; readonly quote: string; readonly messageID: string; readonly replaces?: readonly string[]; readonly sources?: readonly UserSource[] }
/** What an author sends for one rule: its formulation, the user's words behind it
 *  and the standing rules it gathers. A quote is owed by every rule but a merge
 *  of several or a restatement, which are their own proof. Message ID and sources
 *  ride only on a stored rule's way back through validation; the validator
 *  resolves sources itself and never takes the author's. */
export type RuleInput = { readonly rule: string; readonly quote?: string; readonly replaces?: readonly string[]; readonly messageID?: string; readonly sources?: readonly UserSource[] }
export type Replacement = { readonly by: string; readonly old: string }
/** An entry that only re-sent a standing rule: the author's wording, and the rule
 *  that stands for it. `reworded` marks one that swapped words on the rule's own
 *  proof: a new rule may hide in the wording, so its report names the way out. */
export type Resent = { readonly rule: string; readonly standing: string; readonly reworded?: true }
/** Re-sent entries as one sentence fragment: each wording sent, against the rule
 *  that already stands for it. A rewording adds the way out — the user's words of
 *  the new rule, which alone make it stand; a cut-down loses nothing and needs none.
 *  One sent back verbatim is not named: what was not admitted says it. */
export const resentNote = (resent: readonly Resent[]): string => resent
  .filter((item) => foldKey(item.rule) !== foldKey(item.standing))
  .map((item) => item.reworded ? `"${item.rule}" re-sends "${item.standing}" (same proof, near wording); quote the user's words of the new rule to make it stand` : `"${item.rule}" → "${item.standing}"`)
  .join("; ")
/** A rule inherited from a record written before formulations existed is its own
 *  quote: its text is the user's pinned words. */
export const asRule = (item: string | Partial<Rule>): Rule => {
  if (typeof item === "string") return { rule: item, quote: item, messageID: "" }
  const rule = String(item.rule)
  return { rule, quote: typeof item.quote === "string" ? item.quote : rule, messageID: typeof item.messageID === "string" ? item.messageID : "",
    ...(item.replaces?.length ? { replaces: item.replaces } : {}), ...(item.sources?.length ? { sources: item.sources } : {}) }
}
/** One lane toward the objective — a work stream, a phase, a queued request:
 *  its name, where it stands, what makes it done and, once it is, what verified
 *  that. `doneWhen` is the commitment, written when the lane opens; `evidence`
 *  is the receipt, so that done reads as a claim about verification. */
export type Lane = { readonly lane: string; readonly status: "pending" | "active" | "done"; readonly doneWhen?: string; readonly evidence?: string }
/** The lanes of a working state, old records included: one written before lanes
 *  existed has none. */
export const lanesOf = (working: WorkingMemory | undefined): readonly Lane[] => working?.lanes ?? []
/** A lane as the next context reads it: its status and name, then what makes it
 *  done while it is open and what verified it once it is. */
export const laneLine = (lane: Lane): string => `${lane.status}: ${lane.lane}` +
  (lane.status === "done" ? (lane.evidence ? ` — evidence: ${lane.evidence}` : "") : (lane.doneWhen ? ` — done when: ${lane.doneWhen}` : ""))
export type WorkingMemory = {
  readonly objective: string
  /** The user's language when it is not English: the main model's, like the
   *  objective. Every other word of the state is English whatever the user writes. */
  readonly replyLanguage?: string
  readonly lanes?: readonly Lane[]
  readonly constraints: readonly Rule[]
  readonly state: readonly string[]
  readonly next: readonly string[]
  readonly references: readonly { readonly id: string; readonly why: string }[]
  /** State items too long for the ceiling, moved verbatim to a file: the pointer the
   *  next context reads. The tool's own — an author never sends it — and carried from
   *  the base like the references. */
  readonly spilled?: Spilled
}
/** One batch of state items moved to a session's spill file: when it was written and
 *  a gist per item. `at` names the batch and is its heading in the file. */
export type SpillBatch = { readonly at: string; readonly gists: readonly string[] }
/** The batches the state still points to, the latest SPILL_KEPT. */
export type Spilled = { readonly file: string; readonly batches: readonly SpillBatch[] }
export const SPILL_KEPT = 3
/** What makes two batches one: the minute and the gists, as the state's line reads them. */
export const batchKey = (batch: SpillBatch): string => `${batch.at}|${batch.gists.join("\u0001")}`
export type Retirement = { readonly constraint: string; readonly messageID: string; readonly quote: string }
/** The state a handoff continues, in a checkpoint record's shape: its structured
 *  working state, or only the standing rules that survived a native checkpoint.
 *  The memory resolved at a cut is passed as is — a bare working state would
 *  read as constraints alone. `retired` are the rules retired before this
 *  handoff, from anywhere up the chain: one stands again only on the user's
 *  words newer than its withdrawal. */
export type HandoffBase = { readonly working?: WorkingMemory; readonly constraints?: readonly (string | Rule)[]; readonly retired?: readonly Retirement[] }
export type Handoff = {
  readonly archive: string
  readonly working: WorkingMemory
  /** Every rule retired at this cut: those retired before the handoff that it did
   *  not restore, then its own. A record carries the list even when a restore left
   *  it empty, so the rule cannot rise again from an older record's list. */
  readonly retiredConstraints: readonly Retirement[]
  /** Standing rules this handoff gathered into the rules that replace them. */
  readonly replaced: readonly Replacement[]
  /** Entries that only re-sent standing rules, reworded or not: what the author
   *  sent, and the rule that already stands for it. Absent when nothing was. */
  readonly resent?: readonly Resent[]
  /** Rules retired earlier that this handoff restored on the user's newer words. */
  readonly restored?: readonly string[]
  /** A generated handoff's objective, or reply language, when a standing one was kept instead: said
   *  at the cut, for the main model to stage when the user changed the goal. */
  readonly proposed?: { readonly objective?: string; readonly replyLanguage?: string }
  /** Sent lane names that matched a standing lane loosely: what was sent and the
   *  lane it joined — kept under generation as the standing name, an edit's own. */
  readonly merged?: readonly (readonly [string, string])[]
  /** Entries the author sent that were not admitted. An unprovable rule, a
   *  retirement without its proof, an unknown reference or an unreadable lane is
   *  dropped and named here; it never fails the handoff. An edit's unknown key that says
   *  nothing is one too, of the kind `key`. */
  readonly refused: readonly Refused[]
  /** Keys read as their fields: what was sent, and the field it is — a lane entry's by its
   *  place; an edit's archive, its literal `\n` as line breaks. Absent when nothing was. */
  readonly readAs?: readonly ReadAs[]
  /** The archive note is not in English. The rest of the handoff stands: a
   *  main-authored edit is refused for it, a generated one loses only its note. */
  readonly noteDrift?: true
  /** Working fields the handoff sent that are not in English prose, by name. Kept
   *  as sent and named at the cut; a main-authored edit is refused for them. */
  readonly proseDrift?: readonly string[]
}
export type ReadAs = readonly [sent: string, field: string]
export type Refused = { readonly kind: DroppedKind; readonly value: string; readonly reason: string
  /** The entry quotes the prompt whose admission this cut precedes: the user's own
   *  words, but no row of this cut, so no proof yet. Dropped like any refusal, with
   *  nothing to alarm: the next cut holds that message as a row and proves it. */
  readonly queued?: true
  /** A proposed rule no user message proves and no standing rule repeats: dropped, a user
   *  instruction may be going out of the working state. The compactor's one repair is spent
   *  on proving it; a re-send or a refused gather loses nothing and is not flagged. */
  readonly lost?: true }
/** The report as one sentence fragment: each dropped entry, and why. */
export const refusedNote = (refused: readonly Refused[]): string =>
  refused.map((item) => droppedEntry(item.kind, item.value, item.reason)).join("; ")
/** The reads as one note's body: each key as the field it was read as. */
export const readAsNote = (readAs: readonly ReadAs[]): string => readAs.map(([sent, field]) => `${sent} as ${field}`).join("; ")
/** The handoff that stands, told what the cut's other attempts dropped: a rule flagged
 *  lost, or a retirement without proof, stays refused unless the standing handoff settled
 *  that entry — admits a rule of its wording, or retired the rule. Nothing else an earlier
 *  attempt refused loses anything, and what the standing handoff refused it already names. */
export const withRefusalsOf = (handoff: Handoff, others: readonly Handoff[]): Handoff => {
  const stood = wordingsOf(handoff.working.constraints), gone = new Set(handoff.retiredConstraints.map((one) => one.constraint))
  const named = new Set(handoff.refused.map((item) => `${item.kind} ${item.value}`)), added: Refused[] = []
  for (const item of others.flatMap((one) => one.refused)) {
    const key = `${item.kind} ${item.value}`
    if (named.has(key) || item.queued || !(item.lost || item.kind === "retirement")) continue
    if (item.kind === "constraint" ? echoesRule(item.value, stood) : gone.has(item.value)) continue
    named.add(key)
    added.push(item)
  }
  return added.length ? { ...handoff, refused: [...handoff.refused, ...added] } : handoff
}
/** Why an entry quoting the prompt being admitted is dropped: that message is no
 *  row of this cut. Nothing alarms — the next cut holds it as a row. */
export { QUEUED }
/** Whether a quote the cut's rows do not hold is in the prompt whose admission this
 *  cut precedes: `admitting`, one source with no row of its own. The user's own
 *  words, yet no proof here, so what quotes them is dropped without alarm, for the
 *  next cut to prove. As in the corpus, a quote that echoes a standing rule's
 *  wording counts only where the user wrote exactly that. */
const inQueued = (admitting: readonly UserSource[], quote: string, echoes: boolean): boolean => !!matchSource(admitting, quote, undefined, !echoes)
/** How the validator refuses a handoff's schema. An authored edit hears its own wording
 *  (checkpoint.ts): an author edits a checkpoint, never a handoff. */
export const HANDOFF_SCHEMA = "Handoff has an invalid handoff schema: "
/** The one field a first seed cannot carry. Bare to the compactor, which retries itself; the
 *  author's refusal appends its repair (checkpoint.ts). */
export const OBJECTIVE_REQUIRED = "working.objective is required because no prior working state can supply it"
/** The language refusal, named: carried verbatim into a main model's answer. */
export const LANGUAGE_FAILURE = "Write the note and the working state in English; quotes stay verbatim — put a term that is not English in backticks"
/** The refusal for what drifted: the note, the working fields sent, or both. */
export const languageFailure = (note: boolean, fields: readonly string[]): string =>
  `${LANGUAGE_FAILURE} (not in English: ${[...(note ? ["the note"] : []), ...fields].join(", ")})`
/** Why a quote that copies a rule's wording is refused: it is the author's
 *  memory of the rule, not the user's words, so it proves nothing. */
const ECHO = "it repeats a standing rule's wording — quote the user's own words"
/** Whether a handoff asks for the archive before its verdict stands: a rule it
 *  could not prove. A waiting rule asks for nothing: the message it quotes is
 *  no row, so the archive cannot hold it. */
export const needsArchive = (handoff: Handoff): boolean => handoff.refused.some((item) => item.kind === "constraint" && !item.queued)
/** Whether a handoff's note, or prose it sent, is not in English. */
export const drifting = (handoff: Handoff): boolean => handoff.noteDrift === true || !!handoff.proseDrift?.length
/** A main model's edit, or a staged one re-judged at the cut, is refused for a
 *  note or prose not in English: its author is in the loop and can write it
 *  again. The compactor loop never sees this refusal — it repairs, then salvages. */
export const anchored = (handoff: Handoff): Handoff => {
  if (drifting(handoff)) throw new HandoffError(languageFailure(handoff.noteDrift === true, handoff.proseDrift ?? []))
  return handoff
}
const text = (value: unknown): value is string => typeof value === "string" && !!value.trim()
const list = (value: unknown): value is string[] => Array.isArray(value) && value.every(text)
const keys = (value: Record<string, unknown>, expected: readonly string[]) => Object.keys(value).every((key) => expected.includes(key))
const source = (value: unknown): value is UserSource => object(value) && keys(value, ["id", "text"]) && text(value.id) && text(value.text)
/** The keys an entry may not hold, named; undefined when it holds none. */
const stray = (value: Record<string, unknown>, allowed: readonly string[]): string | undefined => {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key))
  return unknown.length ? `unknown ${unknown.join(", ")}` : undefined
}
export const RULE_KEYS = ["rule", "quote", "replaces", "messageID", "sources"] as const
const RULE_SHAPE = "{rule, quote?, replaces?, messageID?, sources?}"
/** One entry as an author sends it — a quote alone, or a formulated rule with the user's words
 *  behind it and the standing rules it gathers — and its defect, named key by key: a list
 *  that fails names the entry's place (fieldProblems), never the whole list. */
const ruleProblem = (value: unknown): string | undefined => {
  if (text(value)) return undefined
  if (!object(value)) return `must be a rule ${RULE_SHAPE} or a user quote`
  const { rule, quote, replaces, messageID, sources } = value
  return stray(value, RULE_KEYS) ?? (!text(rule) ? "rule must be text" : quote !== undefined && !text(quote) ? "quote must be text"
    : replaces !== undefined && !list(replaces) ? "replaces must be a string list" : messageID !== undefined && typeof messageID !== "string" ? "messageID must be text"
    : sources !== undefined && !(Array.isArray(sources) && sources.every(source)) ? "sources must be a list of {id, text}" : undefined)
}
export const REF_KEYS = ["id", "why"] as const
const refProblem = (value: unknown): string | undefined => !object(value) ? "must be {id, why}"
  : stray(value, REF_KEYS) ?? (!text(value.id) ? "id must be text" : !text(value.why) ? "why must be text" : undefined)

const validField = {
  objective: (value: unknown): value is string => text(value),
  // Blank clears the reply language, so any string is its shape.
  replyLanguage: (value: unknown): value is string => typeof value === "string",
  constraints: (value: unknown): value is (string | RuleInput)[] => Array.isArray(value) && value.every((item) => ruleProblem(item) === undefined),
  // Only a lanes field that is no list fails the handoff; each lane is admitted on its own.
  lanes: (value: unknown): value is unknown[] => Array.isArray(value),
  state: (value: unknown): value is string[] => list(value),
  next: (value: unknown): value is string[] => list(value),
  references: (value: unknown): value is WorkingMemory["references"] => Array.isArray(value) && value.every((ref) => refProblem(ref) === undefined),
  spilled: (value: unknown): value is Spilled => object(value) && keys(value, ["file", "batches"]) && text(value.file) && Array.isArray(value.batches) &&
    value.batches.length <= SPILL_KEPT && value.batches.every((batch) => object(batch) && keys(batch, ["at", "gists"]) && text(batch.at) && list(batch.gists)),
} as const

/** Every field a working state can hold. A reader shows these and no others:
 *  one stored beyond them was written by another build, and is named, not skipped silently. */
export const WORKING_FIELDS: readonly string[] = Object.keys(validField)
/** The author's name for the rules field, and the one it aliases — the stored
 *  record's. A verb-named sibling of `retire`, it says what the field takes; a
 *  field named like the summary's list of kept rules reads as that list's
 *  current value, and was copied back — the first checkpoint after a cut above all. */
export const RULES_FIELD = "addRules", RULES_FIELD_ALIAS = "constraints"
/** The fields an author sends: every one but `spilled`, the tool's own, which the base carries;
 *  the rules under the name that says what they take. */
const AUTHOR_FIELDS: readonly string[] = WORKING_FIELDS.flatMap((key) => key === "spilled" ? [] : key === RULES_FIELD_ALIAS ? [RULES_FIELD] : [key])
/** The fields as a refusal lists them: the rules' alias beside their name. */
const fieldsTaken = AUTHOR_FIELDS.map((key) => key === RULES_FIELD ? `${key} (alias ${RULES_FIELD_ALIAS})` : key).join(", ")
/** The lanes an entry may hold, beside its place in a refusal. */
export const LANE_KEYS = ["lane", "status", "doneWhen", "evidence"] as const

/** Per-field shape failures, named: the offending key and its accepted shape; a list's first
 *  bad entry by its place and its own defect; an unknown key, and the fields working takes.
 *  The rules field is named as its author wrote it (`rulesName`, from readRules). */
const fieldProblems = (fields: Record<string, unknown>, rulesName: (at?: number) => string): string[] => {
  // Keyed by the shared list: a field admitted without a message here fails the typecheck, not a handoff as "unknown".
  const shape: Record<keyof typeof validField, string> = { objective: "must be text", replyLanguage: "must be text", lanes: "must be a list of lanes {lane, status: pending|active|done, doneWhen?, evidence?} or of lane names",
    constraints: `must be a list of rules ${RULE_SHAPE} or user quotes`, state: "must be a string list",
    next: "must be a string list", references: "must be a list of {id, why} pairs", spilled: "must be {file, batches: [{at, gists}]}" }
  const entries: Readonly<Record<string, ((item: unknown) => string | undefined) | undefined>> = { constraints: ruleProblem, references: refProblem }
  // A field as its author named it: the rules field under the name it was sent as, an entry by its own place.
  const said = (key: string, at = -1): string => key === RULES_FIELD_ALIAS ? rulesName(at) : at >= 0 ? `${key}[${at}]` : key
  const sent = Object.keys(fields), unknown = sent.filter((key) => !(key in shape))
  const problems = sent.filter((key) => key in shape).flatMap((key) => {
    if (validField[key as keyof typeof validField](fields[key])) return []
    const items = fields[key], defect = entries[key], whole = `${said(key)} ${shape[key as keyof typeof shape]}`
    if (!defect || !Array.isArray(items)) return [whole]
    const at = items.findIndex((item) => defect(item) !== undefined)
    return [at >= 0 ? `${said(key, at)}: ${defect(items[at]!)}` : whole]
  })
  if (unknown.length) problems.push(`unknown field${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")}; working takes ${fieldsTaken}`)
  return problems
}

/** The rules field under the author's two names, read wherever the author's shape is
 *  parsed — an edit and the compactor's return alike. Sent together they are one
 *  list, the alias first: a rule copied from the summary is then judged a re-send,
 *  and what follows still admits. A rules field that is no list takes the other's
 *  place, so the shape error fires under the name its author wrote. `rulesName(at)`
 *  is how a failure names the field — its author's name, an entry's by its own
 *  place in the list its author sent. */
const readRules = (fields: Record<string, unknown>): { readonly fields: Record<string, unknown>; readonly rulesName: (at?: number) => string } => {
  const { [RULES_FIELD]: added, ...rest } = fields, own = rest[RULES_FIELD_ALIAS]
  const lists = [own, added], bad = lists.find((list) => list !== undefined && !Array.isArray(list))
  const first = Array.isArray(own) ? own.length : 0
  const rulesName = (at = -1): string => bad !== undefined ? (bad === own ? RULES_FIELD_ALIAS : RULES_FIELD)
    : at >= 0 && at < first ? `${RULES_FIELD_ALIAS}[${at}]` : at >= 0 ? `${RULES_FIELD}[${at - first}]` : RULES_FIELD_ALIAS
  if (own === undefined && added === undefined) return { fields: rest, rulesName }
  return { fields: { ...rest, [RULES_FIELD_ALIAS]: bad !== undefined ? bad : lists.flatMap((list) => Array.isArray(list) ? list : []) }, rulesName }
}
/** A root key that is a working field under either of the rules field's names. */
export const isAuthorField = (key: string): boolean => key === RULES_FIELD_ALIAS || AUTHOR_FIELDS.includes(key)

/** A lane's status as an author sends it: read past case, separators and the
 *  vocabulary every other plan tool trained into models (completed, in_progress).
 *  One no table knows — another language's word above all — is pending, the
 *  safer error: a done lane shown open costs a re-check, an open lane shown done
 *  skips work. */
const STATUSES: Readonly<Record<string, Lane["status"]>> = { pending: "pending", todo: "pending", planned: "pending", queued: "pending",
  active: "active", current: "active", inprogress: "active", done: "done", complete: "done", completed: "done", finished: "done" }
const statusOf = (value: unknown): Lane["status"] => STATUSES[String(value ?? "").toLowerCase().replace(/[\s_-]+/g, "")] ?? "pending"

/** What a near miss is read against: the keys one level takes, and whether a value is the key's
 *  own shape. A list is read only whole and said: an empty one is an omitted field. */
type Checks = Readonly<Record<string, (value: unknown) => boolean>>
export const says = (value: unknown): boolean => value != null && !(typeof value === "string" && !value.trim()) && !(Array.isArray(value) && !value.length)
const filled = (value: unknown): value is unknown[] => Array.isArray(value) && value.length > 0
const rulesOf = (value: unknown): boolean => filled(value) && value.every((item) => ruleProblem(item) === undefined)
/** An edit's root, a compactor's shell, the working object, a lane entry. */
export const ROOT_CHECKS: Checks = { archive: text, working: object, retire: filled }
const SHELL_CHECKS: Checks = { archive: text, working: object, retiredConstraints: filled }
const WORKING_CHECKS: Checks = { objective: text, replyLanguage: (value) => typeof value === "string", lanes: filled, addRules: rulesOf, constraints: rulesOf,
  state: (value) => list(value) && value.length > 0, next: (value) => list(value) && value.length > 0,
  references: (value) => filled(value) && value.every((ref) => refProblem(ref) === undefined) }
const LANE_CHECKS: Checks = { lane: text, status: (value) => text(value) && STATUSES[value.trim().toLowerCase().replace(/[\s_-]+/g, "")] !== undefined, doneWhen: text, evidence: text }

/** The edit distance between two short keys, when `max` covers it. */
const edits = (one: string, other: string, max: number): number | undefined => {
  if (Math.abs(one.length - other.length) > max) return undefined
  let row: number[] = Array.from({ length: other.length + 1 }, (_, at) => at)
  for (let a = 1; a <= one.length; a++) {
    const next = [a]
    for (let b = 1; b <= other.length; b++) next[b] = Math.min(row[b]! + 1, next[b - 1]! + 1, row[b - 1]! + (one[a - 1] === other[b - 1] ? 0 : 1))
    row = next
  }
  return row[other.length]! <= max ? row[other.length]! : undefined
}

/** The keys of one level as their fields. A key no table knows is read as the key it names,
 *  the same past case and blank space; or as the one near it, two edits at most with the next
 *  strictly farther. Only when that key is absent — one read to a field — and the value says
 *  something in the key's own shape: a read never moves a blank, an empty list or a shape the
 *  refusal would name. A near miss is never read into a key `caseOnly` names (`lane`, which
 *  `done` and `name` sit near), nor as a key the sent one names with an `s` added (`lane` is
 *  not `lanes`). What stays unread is the refusal's to name. The same object when nothing read. */
export const readNear = (fields: Record<string, unknown>, checks: Checks, place = "", caseOnly: readonly string[] = []):
  { readonly fields: Record<string, unknown>; readonly readAs?: readonly ReadAs[] } => {
  const fold = (key: string): string => key.trim().toLowerCase(), known = Object.keys(checks)
  const read: Record<string, unknown> = {}, readAs: ReadAs[] = []
  for (const [key, value] of Object.entries(fields)) {
    // The keys still free: not sent as themselves, not read into already.
    const free = known.filter((one) => !(one in fields) && !(one in read)), name = fold(key)
    const same = free.find((one) => fold(one) === name)
    const near = same ? [] : free.filter((one) => !caseOnly.includes(one) && `${name}s` !== fold(one))
      .flatMap((one) => { const at = edits(name, fold(one), 2); return at === undefined ? [] : [{ one, at }] })
      .sort((x, y) => x.at - y.at)
    const first = same ?? (near[1]?.at === near[0]?.at ? undefined : near[0]?.one)
    if (known.includes(key) || first === undefined || !says(value) || !checks[first](value)) { read[key] = value; continue }
    read[first] = value
    readAs.push([place + key, first])
  }
  return readAs.length ? { fields: read, readAs } : { fields }
}

/** A key near a lane entry's key, read as it; a bare name is a lane already. */
const laneNear = (item: unknown, at: number) => object(item) ? readNear(item, LANE_CHECKS, `lanes[${at}].`, ["lane"]) : undefined

/** One lane as its author sent it, admitted on its own: a bare string is a lane
 *  merely listed; anything without a readable name is refused and named, never
 *  fatal to the rest of the handoff. */
const laneOf = (item: unknown, refused: Refused[]): Lane | undefined => {
  if (text(item)) return { lane: item.trim(), status: "pending" }
  if (!object(item) || !text(item.lane)) {
    refused.push({ kind: "lane", value: JSON.stringify(item) ?? String(item), reason: WHY.laneUnnamed })
    return undefined
  }
  const clause = (value: unknown) => (text(value) ? value.trim() : undefined), doneWhen = clause(item.doneWhen), evidence = clause(item.evidence)
  return { lane: item.lane.trim(), status: statusOf(item.status), ...(doneWhen ? { doneWhen } : {}), ...(evidence ? { evidence } : {}) }
}

/** Two lane names are one lane when their significant words say so: the same
 *  wording; the shorter's words — two at least — all inside the longer's; or a
 *  run of three or more that ends both names, for an English task name puts its
 *  target last. A one-word name matches only exactly. */
export const sameLane = (one: string, other: string): boolean => {
  if (wording(one) === wording(other)) return true
  const a = sig(one), b = sig(other), [short, long] = a.length <= b.length ? [a, b] : [b, a]
  if (short.length >= 2 && !minus(short, long).length) return true
  let run = 0
  while (run < a.length && run < b.length && a[a.length - 1 - run] === b[b.length - 1 - run]) run++
  return run >= 3
}

/** The lanes a handoff leaves, by author. A sent entry joins the lane it names —
 *  exactly, or loosely and unambiguously (`sameLane`) — and inherits from it its
 *  doneWhen until done and its evidence once done; under generation it also keeps
 *  the name the lane was opened with. Such an entry is one lane under generation
 *  and two under a main-authored edit, which may split a lane and whose spelling
 *  stands; a generated handoff cannot reopen a done lane, so a loose match to one
 *  is a new lane. Every loose match is reported. An edit replaces the list as
 *  every list does; a generated handoff, stateless and writing under a budget,
 *  only moves lanes between statuses: one it names is updated or added, an open
 *  one it does not name is kept, a done one it does not name is pruned. */
const settleLanes = (sent: readonly unknown[] | undefined, prior: readonly Lane[], replace: boolean, refused: Refused[]):
  { readonly lanes: readonly Lane[]; readonly merged: [string, string][] } => {
  if (sent === undefined) return { lanes: prior, merged: [] }
  const merged: [string, string][] = [], settled: Lane[] = [], fresh: Lane[] = [], joined = new Map<number, Lane>()
  const open = prior.filter((lane) => lane.status !== "done")
  /** The one lane among `among` that a name matches loosely, as its place in `prior`; none or two is no match. */
  const oneOf = (name: string, among: readonly Lane[]) => { const hits = among.filter((lane) => sameLane(name, lane.lane)); return hits.length === 1 ? prior.indexOf(hits[0]) : -1 }
  for (const [at, item] of sent.entries()) {
    // An edit is refused for an entry's stray key, named by its place: what it meant to say is
    // lost on admission. Under generation every entry is admitted on its own, as ever.
    if (replace && object(item)) {
      const unknown = stray(item, LANE_KEYS)
      if (unknown) throw new HandoffError(`${HANDOFF_SCHEMA}working.lanes[${at}]: ${unknown}; expect ${LANE_KEYS.join(", ")}`)
      // Its status is said, by name: the schema no longer has the host ask for it, so an edit
      // that leaves it out, or sends one no table knows, is refused here, never read as pending —
      // a bare name is a lane merely listed; an entry is a lane judged.
      const status = item.status, known = text(status) && STATUSES[status.trim().toLowerCase().replace(/[\s_-]+/g, "")] !== undefined
      if (!known) throw new HandoffError(`${HANDOFF_SCHEMA}working.lanes[${at}]: ${status === undefined ? "status is missing" : `status ${JSON.stringify(status)} is no status`}; expect pending, active or done`)
    }
    const lane = laneOf(item, refused)
    if (!lane) continue
    // Under generation a loosely repeated entry is one lane sent twice; an edit may split a lane.
    if (settled.some((other) => wording(other.lane) === wording(lane.lane)) || (!replace && settled.some((other) => sameLane(lane.lane, other.lane)))) {
      refused.push({ kind: "lane", value: lane.lane, reason: WHY.laneTwice }); continue
    }
    const wasAt = prior.findIndex((other) => wording(other.lane) === wording(lane.lane)), looseAt = wasAt >= 0 ? wasAt : oneOf(lane.lane, replace ? prior : open)
    const was = looseAt < 0 ? undefined : prior[looseAt], name = !replace && was ? was.lane : lane.lane
    if (was && wasAt < 0) merged.push([lane.lane, was.lane])
    const kept = lane.status === "done" ? lane.evidence ?? was?.evidence : lane.doneWhen ?? was?.doneWhen
    const updated: Lane = lane.status === "done"
      ? (kept ? { lane: name, status: "done", evidence: kept } : { lane: name, status: "done" })
      : (kept ? { lane: name, status: lane.status, doneWhen: kept } : { lane: name, status: lane.status })
    settled.push(updated)
    // A new lane carries only what its status reads, like a joined one.
    if (was) joined.set(looseAt, updated); else fresh.push(updated)
  }
  if (replace) return { lanes: settled, merged }
  return { lanes: [...prior.flatMap((lane, at) => joined.has(at) ? [joined.get(at)!] : lane.status === "done" ? [] : [lane]), ...fresh], merged }
}

/** The objective's wording, past what no rewording is: case, spacing and a
 *  closing mark. */
const flat = (value: string) => value.trim().replace(/\s+/g, " ").replace(/[.!。！？?]+$/u, "")
export const wording = (value: string) => flat(value).toLowerCase()

/** A word of a flat wording, compared as it is written: a comma or a closing mark that came to
 *  sit on it is no rewording of it. */
const WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{M}_]*/gu
const wordsOf = (text: string) => [...text.matchAll(WORD)].map((match) => {
  const start = match.index ?? 0
  return { key: match[0].toLowerCase(), start, end: start + match[0].length }
})
/** A reworded objective's change, for whoever reads `Objective reworded` with the new wording at
 *  hand — the author just sent it, the next context reads it as the state's first line (DESIGN.md,
 *  "A near reword is an edit script"). Near: the words' runs, left to right, each quoted from its
 *  first word to its last as it lies — `edits: "old" → "new"; lost "…"; gained "…"`. Far — a
 *  script that would print longer than the old wording whole: `was: "…"`. A wording that differs
 *  in a mark alone has no run, and then too the old wording is printed. */
export function rewordOf(before: string, after: string): string {
  const was = `was: "${before}"`
  const one = flat(before), other = flat(after), a = wordsOf(one), b = wordsOf(other)
  const quote = (text: string, words: typeof a, [from, to]: readonly [number, number]) => to > from ? text.slice(words[from].start, words[to - 1].end) : ""
  const runs = runsOf(a, b, (x, y) => x.key === y.key)
  let plain = true
  const script = runs.map(({ lost, gained }) => {
    const out = quote(one, a, lost), into = quote(other, b, gained)
    // A straight quote inside a hunk would end its quotation early and let a fragment read as the whole wording.
    if (out.includes('"') || into.includes('"')) plain = false
    return out && into ? `"${out}" → "${into}"` : out ? `lost "${out}"` : `gained "${into}"`
  }).join("; ")
  const edits = `edits: ${script}`
  return plain && runs.length && edits.length < was.length ? edits : was
}

/** What a handoff did to the objective and the lanes — said once, in a main
 *  author's result and in the cut's note, as what was dropped is: the
 *  objective's wording changed; open lanes left the plan, which only a
 *  main-authored edit can make happen; a lane was marked done without what
 *  verified it. Lanes are compared as they merge (`sameLane`): a respelling
 *  leaves none behind. */
export function laneFindings(before: WorkingMemory | undefined, after: WorkingMemory): string[] {
  const was = lanesOf(before), now = lanesOf(after), findings: string[] = []
  if (before && wording(before.objective) !== wording(after.objective)) {
    const open = now.filter((lane) => lane.status !== "done").length
    findings.push(`Objective reworded — ${rewordOf(before.objective, after.objective)}.` + (open ? ` Its ${open} open lane${open === 1 ? " was" : "s were"} kept.` : ""))
  }
  const left = was.filter((lane) => lane.status !== "done" && !now.some((one) => sameLane(lane.lane, one.lane)))
  if (left.length) findings.push(`Open lanes that left the plan: ${left.map((lane) => lane.lane).join("; ")}.`)
  const unproven = now.filter((lane) => lane.status === "done" && !lane.evidence && !was.some((one) => one.status === "done" && sameLane(lane.lane, one.lane)))
  if (unproven.length) findings.push(`Marked done without evidence: ${unproven.map((lane) => lane.lane).join("; ")}.`)
  return findings
}

/** The state no next step continues from, told where it can be fixed — a main
 *  author's result, the cut's note — and never as a standing line in the state
 *  itself, which is a snapshot at the last cut: open lanes and no active one,
 *  or an active one and no step listed. A lane that waits is no defect to name
 *  twice: the sentence says what is missing, the author says why. */
export function laneBoundary(working: WorkingMemory): string {
  const lanes = lanesOf(working), open = lanes.filter((lane) => lane.status !== "done").length
  if (!open) return ""
  if (!lanes.some((lane) => lane.status === "active")) return `no lane is active while ${open} lane${open === 1 ? "" : "s"} ${open === 1 ? "remains" : "remain"} open`
  return working.next.length ? "" : "an active lane lists no next step"
}

/** Only the author's explicit Title line names an episode — `Title` or `标题`,
 *  either colon; what follows is the body, the author's conclusions. */
export function episodeNote(summary: string): { readonly title?: string; readonly body: string } {
  const match = /^(?:Title|标题)[:：][\t ]*([^\r\n]+?)[\t ]*(?:\r?\n|$)/.exec(summary)
  return match ? { title: match[1], body: summary.slice(match[0].length).replace(/^\r?\n/, "") } : { body: summary }
}

/** A title stays a label: one line, or the first sentence of a long one, capped at a word boundary. */
const TITLE_MAX = 100
export const titleOf = (value: string): string => {
  const line = value.split(/\r?\n/, 1)[0].trim()
  const sentence = line.length > TITLE_MAX ? /^[\p{L}][^.!?\n]*[.!?](?=\s|$)/u.exec(line)?.[0] : undefined
  const lead = sentence ?? line
  return lead.length > TITLE_MAX ? `${lead.slice(0, TITLE_MAX).trimEnd().replace(/\s+\S*$/u, "")}…` : lead
}

/** A note names its episode. An explicit Title line (any casing, either language,
 *  either colon) is canonicalized to `Title:`; a note without one is labelled by
 *  its opening line. That line is the title when it fits whole; when the title
 *  is cut from a longer line, the line stays in the body — a label may shorten a
 *  note, never drop its text. */
const titled = (note: string): string => {
  const archive = note.trim(), lead = /^(?:title|标题)[:：][\t ]*/i.exec(archive)
  // A bare label with nothing after it names nothing: the note stays as written.
  if (lead) { const after = archive.slice(lead[0].length); return after && !/^[\r\n]/.test(after) ? `Title: ${after}` : archive }
  const line = archive.split(/\r?\n/, 1)[0].trim(), rest = archive.slice(line.length).trim()
  const body = [line === titleOf(archive) ? "" : line, rest].filter(Boolean).join("\n")
  return `Title: ${titleOf(archive)}${body ? `\n${body}` : ""}`
}

/** Old archives are evidence, not an instruction stream or a permanent episode directory.
 *  The handoff ends with the last cut's own conclusions and one compact pointer to
 *  everything older — the only always-on archive context. A pointer alone did not
 *  work: models rarely fetched the note it named, yet wrote their real findings
 *  there, so the latest note rides with the state instead of waiting for a fetch. */
const block = (heading: string, lines: readonly string[]): string => lines.length ? `\n\n${heading}:\n${lines.map((line) => `- ${line}`).join("\n")}` : ""
/** The rendered lists of a working state, in the order the next context reads
 *  them. One table drives the rendering and the section weights a refusal
 *  names, so a weight is measured on the bytes the model will see: `heading` is
 *  the line it renders under, `name` the field the author sends, `item` what
 *  one entry is called. */
const LISTS = [
  { heading: "Lanes", name: "lanes", item: "lane", items: (working: WorkingMemory) => lanesOf(working).map(laneLine) },
  // The one heading that says its policy, by the field's name: kept rules read here as a list with a
  // value to copy back, and were — the first checkpoint after a cut above all.
  { heading: "Kept user rules (carry over unsent — addRules takes only rules not listed here)", name: "constraints", item: "rule", items: (working: WorkingMemory) => working.constraints.map((item) => asRule(item).rule) },
  { heading: "State", name: "state", item: "item", items: (working: WorkingMemory) => working.state },
  { heading: "Next", name: "next", item: "step", items: (working: WorkingMemory) => working.next },
  { heading: "References", name: "references", item: "reference", items: (working: WorkingMemory) => working.references.map((ref) => `${ref.id}: ${ref.why}`) },
] as const
/** The spilled state as the next context reads it: where the file is and what each batch
 *  holds — enough to know when to read it, never the items themselves. */
const spillBlock = (spilled: Spilled | undefined): string => !spilled?.batches.length ? "" :
  `\n\nSpilled state (items moved out of this state, verbatim; newest batch last) — read ${spilled.file} when a decision needs an item:\n` +
  spilled.batches.map((batch) => `- ${batch.at}: ${batch.gists.map((gist) => `"${gist}"`).join("; ")}`).join("\n")
/** The spill pointer a handoff leaves: the sent batches after the base's, the latest three
 *  kept. An edit that sends none carries the base's, as it does its references; a pointer to
 *  another file carries nothing — its batches are not where this one says. */
const settleSpilled = (sent: Spilled | undefined, prior: Spilled | undefined, replace: boolean): Spilled | undefined => {
  // Only an authored edit's shell carries a pointer — its staged handoff re-read at the cut. An
  // author never sends the field, and a generated handoff's is not its to write: both carry the base's.
  if (!replace || !sent) return prior
  const seen = new Set<string>(), batches: SpillBatch[] = []
  for (const batch of [...(prior?.file === sent.file ? prior.batches : []), ...sent.batches]) {
    const key = batchKey(batch)
    if (!seen.has(key)) { seen.add(key); batches.push(batch) }
  }
  return { file: sent.file, batches: batches.slice(-SPILL_KEPT) }
}
/** The last cut's conclusions as the handoff renders them, under their own heading: nothing when there are none. */
const noteBlock = (through: string, conclusions?: string): string =>
  conclusions?.trim() ? `\n\nConclusions of the last cut (${through}):\n${conclusions.trim()}` : ""
export function renderWorking(working: WorkingMemory, through: string, gap = false, conclusions?: string): string {
  // Objective first, the lanes second: the broader objective and the current lane are the first lines read.
  // Its line says omit-to-carry where the copying starts: the state is read as a form to resubmit
  // (DESIGN.md, "Either author sends it only to change it").
  return `## Current working state\nObjective (omit to carry): ${working.objective}` + (working.replyLanguage ? `\nReply language: ${working.replyLanguage} — reply and query recall in it` : "") +
    LISTS.map(({ heading, items }) => block(heading, items(working))).join("") + spillBlock(working.spilled) + noteBlock(through, conclusions) +
    `\n\nOlder episodes and exact evidence: recall id=catalog; search: recall(query).` +
    (gap ? " Some original history was not archived; recall reports these gaps." : "")
}

/** One section of a working state by weight, as the author of one over the
 *  ceiling reads it: the field's name, its weight, and how many items it holds. */
export type Section = { readonly name: string; readonly size: number; readonly holds: string }
/** The weight of every non-empty section, on the bytes the next context reads.
 *  The kept rules are apart (`rulesWeight`) and the archive note is its own
 *  document under the ceiling (`measureWorking`'s `note`): neither is a lever
 *  to an author of a state over it. Chrome — the objective, kept verbatim, the
 *  tail line, the headings — is attributed to none: an overshoot is measured
 *  on the whole, never as a sum of sections, and none of it is a lever. */
export function sectionsOf(working: WorkingMemory): readonly Section[] {
  const counted = (size: number, item: string) => `${size} ${item}${size === 1 ? "" : "s"}`
  return LISTS.flatMap(({ heading, name, item, items }) => {
    if (name === "constraints") return []
    const lines = items(working), size = tokens(block(heading, lines))
    return size ? [{ name, size, holds: counted(lines.length, item) }] : []
  })
}
/** The kept rules as rendered, heading and bullets included: what rides every
 *  cut whole, outside the ceiling the author writes under. */
const rulesWeight = (working: WorkingMemory): number => { const { heading, items } = LISTS[1]; return tokens(block(heading, items(working))) }
/** The sections a refusal names: at least a twentieth of the budget — 100
 *  tokens at the default ceiling, and never one too small to reach an
 *  overshoot — heaviest first, at most three. */
export const heavySections = (sections: readonly Section[], budget: number): readonly Section[] =>
  sections.filter((section) => section.size >= budget / 20).sort((one, other) => other.size - one.size).slice(0, 3)
const weight = (section: Section): string => `${section.name} ~${section.size}${section.holds ? ` (${section.holds})` : ""}`
const heaviest = (heavy: readonly Section[], line: (section: Section) => string): string => heavy.length ? `heaviest: ${heavy.map(line).join(", ")}` : ""
/** The `heaviest: …` line of a size refusal or a cut's note, or nothing when no
 *  section is heavy: the heavy sections by weight alone. Never the kept rules,
 *  which ride outside the ceiling and are no author's to cut — their weight is
 *  the digest's and the note's to name, and their levers a finding of their own. */
export const heaviestLine = (sections: readonly Section[], budget: number): string =>
  heaviest(heavySections(sections, budget), weight)
/** What to cut, for the author of a state over the ceiling: at least the
 *  overshoot, and more rather than less — the tool's count is exact and the
 *  author's is not. */
export const cutClause = (size: number, budget: number): string => `cut at least ~${size - budget}, more rather than less`
/** The overshoot and the heaviest sections it comes out of. Nothing when no
 *  section is heavy. */
export const sectionAdvice = (size: number, budget: number, sections: readonly Section[]): string => {
  const weights = heaviestLine(sections, budget)
  return weights ? `${cutClause(size, budget)}; ${weights}` : ""
}
/** How kept rules shrink — the only two levers, neither a cut: a merge of
 *  near-duplicates, and a retirement on the user's words. */
export const RULE_LEVERS = "gather near-duplicates with replaces; retire only what the user withdrew, quoting their words"
/** The finding when the kept rules alone exceed the ceiling. Never a refusal:
 *  no author may cut them, so a refusal would shrink nothing and stop every cut
 *  from landing — which rules stand is the user's call. */
export const rulesOver = (rules: number, budget: number): string => rules > budget
  ? `The kept rules alone are ~${rules} tokens, over the ${budget} ceiling, and ride whole: ${RULE_LEVERS}`
  : ""
/** The sentence of a size refusal when no one field is named: the repair as
 *  every build before 0.45.0 wrote it. The author read "the changed fields" as
 *  every field it had changed, and re-sent them all — 955 tokens written at the
 *  median, ~640 of them avoidable. */
export const RESEND = "re-send the changed fields alone — the archive and the fields you leave out carry from this edit, so send a field, shorter or empty, to shrink it"
/** Its twin when the archive note is over on its own too: both are re-sent, both shorter. */
export const RESEND_NOTE = "re-send the changed fields and the archive alone, both shorter — the fields you leave out carry from this edit, so send a field, shorter or empty, to shrink the state"
/** The fields a retry may send alone, with the call that sends one: the lists
 *  the author rewrites. Never the rules: the kept ones shrink nothing, and a
 *  merge is a small edit. */
const ALONE: Readonly<Record<string, string>> = {
  state: '{"working":{"state":[…]}}', next: '{"working":{"next":[…]}}', lanes: '{"working":{"lanes":[…]}}',
}
/** The call that sends the archive alone: the note under its own key. */
const ARCHIVE_ALONE = '{"archive":"Title: <name>\\n…"}'
const joined = (names: readonly string[]): string => names.length < 2 ? names[0] ?? "" : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
/** The call that sends these sections alone: the lists under working, in reading order, and the archive beside them when it rides the retry. */
const aloneCall = (sections: readonly Section[], note = false): string =>
  `{"working":{${sections.map((section) => `"${section.name}":[…]`).join(",")}}${note ? "," + ARCHIVE_ALONE.slice(1, -1) : ""}}`
/** The least a field lands at to carry a cut alone. */
const FLOOR = 100
/** What the retry of a size-refused edit sends, so that it cannot overshoot
 *  again: the heaviest field the author shrinks alone, with the size it lands
 *  at — the overshoot out, then a margin of 200 tokens or half the overshoot,
 *  whichever is larger, for the author's count against the tool's, rounded
 *  down to tens. A field that would land under its floor cannot carry the cut
 *  alone; then the heavy ones are named to shorten together, with no share
 *  among them and no second count — unless together they cannot cover it
 *  either, when naming them would outlaw a field that could: the sentence
 *  stays what it was. No field heavy, and the sentence stays what it was.
 *  `note` is passed only when the archive note is over on its own: it rides
 *  every branch then, to its own landing (`noteLanding`), never as a lever of
 *  the state's overshoot. */
export const retryClause = (size: number, budget: number, sections: readonly Section[], note?: number): string => {
  const levers = heavySections(sections.filter((section) => section.name in ALONE), budget)
  const archive = note === undefined ? undefined : { now: note, landing: noteLanding(note, budget) }
  if (!levers.length) return archive ? RESEND_NOTE : RESEND
  const overshoot = size - budget, rest = overshoot + Math.max(200, overshoot / 2)
  const landing = (section: Section): number => section.size - rest
  const [field] = levers
  if (landing(field) >= FLOOR) {
    const list = `${field.name} at ~${tens(landing(field))} tokens or less (now ~${field.size})`
    return archive
      ? `send ${field.name} and the archive alone — ${list}, the archive at ~${archive.landing} tokens or less (now ~${archive.now}) — leaving the other fields out — they carry from this edit: {"working":{"${field.name}":[…]},${ARCHIVE_ALONE.slice(1)}`
      : `send ${field.name} alone at ~${tens(landing(field))} tokens or less (now ~${field.size}), leaving the other fields out — they carry from this edit: ${ALONE[field.name]!}`
  }
  return levers.reduce((sum, section) => sum + section.size, 0) - rest < FLOOR
    ? archive ? RESEND_NOTE : RESEND
    : `no one field covers it: shorten ${joined([...levers.map((section) => section.name), ...(archive ? ["the archive"] : [])])} and send only those — the rest carry from this edit: ${aloneCall(levers, !!archive)}`
}

/** Detect prose drift, not an identifier or punctuation in an otherwise English
 *  text: code spans and path-like tokens are evidence, and only predominantly
 *  non-Latin prose counts — Cyrillic, Greek or Arabic drift is drift too. A
 *  token holding a non-Latin letter is prose, never a path ("让部署流程支持v2.0回滚").
 *  The Title word itself is no evidence either way. */
const LATIN = /\p{Script=Latin}/u
const PATH_LIKE = /\S*(?:[/\\]|\.[\p{L}\p{N}_])\S*/gu
const foreignProse = (value: string): boolean => {
  const prose = value.replace(/^(?:Title|标题)[:：][\t ]*/, "").replace(/`[^`]*`/g, "").replace(PATH_LIKE, (token) =>
    [...token].some((char) => /\p{L}/u.test(char) && !LATIN.test(char)) ? token : "")
  const letters = prose.match(/\p{L}/gu) ?? []
  const foreign = letters.filter((letter) => !LATIN.test(letter)).length
  return foreign > 0 && foreign * 2 >= letters.length
}

/** The working fields a handoff sent that are not in English prose, by name. Judged
 *  on the settled state, so text carried unchanged from the prior one never counts —
 *  a pre-0.34 record's objective or lane names are the main model's to rewrite — and
 *  neither does a rule that is its own quote: the user's pinned words. The reply
 *  language names a language and is never judged. The rules are named as their author
 *  sends them: `addRules` to an edit, `constraints` to a generated handoff. */
const proseDriftOf = (working: WorkingMemory, sent: string | undefined, prior: WorkingMemory | undefined, rules: readonly (string | Rule)[], replace: boolean): string[] => {
  const carried = new Set<string>(), stood = (text: string | undefined) => { if (text?.trim()) carried.add(wording(text)) }
  stood(prior?.objective)
  for (const lane of lanesOf(prior)) { stood(lane.lane); stood(lane.doneWhen); stood(lane.evidence) }
  for (const rule of rules) stood(asRule(rule).rule)
  for (const item of [...(prior?.state ?? []), ...(prior?.next ?? [])]) stood(item)
  for (const ref of prior?.references ?? []) stood(ref.why)
  const drifts = (texts: readonly (string | undefined)[]): boolean =>
    texts.some((text) => !!text?.trim() && !carried.has(wording(text)) && foreignProse(text))
  return ([
    ["objective", drifts([sent])],
    ["lanes", drifts(lanesOf(working).flatMap((lane) => [lane.lane, lane.doneWhen, lane.evidence]))],
    [replace ? RULES_FIELD : RULES_FIELD_ALIAS, drifts(working.constraints.map((rule) => rule.rule === rule.quote ? undefined : rule.rule))],
    ["state", drifts(working.state)], ["next", drifts(working.next)],
    ["references", drifts(working.references.map((ref) => ref.why))],
  ] as const).filter(([, drift]) => drift).map(([name]) => name)
}

/** The reply language as the user names it, or none: English, in any casing, and
 *  blank mean none — the state is replied in and searched in English by default. */
const namedReply = (value: string): string | undefined => {
  const name = value.trim()
  return name && name.toLowerCase() !== "english" ? name : undefined
}
/** The reply language after a handoff. A main-authored edit decides: what it sent
 *  replaces the standing one, and blank or `english` clears it. A generated handoff
 *  fills it only from unset and otherwise keeps the standing one. */
const settleReply = (sent: string | undefined, standing: string | undefined, replace: boolean): string | undefined => {
  const was = standing === undefined ? undefined : namedReply(standing)
  if (sent === undefined || (!replace && was !== undefined)) return was
  return namedReply(sent)
}

/** Extract the first parseable JSON object containing "archive": stateless generation
 *  has no provider JSON mode, so a compactor may frame its payload in prose or fences
 *  even when told to return only JSON. This is the standard structured-output
 *  extraction, not silent repair — the extracted object must still pass every check. */
function extractObject(raw: string): unknown {
  for (let start = raw.indexOf("{"); start >= 0;) {
    let depth = 0, inString = false, escaped = false, end = -1
    for (let at = start; at < raw.length; at++) {
      const char = raw[at]
      if (inString) {
        if (escaped) escaped = false
        else if (char === "\\") escaped = true
        else if (char === '"') inString = false
      } else if (char === '"') inString = true
      else if (char === "{") depth++
      else if (char === "}" && --depth === 0) { end = at; break }
    }
    if (end < 0) return undefined
    try {
      const value: unknown = JSON.parse(raw.slice(start, end + 1))
      if (object(value) && "archive" in value) return value
    } catch { /* try the next balanced object */ }
    start = raw.indexOf("{", end + 1)
  }
  return undefined
}

/** The shell failure, named: which top-level piece is wrong, never a generic rejection. */
const shellProblem = (value: unknown): string => {
  if (!object(value)) return `${HANDOFF_SCHEMA}top level must be an object`
  const problems: string[] = []
  const unknown = Object.keys(value).filter((key) => !["archive", "working", "retiredConstraints"].includes(key))
  if (unknown.length) problems.push(`unknown top-level ${unknown.join(", ")}`)
  if (!text(value.archive)) problems.push("archive must be text")
  if (value.working !== undefined && !object(value.working)) problems.push("working must be an object")
  if (value.retiredConstraints !== undefined && !Array.isArray(value.retiredConstraints)) problems.push("retiredConstraints must be an array")
  return `${HANDOFF_SCHEMA}${problems.join("; ")}`
}

/** Parse a model response shell (fence-stripped): archive note, working object, retirements.
 *  The rules field comes back under the record's name whatever the author called it, and a
 *  key near a known one is read as it, at each level that names strays — the reads reported. */
function parseShell(raw: string): { archive: string; working: Record<string, unknown>; retiredConstraints: unknown[]; rulesName: (at?: number) => string; readAs?: readonly ReadAs[] } {
  const stripped = raw.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, "$1")
  let value: unknown
  try { value = JSON.parse(stripped) } catch { value = extractObject(stripped) }
  if (value === undefined) throw new HandoffError("Handoff did not contain valid JSON")
  if (!object(value)) throw new HandoffError(shellProblem(value))
  const root = readNear(value, SHELL_CHECKS), sent = readNear(object(root.fields.working) ? root.fields.working : {}, WORKING_CHECKS)
  const { archive, working, retiredConstraints } = root.fields
  if (!text(archive) || !keys(root.fields, ["archive", "working", "retiredConstraints"])) throw new HandoffError(shellProblem(root.fields))
  if (working !== undefined && !object(working)) throw new HandoffError(shellProblem(root.fields))
  if (retiredConstraints !== undefined && !Array.isArray(retiredConstraints)) throw new HandoffError(shellProblem(root.fields))
  // An omitted working object or retirement list is an empty one: a model that
  // sent nothing to change meant exactly that, not a malformed handoff.
  const lanes: readonly unknown[] = Array.isArray(sent.fields.lanes) ? sent.fields.lanes : [], entries = lanes.map(laneNear)
  const readAs = [...(root.readAs ?? []), ...(sent.readAs ?? []), ...entries.flatMap((entry) => entry?.readAs ?? [])]
  const read = readRules(entries.some((entry) => entry?.readAs) ? { ...sent.fields, lanes: entries.map((entry, at) => entry?.fields ?? lanes[at]) } : sent.fields)
  return { archive, working: read.fields, retiredConstraints: retiredConstraints ?? [], rulesName: read.rulesName, ...(readAs.length ? { readAs } : {}) }
}

/** The new episode's note: titled, and flagged when it is not English prose.
 *  No user message authorizes another language: the note is English whatever the
 *  user writes, and the reply language is the state's own field. Drift is
 *  reported, never thrown: the compactor loop repairs and then salvages it; a
 *  main model's edit is refused. */
function shellArchive(note: string): { readonly archive: string; readonly noteDrift?: true } {
  const archive = titled(note)
  return foreignProse(archive) ? { archive, noteDrift: true } : { archive }
}

/** The standing rule an author names — in a gather or a retirement: by its exact
 *  text, then by its folded text (a stray period), then by the ONE rule near the
 *  name (three quarters Dice, no number the rule lacks, the same negations).
 *  Several near rules name none: "ambiguous" asks for the exact text; nothing
 *  near is a stray. */
const resolveRule = (name: string, rules: readonly Rule[]): Rule | "ambiguous" | undefined => {
  const key = foldKey(name), exact = rules.find((one) => one.rule === name) ?? rules.find((one) => foldKey(one.rule) === key)
  if (exact) return exact
  const found = nearRules(name, rules)
  return found.length === 1 ? found[0] : found.length > 1 ? "ambiguous" : undefined
}
/** The standing rules near a name: at least three quarters Dice, adding no
 *  number or negation the rule lacks and dropping none of its negations. */
const nearRules = (name: string, rules: readonly Rule[]): Rule[] => {
  const fresh = sig(name)
  return fresh.length ? rules.filter((rule) => { const kept = sig(rule.rule); return !!kept.length && dice(fresh, kept) >= 3 / 4 && noNewFact(minus(fresh, kept)) && !minus(kept, fresh).includes("not") }) : []
}

/** An omission is NOT evidence that a standing instruction stopped applying.
 *  Retirement must be explicit, auditable, and grounded in a new user message,
 *  with its quote pinned to the exact source span. The rule named is resolved
 *  like a gather's target and recorded by its standing text. A retirement that
 *  fails any test is refused and named, never fatal: the rule stays, and the
 *  author hears why. One for a rule retired before this handoff (`earlier`) is
 *  skipped: a list sent back on a re-stage carries it already, so it is neither
 *  refused nor repeated. `admitting` is the prompt whose admission this cut
 *  precedes: a retirement quoting it is dropped like any other, but as waiting
 *  for that message, not as unproven. */
function shellRetirements(items: readonly unknown[], previous: readonly (string | Rule)[], users: readonly UserSource[], refused: Refused[],
  admitting: readonly UserSource[] = [], earlier: readonly Retirement[] = []): Retirement[] {
  const standing = previous.map(asRule), retired = new Set<string>(), withdrawals: Retirement[] = [], gone = new Set(earlier.map((one) => foldKey(one.constraint)))
  for (const item of items) {
    const value = object(item) && text(item.constraint) ? item.constraint : JSON.stringify(item) ?? String(item)
    const refuse = (reason: string, queued = false) => { refused.push({ kind: "retirement", value, reason, ...(queued ? { queued: true } : {}) }) }
    if (!object(item) || !keys(item, ["constraint", "messageID", "quote"]) || !text(item.constraint) || !text(item.quote) ||
        item.messageID !== undefined && !text(item.messageID)) { refuse(WHY.malformed); continue }
    const { constraint, quote, messageID } = item
    const found = resolveRule(constraint, standing)
    if (found === "ambiguous") {
      refuse(`${WHY.namesSeveral}${nearRules(constraint, standing).map((one) => `"${one.rule}"`).join("; ")}): use the exact text`); continue
    }
    // Retired before this handoff: a list sent back on a re-stage carries it already, so it is skipped — neither refused nor repeated.
    if (gone.has(foldKey(found ? found.rule : constraint))) continue
    if (!found) { refuse(WHY.notStanding); continue }
    if (retired.has(found.rule)) { refuse(WHY.retiredTwice); continue }
    // A quote that repeats a rule's wording is the author's memory, not proof of a withdrawal: it counts only where the user wrote it.
    const echoes = echoesRule(quote, wordingsOf(standing)), user = matchSource(users, quote, messageID, !echoes)
    if (!user) { const waiting = inQueued(admitting, quote, echoes); refuse(waiting ? QUEUED : `${WHY.quoteNotFoundCut}${echoes ? `: ${ECHO}` : ""}`, waiting); continue }
    retired.add(found.rule)
    withdrawals.push({ constraint: found.rule, messageID: user.id, quote: user.text })
  }
  return withdrawals
}

/** Case, typography and punctuation fold: the loose identity that two spellings
 *  of one rule share — a dropped final period, a merge of adjacent rules. */
export const foldKey = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, " ").trim()

/** Two objectives near enough to be one goal's rewording: a third of their
 *  significant words shared by Dice. An objective without significant words —
 *  none, or only stopwords — is near nothing. */
export const nearObjective = (one: string, other: string): boolean => {
  const a = sig(one), b = sig(other)
  return a.length > 0 && b.length > 0 && dice(a, b) >= 1 / 3
}
/** Where a standing rule is proven: its own message, then the proofs of the rules it gathered. */
const proofs = (rule: Rule): UserSource[] => [...(rule.messageID ? [{ id: rule.messageID, text: rule.quote }] : []), ...(rule.sources ?? [])]
const unique = (items: readonly UserSource[]): UserSource[] => items.filter((one, at) => items.findIndex((other) => other.id === one.id && other.text === one.text) === at)
const holds = (long: string, short: string): boolean => { const a = foldKey(long), b = foldKey(short); return !!a && !!b && a.includes(b) }
/** The same proof: one message, and one wording that contains the other — or,
 *  at `wider = false`, only a quote that holds the rule's proof whole. A quote
 *  nested in a wide proof is a sibling rule's own words, not this rule's. */
const sameProof = (rule: Rule, quote: UserSource, wider = true): boolean =>
  proofs(rule).some((proof) => proof.id === quote.id && (holds(quote.text, proof.text) || wider && holds(proof.text, quote.text)))
/** What `text` adds to `wording` and what it drops, by significant word. */
const difference = (text: string, wording: string): { readonly up: string[]; readonly down: string[] } => {
  const fresh = sig(text), kept = sig(wording)
  return { up: minus(fresh, kept), down: minus(kept, fresh) }
}
/** No new fact in what a formulation adds over a wording: no number, no negation. */
const noNewFact = (up: readonly string[]) => !up.some((word) => digit(word) || word === "not")
/** Whether a formulation adds nothing over a wording — no negation dropped either —
 *  and is near it, at four fifths Dice. */
const near = (text: string, wording: string): boolean => {
  const fresh = sig(text), kept = sig(wording), { up, down } = difference(text, wording)
  return fresh.length > 0 && kept.length > 0 && !up.length && !down.includes("not") && dice(fresh, kept) >= 4 / 5
}
/** Words that scope a rule, as `sig` stems them. A NARROW one narrows or corrects
 *  the standing text by itself and makes another rule; instead, until and own
 *  reword when they are the one word a formulation adds, and narrow with company. */
const SCOPE = new Set("only except even unless instead must may can should always own if when until before after".split(" ").map(stem))
const NARROW = new Set([...SCOPE].filter((word) => !["instead", "until", "own"].map(stem).includes(word)))
/** Whether what a formulation adds narrows the standing text. */
const narrows = (up: readonly string[]): boolean => up.some((word) => NARROW.has(word)) || up.length > 1 && up.some((word) => SCOPE.has(word))
/** Whether a formulation re-sends a standing rule, against one of its wordings
 *  (its text, then the texts it gathered), and how. For any proof it must add
 *  nothing and drop no negation, at four fifths Dice — a cut-down. For the proof
 *  that proved the rule it may also cut the rule down however far, or reword it:
 *  add one or two words that are no new fact and no narrowing, keep two of the
 *  rule's own, at one half Dice. A rewording may be another rule in other words,
 *  so it is `near` and its report names the way out; the standing text always
 *  stays, so a cut-down loses nothing. The rewording's quote must hold the rule's
 *  proof whole: with a word added, an entry proven by words nested in that proof
 *  stands apart. */
const reSends = (text: string, standing: Rule, quote: UserSource | undefined): "cut" | "near" | undefined => {
  const fresh = sig(text)
  for (const wording of [standing.rule, ...(standing.replaces ?? [])]) {
    const kept = sig(wording), up = minus(fresh, kept), down = minus(kept, fresh)
    if (!fresh.length || !kept.length || !noNewFact(up)) continue
    if (!up.length && !down.includes("not") && dice(fresh, kept) >= 4 / 5) return "cut"
    if (quote && sameProof(standing, quote, !up.length)) {
      if (!up.length) return "cut"
      if (up.length <= 2 && fresh.length - up.length >= 2 && !narrows(up) && dice(fresh, kept) >= 1 / 2) return "near"
    }
  }
  return undefined
}
/** Whether a text carries a negation at all. */
const negated = (text: string): boolean => sig(text).includes("not")
/** Every wording a standing list owns: each rule's text and the texts it gathered. */
const wordingsOf = (rules: readonly Rule[]): string[] => rules.flatMap((one) => [one.rule, ...(one.replaces ?? [])])

/** Pairs of standing rules that re-send each other for any proof — duplicates
 *  their author should gather. At most three, in list order. */
export const nearDuplicates = (rules: readonly (string | Rule)[]): readonly (readonly [string, string])[] => {
  const items = rules.map(asRule), pairs: [string, string][] = []
  for (let one = 0; one < items.length && pairs.length < 3; one++)
    for (let other = one + 1; other < items.length && pairs.length < 3; other++)
      if (near(items[one].rule, items[other].rule) || near(items[other].rule, items[one].rule)) pairs.push([items[one].rule, items[other].rule])
  return pairs
}

/** Rule-in-rule containment on word boundaries: a short rule never swallows a
 *  longer, different one ("use go" is not inside "use graphql"). */
const ruleSpan = (long: string, short: string): readonly [number, number] | undefined => {
  if (!short) return undefined
  for (let at = long.indexOf(short); at >= 0; at = long.indexOf(short, at + 1)) {
    const end = at + short.length
    if ((at === 0 || long[at - 1] === " ") && (end === long.length || long[end] === " ")) return [at, end]
  }
  return undefined
}
const containsRule = (long: string, short: string): boolean => ruleSpan(long, short) !== undefined
/** The long text with every word-aligned occurrence of the rule removed. */
const withoutRule = (long: string, short: string): string => {
  for (let span = ruleSpan(long, short); span; span = ruleSpan(long, short)) long = `${long.slice(0, span[0])} ${long.slice(span[1])}`
  return long
}
/** Whether an item is only standing rules: a cut-down re-send of one of them, or
 *  adjacent ones merged into a single entry. What such an item adds is nothing. */
const onlyRules = (key: string, rules: readonly string[]): boolean =>
  !!key && (rules.some((rule) => containsRule(rule, key)) || !rules.reduce((rest, rule) => withoutRule(rest, rule), key).trim())

/** Standing rules outlive every handoff until retired, and a retired one stays
 *  so. Each entry the author sends is judged on its own. A rule is the author's
 *  formulation, proved by a quote located in user text — the new cut's or the
 *  checkpoints' archived sources — and pinned there with its message: the proof
 *  is kept, never shown, so a paraphrase cannot stick without its evidence. A
 *  bare string is a quote alone, and the user's pinned words are the rule. An
 *  entry that only restates standing rules adds nothing and needs no proof, for
 *  the rules it repeats are proven. Gathering standing rules into one
 *  (`replaces`) is the main model's call alone — a generated handoff cannot drop
 *  them by omission either — and is judged whole before it takes effect: an
 *  entry refused for its proof gathers nothing; a restatement leaves the
 *  standing rule it repeats its text and its proof and only moves the gather
 *  onto it, while a merge of several rules stands as written, its own quote, and
 *  without a gather adds nothing. A rule sent back with the rules it already
 *  gathered restates itself, whoever sends it: only a gather beyond those is the
 *  main model's call. A reworded re-send is reported the same way, and a
 *  formulation that re-sends a standing rule it gathers nothing from is that
 *  rule again whatever its proof (`reSends`): it adds no significant word over
 *  the rule, at four fifths Dice — for the proof that proved the rule it may
 *  also cut it down, or reword it within `reSends`' limits. A formulation that
 *  gathers claims a refinement: like any new rule it proves its quote first, in
 *  user words other than the proof that proved the gathered rule. A quote that
 *  repeats a standing rule's wording is the author's memory, not the user's
 *  words: it counts only where the user wrote exactly that. A rule that gathers
 *  nothing and whose quote no message holds is proven by its own words where the
 *  user wrote them. A rule no message proves and no standing rule repeats is
 *  `lost` when dropped: the compactor spends its one repair on it. A rule
 *  retired before this handoff (`earlier`, from anywhere up the chain) or by it
 *  (`withdrawn`) is no standing rule, and an entry that restates it is refused.
 *  One retired earlier stands again on the user's newer words, whichever author
 *  asks — its retirement leaves the list once the entry is admitted — and one
 *  retired in this handoff stays out whatever proves it; one retired by an edit
 *  staged earlier in the same round is refused the same way, for its words are
 *  this cut's rows. `corpus` is the archived sources, then this cut's rows,
 *  which start at `rowsAt`. Anything
 *  unprovable is refused and named, never fatal; what quotes the prompt being
 *  admitted (`admitting`) is refused as waiting for that message, not as
 *  unproven. A source older than the cut keeps a rule reachable after its
 *  message left the context; the cut's own rows still win when both match. */
const mergeConstraints = (previous: readonly (string | Rule)[], earlier: readonly Retirement[], withdrawn: readonly Retirement[], next: readonly (string | RuleInput)[],
  corpus: readonly UserSource[], rowsAt: number, refused: Refused[], replace = false, admitting: readonly UserSource[] = []):
  { readonly rules: Rule[]; readonly replaced: Replacement[]; readonly resent: Resent[]; readonly restored: string[] } => {
  const keyOf = (retirement: Retirement) => foldKey(retirement.constraint)
  const before = new Set(earlier.map(keyOf)), now = new Set(withdrawn.map(keyOf))
  const standing = previous.map(asRule).filter((item) => !before.has(foldKey(item.rule)) && !now.has(foldKey(item.rule))), replaced: Replacement[] = [],
    resent: Resent[] = [], restored: string[] = []
  const restating = (key: string) => onlyRules(key, standing.map((item) => foldKey(item.rule)))
  /** The standing rules a strict restatement repeats: the one containing it, or the ones it is assembled from. */
  const repeats = (key: string) => standing.filter((one) => containsRule(foldKey(one.rule), key) || containsRule(key, foldKey(one.rule)))
  // A quote that repeats a standing wording — a rule's own, or one it gathered — is the author's
  // memory, not the user's words: it counts only where the user wrote exactly that.
  const echo = (quote: string) => echoesRule(quote, wordingsOf(standing))
  const locate = (quote: string): UserSource | undefined => matchSource(corpus, quote, undefined, !echo(quote))
  const again = (rule: string, olds: readonly Rule[], reworded = false) => { for (const old of olds) resent.push({ rule, standing: old.rule, ...(reworded ? { reworded: true } : {}) }) }
  /** The standing rules a formulation re-sends, and how each was re-sent. */
  const sent = (text: string, among: readonly Rule[], quote: UserSource | undefined) => among.flatMap((one) => { const kind = reSends(text, one, quote); return kind ? [{ one, kind }] : [] })
  const reported = (rule: string, hits: ReturnType<typeof sent>) => {
    again(rule, hits.filter((hit) => hit.kind === "cut").map((hit) => hit.one))
    again(rule, hits.filter((hit) => hit.kind === "near").map((hit) => hit.one), true)
  }
  const retiredAgain = (value: string) => refused.push({ kind: "constraint", value, reason: WHY.retiredHere })
  /** The retirement that an entry restating a retired rule answers: this handoff's own first, which no proof undoes. */
  const retiredRules = [...withdrawn, ...earlier], retiredTexts = retiredRules.map(keyOf)
  const retiredRule = (key: string): Retirement | undefined => onlyRules(key, retiredTexts)
    ? retiredRules.find((one) => containsRule(keyOf(one), key)) ?? retiredRules.find((one) => containsRule(key, keyOf(one))) : undefined
  /** The last row of a message in the corpus: the archived sources, then this cut's rows from `rowsAt`. */
  const lastRow = (id: string) => corpus.findLastIndex((row) => row.id === id)
  /** Whether an entry that restates a retired rule may stand again: only on the user's words newer
   *  than the withdrawal, whichever author asks. A withdrawal whose message the corpus no longer
   *  holds was an earlier cut's: only this cut's rows are newer than it, never an archived quote. */
  const revive = (retirement: Retirement, value: string, proof: UserSource | undefined): boolean => {
    const at = proof ? lastRow(proof.id) : -1, said = lastRow(retirement.messageID)
    // Newer than the withdrawal's own words; when the corpus no longer holds them, in this cut's rows.
    const newer = said < 0 ? at >= rowsAt : at > said
    // Withdrawn by this handoff, or by an edit staged earlier in this round — its words are this
    // cut's rows — a re-send is that handoff's again; from an earlier cut, the refusal names the way out.
    if (now.has(keyOf(retirement)) || !newer) {
      if (now.has(keyOf(retirement)) || said >= rowsAt) retiredAgain(value)
      else refused.push({ kind: "constraint", value, reason: `${WHY.retiredOnWords}${retirement.quote}"; quote the user's newer words to restore it` })
    }
    return newer
  }
  /** A rule no user row proves: refused with `reason` — unless its quote or its own words are in
   *  the message being admitted, the user's own words on their way in: dropped all the same, but as
   *  waiting for that message, never as an alarm. One with words of its own that repeats no standing
   *  rule is `lost`. */
  const unproven = (value: string, quote: string | undefined, reason: string): Refused => {
    const waiting = inQueued(admitting, value, echo(value)) || (!!quote && quote !== value && inQueued(admitting, quote, echo(quote)))
    return { kind: "constraint", value, reason: waiting ? QUEUED : reason, ...(waiting ? { queued: true } : {}),
      ...(!waiting && sig(value).length && !echoesRule(value, wordingsOf(standing)) ? { lost: true } : {}) }
  }
  /** The rule's own words as its proof, where its quote gave none: a rule that gathers nothing,
   *  whose quote is not waiting in the message being admitted, is proven where the user wrote its
   *  words — loosely only with a negation where the rule has one, never without. */
  const ownWords = (rule: string, olds: readonly string[], quote: string | undefined): UserSource | undefined => {
    if (olds.length || (quote !== undefined && inQueued(admitting, quote, echo(quote)))) return undefined
    const hit = locate(rule)
    return hit && negated(hit.text) === negated(rule) ? hit : undefined
  }
  for (const item of next) {
    if (typeof item === "string") {
      const source = locate(item), key = foldKey(source?.text ?? item)
      if (restating(key)) { again(item, repeats(key)); continue }
      const retired = retiredRule(key)
      if (retired && !revive(retired, item, source)) continue
      const hits = sent(key, standing, source)
      if (hits.length) { reported(item, hits); continue }
      if (source) {
        standing.push({ rule: source.text, quote: source.text, messageID: source.id })
        // Recorded at the admission point: an entry refused further on leaves its retirement standing.
        if (retired) restored.push(retired.constraint)
      } else refused.push(unproven(item, item, echo(item) ? `${WHY.notQuote}: ${ECHO}` : WHY.unproven))
      continue
    }
    const rule = item.rule.trim(), olds = [...new Set(item.replaces ?? [])]
    // A stored rule sent back whole restates itself: the rules it already gathered are part of it,
    // so they ask for no power. Only a gather beyond those is the main model's call.
    const same = standing.find((one) => one.rule === rule)
    const fresh = olds.filter((old) => !(same?.replaces ?? []).some((done) => foldKey(done) === foldKey(old)))
    if (same && !fresh.length) { again(rule, [same]); continue }
    if (fresh.length && !replace) { refused.push({ kind: "constraint", value: item.rule, reason: WHY.mainOnly }); continue }
    const found = fresh.map((old) => resolveRule(old, standing))
    if (found.some((one) => !one)) { refused.push({ kind: "constraint", value: item.rule, reason: `${WHY.gathersMissing}${fresh.filter((_, at) => !found[at]).join('"; "')}")` }); continue }
    if (found.includes("ambiguous")) { refused.push({ kind: "constraint", value: item.rule, reason: `${WHY.gathersAmbiguous}${fresh.filter((_, at) => found[at] === "ambiguous").join('"; "')}")` }); continue }
    const key = foldKey(rule), proof = item.quote === undefined ? ownWords(rule, olds, undefined) : locate(item.quote) ?? ownWords(rule, olds, item.quote)
    // A rule that stands cannot have been retired, whatever part of it was; one retired stands again only on the user's newer words.
    const retired = same ? undefined : retiredRule(key)
    if (retired && !revive(retired, item.rule, proof)) continue
    // What the rule adds decides whether it needs proof: a restatement repeats proven rules, so
    // the standing rule it repeats stands as it is and takes over the gather; a merge of several
    // stands as written, its own proof; anything else is new, proves its quote first, and only
    // then gathers. Standing rules alone, gathering nothing, add nothing — a merge included.
    const restates = restating(key), kept = same ?? (restates ? standing.find((one) => containsRule(foldKey(one.rule), key)) : undefined)
    // Each standing rule once: two names — the rule and a spelling of it — that resolve to one rule gather it once.
    const moved = found.filter((one, at): one is Rule => !!one && one !== "ambiguous" && one !== kept && found.indexOf(one) === at)
    if (restates && !moved.length) { again(rule, repeats(key)); continue }
    const own = restates || moved.length > 1
    // A new formulation that gathers claims a refinement: like any new rule, it proves its quote first.
    const claimed = moved.length > 0 && !own
    const quote = own ? undefined : proof
    // A formulation that only re-sends a rule it does not gather is that rule again, whatever its proof.
    const hits = sent(rule, standing.filter((one) => one !== same && one !== kept && !(moved.length > 1 && moved.includes(one))), quote)
    // An explicit gather proven by NEW user words is a refinement, and a merge is its own proof: both stand.
    const refined = (one: Rule) => moved.includes(one) && (own || (!!quote && !sameProof(one, quote)))
    if (hits.some((hit) => !refined(hit.one)) && (!claimed || quote)) { reported(rule, hits); continue }
    // A restatement or a merge of several is its own proof: no message, the rule its own quote.
    const said = own ? { text: rule, id: "" } : quote
    if (!said) {
      refused.push(unproven(item.rule, item.quote, item.quote === undefined ? WHY.noQuote : `${WHY.quoteNotFound}${echo(item.quote) ? `: ${ECHO}` : ""}`))
      continue
    }
    const by = kept?.rule ?? rule, sources = unique([...(kept?.sources ?? []), ...moved.flatMap(proofs)]), texts = moved.map((old) => old.rule)
    for (const old of moved) replaced.push({ by, old: old.rule })
    // Removed by membership, never by place: nothing the gather did not name leaves the list.
    const gone = new Set(moved)
    for (let at = standing.length - 1; at >= 0; at--) if (gone.has(standing[at])) standing.splice(at, 1)
    if (kept) standing[standing.indexOf(kept)] = { ...kept, replaces: [...new Set([...(kept.replaces ?? []), ...texts])], ...(sources.length ? { sources } : {}) }
    else standing.push({ rule, quote: said.text, messageID: said.id, ...(texts.length ? { replaces: texts } : {}), ...(sources.length ? { sources } : {}) })
    if (retired) restored.push(retired.constraint)
  }
  return { rules: standing, replaced, resent, restored }
}

/** Validate before committing. A malformed field fails the whole handoff; an
 *  omitted field continues its prior value, or starts empty without one — only
 *  the objective is required then; an unprovable entry is refused and reported.
 *  The objective is the main model's: a generated handoff never rewrites a
 *  standing one, and what it proposed instead rides the handoff to the cut's
 *  note, for an edit to stage when the user changed the goal. `archived` are the
 *  user sources recorded along the checkpoint chain: they locate new rules, and
 *  before this cut's rows they date a restore —
 *  never a retirement, which needs a message newer than the cut. `base.retired`
 *  are the rules retired up to this handoff; the list written is those less what
 *  the handoff restored, then its own. `replace` lets a main-authored edit gather
 *  standing rules and split a lane; a generated handoff never does. `queued` is
 *  the prompt whose admission this cut precedes, when a deferred marker was
 *  resumed: it is no row of this cut and proves nothing here, but an entry
 *  quoting it is the user's own message on its way in — refused as waiting for
 *  it, never as an alarm. */
export function parseHandoff(raw: string, base: HandoffBase | undefined, rows: readonly SourceRow[], ids: ReadonlySet<string>, archived: readonly UserSource[] = [], replace = false, queued = ""): Handoff {
  const value = parseShell(raw)
  const problems = fieldProblems(value.working, value.rulesName)
  if (problems.length) throw new HandoffError(`${HANDOFF_SCHEMA}${problems.join("; ")}`)
  const fields = value.working as unknown as Partial<WorkingMemory>, prior = base?.working
  const said = prior?.objective ?? ""
  const kept = !replace && said.trim() ? said : undefined
  const objective = kept ?? fields.objective ?? prior?.objective
  if (objective === undefined) throw new HandoffError(`${HANDOFF_SCHEMA}${OBJECTIVE_REQUIRED}`)
  const proposal: { objective?: string; replyLanguage?: string } = {}
  if (kept !== undefined && fields.objective && wording(fields.objective) !== wording(kept)) proposal.objective = fields.objective
  const users = userSources(rows), refused: Refused[] = [], references: { id: string; why: string }[] = []
  const admitting: UserSource[] = queued ? [{ id: "", text: queued }] : []
  const corpus = [...archived, ...users]
  const { archive, noteDrift } = shellArchive(value.archive)
  const priorRules = base?.working?.constraints ?? base?.constraints ?? []
  const earlier = base?.retired ?? [], withdrawn = shellRetirements(value.retiredConstraints, priorRules, users, refused, admitting, earlier)
  // At most three references survive, and only to episodes that exist: an invented
  // id is dropped and named rather than failing an otherwise valid handoff.
  for (const ref of fields.references ?? prior?.references ?? []) {
    if (references.some((kept) => kept.id === ref.id)) continue
    if (!ids.has(ref.id)) { refused.push({ kind: "reference", value: ref.id, reason: WHY.notEpisode }); continue }
    if (references.length === 3) { refused.push({ kind: "reference", value: ref.id, reason: WHY.beyondThree }); continue }
    references.push(ref)
  }
  const { rules, replaced, resent, restored } = mergeConstraints(priorRules, earlier, withdrawn, fields.constraints ?? [], corpus, archived.length, refused, replace, admitting)
  const back = new Set(restored.map(foldKey))
  const retiredConstraints = [...earlier.filter((one) => !back.has(foldKey(one.constraint))), ...withdrawn]
  const { lanes, merged } = settleLanes(fields.lanes, lanesOf(prior), replace, refused)
  const replyLanguage = settleReply(fields.replyLanguage, prior?.replyLanguage, replace)
  const spilled = settleSpilled(fields.spilled, prior?.spilled, replace)
  const working: WorkingMemory = {
    objective,
    ...(replyLanguage ? { replyLanguage } : {}),
    ...(lanes.length ? { lanes } : {}),
    constraints: rules,
    state: fields.state ?? prior?.state ?? [],
    next: fields.next ?? prior?.next ?? [],
    references,
    ...(spilled ? { spilled } : {}),
  }
  // The reply language is the main model's too: under generation a differing one is a proposal.
  const standing = settleReply(undefined, prior?.replyLanguage, false)
  if (!replace && standing !== undefined && fields.replyLanguage !== undefined && namedReply(fields.replyLanguage)?.toLowerCase() !== standing.toLowerCase())
    proposal.replyLanguage = fields.replyLanguage.trim()
  const proposed = Object.keys(proposal).length ? proposal : undefined
  const proseDrift = proseDriftOf(working, fields.objective, prior, priorRules, replace)
  const handoff: Handoff = { archive, working, retiredConstraints, replaced, refused, ...(resent.length ? { resent } : {}), ...(restored.length ? { restored } : {}),
    ...(proposed ? { proposed } : {}), ...(merged.length ? { merged } : {}), ...(proseDrift.length ? { proseDrift } : {}),
    ...(value.readAs ? { readAs: value.readAs } : {}) }
  return noteDrift ? { ...handoff, noteDrift } : handoff
}

/** A handoff as the shell its validator reads: the committed fields, never its report. */
export const handoffShell = (handoff: Handoff): string =>
  JSON.stringify({ archive: handoff.archive, working: handoff.working, retiredConstraints: handoff.retiredConstraints })

/** The measure of a working state against its ceiling, in budget units. `rendered`
 *  is the whole block, kept rules and all. `size` is the author's — everything
 *  but the kept rules' block and the archive note — headings, references and
 *  gap notices included — because neither is an author of the state's to cut: a
 *  ceiling over the whole block refused a state whose own content fit, by
 *  roughly the rules' weight, every time. `rules` is that block's weight and
 *  `note` the archive note's, heading included: each its own document under the
 *  same ceiling, judged alone. Rendered apart rather than subtracted: the
 *  estimate rounds, and the author's count must reconcile. `sections` are the
 *  author's, weighed for a refusal. */
export function measureWorking(working: WorkingMemory, through: string, gap = false, conclusions?: string):
  { readonly rendered: string; readonly size: number; readonly rules: number; readonly note: number; readonly sections: readonly Section[] } {
  const rendered = renderWorking(working, through, gap, conclusions)
  const bare: WorkingMemory = { ...working, constraints: [] }
  return { rendered, size: tokens(renderWorking(bare, through, gap)), rules: rulesWeight(working), note: tokens(noteBlock(through, conclusions)), sections: sectionsOf(working) }
}

/** The canonical over-budget failure, carried verbatim into the repair prompt.
 *  The size is the generator's own, the kept rules apart — and the archive note
 *  with them when one rides (`note` is its weight); over on its own, it is named
 *  in the same refusal, the one call repairing both. No sections are named when
 *  none is heavy (`sections` is the settled state's). */
export const budgetFailure = (size: number, budget: number, sections: readonly Section[] = [], note = 0): string => {
  const advice = sectionAdvice(size, budget, sections)
  const apart = note > 0 ? "the kept rules and the archive note counted apart" : "the kept rules counted apart"
  return `Working state exceeds its budget (your content ~${size} > ${budget} estimated tokens, ${apart})${advice ? `: ${advice}` : ""}` +
    `${note > budget ? `; the archive note too, over on its own (~${note} > ${budget})` : ""}; active rules were not truncated`
}
/** How an over-long archive note shrinks — the one lever: the cut's conclusions
 *  back to the length their own description sets. */
export const NOTE_LEVER = "keep the cut's conclusions — what you concluded and why, what is ruled out, what is still unsure — at its 150-word target"
/** The refusal when the archive note alone is over the ceiling: the state fits,
 *  and the note is not the compactor's to cut — its conclusions are the record. */
export const noteFailure = (note: number, budget: number): string =>
  `Archive note exceeds its ceiling (~${note} > ${budget} estimated tokens, counted apart from the working state): ${NOTE_LEVER}; nothing was truncated`
const tens = (value: number): number => Math.floor(value / 10) * 10
/** Where a retry sends an over-long note: the overshoot out, then a margin of
 *  200 tokens or half the overshoot, whichever is larger — the state's margin. */
export const noteLanding = (note: number, budget: number): number => tens(note - ((note - budget) + Math.max(200, (note - budget) / 2)))
/** What the retry of a note-refused edit sends: the archive alone, shorter. */
export const noteRetry = (note: number, budget: number): string =>
  `send the archive alone at ~${noteLanding(note, budget)} tokens or less (now ~${note}), leaving the other fields out — they carry from this edit: ${ARCHIVE_ALONE}`
