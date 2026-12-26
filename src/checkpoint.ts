import { createHash } from "node:crypto"
import { object } from "./guards.ts"
import type { Row } from "./memory.ts"
import { questionSource } from "./user-sources.ts"
import { WHY } from "./outcome.ts"
import { HandoffError, HANDOFF_SCHEMA, isAuthorField, LANE_KEYS, OBJECTIVE_REQUIRED, parseHandoff, readNear, REF_KEYS, ROOT_CHECKS, RULES_FIELD, RULES_FIELD_ALIAS, RULE_KEYS, says,
  type Handoff, type HandoffBase, type ReadAs, type Refused, type RuleInput, type WorkingMemory } from "./working.ts"

export type CheckpointInput = {
  readonly archive?: string
  // `spilled` is the tool's own: written by its plan, never by an author. Rules go by the
  // author's name, `addRules`; the record's `constraints` is an alias, read at the parse boundary.
  readonly working?: Partial<Omit<WorkingMemory, "constraints" | "spilled">> & { readonly addRules?: readonly (string | RuleInput)[]; readonly constraints?: readonly (string | RuleInput)[] }
  readonly retire?: readonly { readonly constraint: string; readonly quote: string }[]
}
type Users = Parameters<typeof parseHandoff>[2]
type Archived = Parameters<typeof parseHandoff>[4]
export type Publication = { readonly messageID: string; readonly id: string }
export type Evidence = readonly (readonly [string, string])[]

/** How every schema refusal of an authored edit opens: an author edits a checkpoint, never a handoff. */
export const EDIT_SCHEMA = "Invalid checkpoint edit schema: "
const ROOT_KEYS: readonly string[] = ["archive", "working", "retire"]

/** The one whole-edit refusal left to a main author. A thinking model's reasoning
 *  is neither replayed after the cut nor searched, so what it worked out must be
 *  written where the archive keeps it. `{}` is not an edit: it delegates to the
 *  compactor, whose handoff already requires a note. */
export const CONCLUSIONS_REQUIRED = "an authored edit needs archive conclusions: 'Title: <name>' first line, then target 150 words on what you concluded and why, what you ruled out, what is still unsure"
/** Its repair, as the parse refuses: the runtime replaces it when the edit's working is kept for the round. */
export const CONCLUSIONS_REPAIR = "; re-send with archive, or send {} for compactor generation"
/** The repair of the one refusal a first seed meets — a working with no objective: the edit
 *  again, with the field added. Never "whole again": that tail sent the same edit back. */
export const OBJECTIVE_REPAIR = "add working.objective to this edit and send it again — the user's goal in one sentence; or send {} for compactor generation"

/** What a note says beyond its Title line: a title alone names the episode and
 *  concludes nothing. */
const conclusions = (note: string): string => note.replace(/^(?:Title|标题)[:：][^\r\n]*(?:\r?\n|$)/, "").trim()

/** An archive nested under working — `{working:{archive}}` — read as the root's when the root
 *  sends none and the value is a note. Done on the raw input, before a base or an aside lends
 *  the root its own archive, so a retry lifts as the first call did; the key leaves working, so
 *  a working left empty composes as an empty one. The read is the handoff's to report; a value
 *  that is no note keeps the named refusal. */
export function liftArchive(input: CheckpointInput): { readonly input: CheckpointInput; readonly readAs?: ReadAs } {
  const nested: unknown = (input.working as Record<string, unknown> | undefined)?.archive
  if (input.archive !== undefined || typeof nested !== "string" || !conclusions(nested.trim())) return { input }
  const { archive: _nested, ...working } = input.working as Record<string, unknown>
  return { input: { ...input, archive: nested, working: working as CheckpointInput["working"] }, readAs: ["working.archive", "archive"] }
}

/** The author's fields that take a list — every one but the objective and the reply language. */
const LIST_KEYS: readonly string[] = ["lanes", "addRules", "constraints", "references", "state", "next"]

/** A list field sent as the JSON text of its list — `state: "[\"one\", \"two\"]"`, twice-encoded
 *  by a client or the model — read as the list it encodes: the first read, on the raw input at
 *  the tool's entry, before the fields are placed, the blank strays swept or a kept edit
 *  composed, so what it yields is judged exactly as the same list sent as an array would be. On
 *  OpenCode 2.6.7 only a list sent at the root reaches the plugin as text — a built-in hook
 *  parses a string where the schema names an array or object, in place, and the root is open
 *  — so the root is read, `retire` with it, and `working` alike for a host without the repair.
 *  Never `archive`, which is prose. The text must parse as a JSON array whole: anything else,
 *  a blank string included, stays as sent for the named refusal. `reads` names each list read
 *  with its count, in the order sent, the root first. */
export function decodeLists(sent: CheckpointInput): { readonly input: CheckpointInput; readonly reads: readonly string[] } {
  const reads: string[] = []
  const decode = (holder: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> => {
    let out: Record<string, unknown> | undefined
    for (const [key, value] of Object.entries(holder)) {
      if (!keys.includes(key) || typeof value !== "string") continue
      let list: unknown
      try { list = JSON.parse(value) } catch { continue }
      if (!Array.isArray(list)) continue
      (out ??= { ...holder })[key] = list
      reads.push(`${key} (${list.length})`)
    }
    return out ?? holder
  }
  const root = decode(sent as Record<string, unknown>, [...LIST_KEYS, "retire"])
  const working = object(sent.working) ? decode(sent.working as Record<string, unknown>, LIST_KEYS) : undefined
  return { input: reads.length === 0 ? sent : (working === undefined ? root : { ...root, working }) as CheckpointInput, reads }
}

/** Whether working holds a field — the rules under either of their names. */
const heldIn = (working: Record<string, unknown> | undefined, key: string): boolean => working !== undefined &&
  (key in working || (key === RULES_FIELD ? RULES_FIELD_ALIAS in working : key === RULES_FIELD_ALIAS && RULES_FIELD in working))

/** A working field sent at the root — `{archive, working, state, next}` — read under working when
 *  working lacks it (a missing or null one is created), and reported; the mirror of liftArchive,
 *  on the raw input for its reasons. A field working already holds stays at the root, for the
 *  refusal that names it twice; a working that is no object, for the refusal that says so. */
export function placeWorking(sent: CheckpointInput): { readonly input: CheckpointInput; readonly readAs?: readonly ReadAs[] } {
  const root = Object.keys(sent).filter(isAuthorField)
  const held = sent.working == null ? {} : object(sent.working) ? sent.working as Record<string, unknown> : undefined
  const moves = held ? root.filter((key) => !heldIn(held, key)) : []
  if (!moves.length) return { input: sent }
  const moved = new Set(moves)
  const rest = Object.fromEntries(Object.entries(sent).filter(([key]) => key !== "working" && !moved.has(key)))
  return { input: { ...rest, working: { ...held, ...Object.fromEntries(moves.map((key) => [key, (sent as Record<string, unknown>)[key]])) } } as CheckpointInput,
    readAs: moves.map((key) => [key, `working.${key}`] as const) }
}

const RETIRE_KEYS = ["constraint", "quote", "messageID"] as const
/** The keys an entry takes, by the field that holds it. */
const ENTRY_KEYS: Readonly<Record<string, readonly string[]>> = { [RULES_FIELD]: RULE_KEYS, [RULES_FIELD_ALIAS]: RULE_KEYS, lanes: LANE_KEYS, references: REF_KEYS, retire: RETIRE_KEYS }
/** An unknown key whose value says nothing — null, blank or [] — at any level of an edit, the
 *  root and `working` first of all: dropped and named among the refused, in the order sent, never
 *  read as the field it sits near (`lannes: []` read as `lanes` would clear them: an edit replaces
 *  a list). A stray with a value keeps the refusal: what it meant to say is lost on admission. On
 *  the raw input, like liftArchive, so a retry and a composed edit sweep as the first call did. */
export function dropBlankStrays(sent: CheckpointInput): { readonly input: CheckpointInput; readonly dropped: Refused[] } {
  const dropped: Refused[] = []
  const sweep = (holder: Record<string, unknown>, allowed: (key: string) => boolean, place: string): Record<string, unknown> => Object.fromEntries(Object.entries(holder).flatMap(([key, value]) => {
    if (allowed(key) || says(value)) return [[key, value]]
    dropped.push({ kind: "key", value: place + key, reason: WHY.blank })
    return []
  }))
  const named = (keys: readonly string[]) => (key: string) => keys.includes(key)
  /** A level's own unknown keys, then its lists' entries, each swept where it is an object. */
  const level = (holder: Record<string, unknown>, allowed: (key: string) => boolean, place: string): Record<string, unknown> => {
    const swept = sweep(holder, allowed, place)
    for (const [key, value] of Object.entries(swept)) {
      const takes = allowed(key) ? ENTRY_KEYS[key] : undefined
      if (takes && Array.isArray(value)) swept[key] = value.map((item, at) => object(item) ? sweep(item, named(takes), `${place}${key}[${at}].`) : item)
    }
    return swept
  }
  const input = level(sent as Record<string, unknown>, named(ROOT_KEYS), "") as CheckpointInput
  if (object(sent.working)) (input as Record<string, unknown>).working = level(sent.working as Record<string, unknown>, isAuthorField, "working.")
  return { input, dropped }
}

/** The words the target counts: a note's body past its Title line, whitespace words. */
export const noteWords = (archive: string): number => (conclusions(archive).match(/\S+/g) ?? []).length

/** Main-model edits use the same canonical merger and constraint proof as generated
 *  handoffs. Resolve quotes against user text — the new rows and the archived
 *  sources of the checkpoint chain — and structured human question replies, never
 *  assistant statements or arbitrary tool output. An unprovable retirement is
 *  refused like any other entry, and a note or prose not in English comes back
 *  as `noteDrift` and `proseDrift`: the caller refuses it by name — no user
 *  message authorizes another language, so the archive is never asked.
 *
 *  A stray key refuses the whole edit by name. The tool's schema is open for it
 *  (CHECKPOINT_INPUT): the host deletes an unlisted key of a closed object without a
 *  word whenever the object's required list is met, which here is always, so a
 *  misspelled or misplaced key would vanish before this function saw it. */
export function parseCheckpoint(sent: CheckpointInput, base: HandoffBase | undefined, users: Users, ids: ReadonlySet<string>, archived: Archived = []): Handoff {
  if (!object(sent)) throw new HandoffError(`${EDIT_SCHEMA}input must be an object`)
  // A key near a root key is read as it first, when its value is the key's own shape; the read is the handoff's to report.
  const read = readNear(sent, ROOT_CHECKS), input = read.fields as CheckpointInput
  // A working field sent at the root is the edit misplaced, said with its repair; anything else is unknown.
  // A working that is no object is named in the same refusal: the field sent under it would be refused again.
  const root = Object.keys(input).filter((key) => !ROOT_KEYS.includes(key))
  const misplaced = root.filter(isAuthorField), unknown = root.filter((key) => !isAuthorField(key))
  const held = object(input.working) ? input.working as Record<string, unknown> : undefined
  if (root.length) throw new HandoffError(EDIT_SCHEMA + [
    ...misplaced.map((key) => heldIn(held, key)
      ? `${key} is sent at the root and under working: send it once, under working` : `${key} is a working field: send it under working`),
    ...(input.working != null && !held ? ["working must be an object"] : []),
    ...(unknown.length ? [`unknown ${unknown.join(", ")}; expect archive, working, retire`] : []),
  ].join("; "))
  if (input.retire !== undefined && !Array.isArray(input.retire)) throw new HandoffError(`${EDIT_SCHEMA}retire must be an array of {constraint, quote}`)
  if (input.archive !== undefined && typeof input.archive !== "string") throw new HandoffError(`${EDIT_SCHEMA}archive must be text`)
  if (input.working != null && !object(input.working)) throw new HandoffError(`${EDIT_SCHEMA}working must be an object`)
  // A root key sent under working, and the tool's own field: an edit's working is adopted, not merged.
  const under = Object.keys(input.working ?? {}), atRoot = under.find((key) => ROOT_KEYS.includes(key))
  if (atRoot) throw new HandoffError(`${EDIT_SCHEMA}${atRoot} is a root key: send it beside working, not under it`)
  if (under.includes("spilled")) throw new HandoffError(`${EDIT_SCHEMA}working.spilled is the tool's own, carried from the base: send the edit without it`)
  // A note written with a literal `\n` and no line break of its own: the two characters read as
  // the breaks they name, and the read is reported — else its Title line runs the whole note,
  // which then concludes nothing.
  const written = (input.archive ?? "").trim(), literal = !/[\r\n]/.test(written) && written.includes("\\n") ? ["\\n in the archive", "line breaks"] as const : undefined
  const note = literal ? written.replace(/\\n/g, "\n") : written
  if (!conclusions(note)) throw new HandoffError(CONCLUSIONS_REQUIRED + CONCLUSIONS_REPAIR)
  // A first seed needs only the objective: the other fields start empty, and models
  // habitually omit an empty list. A main model's edit may gather standing rules.
  // A blank objective is not sent: it carries from the prior state as an omitted one does, and
  // at a first seed it is the one refusal — with its repair for the author, who reads a refusal
  // once. The compactor's own feedback stays bare: it retries itself.
  const working = input.working && typeof input.working.objective === "string" && !input.working.objective.trim() ? { ...input.working, objective: undefined } : input.working
  try {
    const handoff = parseHandoff(JSON.stringify({ archive: note, working: working ?? {}, retiredConstraints: input.retire ?? [] }), base, users, ids, archived, true)
    const readAs = [...(read.readAs ?? []), ...(handoff.readAs ?? []), ...(literal ? [literal] : [])]
    return readAs.length ? { ...handoff, readAs } : handoff
  } catch (error) {
    if (!(error instanceof HandoffError)) throw error
    const message = error.message.startsWith(HANDOFF_SCHEMA) ? EDIT_SCHEMA + error.message.slice(HANDOFF_SCHEMA.length) : error.message
    throw new HandoffError(message.endsWith(OBJECTIVE_REQUIRED) ? `${message}: ${OBJECTIVE_REPAIR}` : message)
  }
}

/** Hash semantic evidence, not mutable timing, billing or provider bookkeeping.
 *  User/tool payload keys remain untouched, including keys named time or tokens. */
function evidence(row: Row): unknown {
  const data = row as Row & Record<string, unknown>
  if (row.type === "assistant") return { id: row.id, type: row.type, content: (row.content ?? []).flatMap((part) => {
    if (!object(part) || part.type === "reasoning") return []
    if (part.type === "text") return [{ type: part.type, text: part.text }]
    if (part.type !== "tool" || !object(part.state)) return [part]
    const source = questionSource(part)
    return [{ type: part.type, id: part.id, name: part.name, executed: part.executed,
      state: { status: part.state.status, input: part.state.input, content: part.state.content, error: part.state.error,
        ...(source ? { answers: source.answers } : {}) } }]
  }) }
  if (row.type === "compaction") return { id: row.id, type: row.type, status: row.status, summary: row.summary,
    native: data.native, recent: object(data.metadata) ? data.metadata.recent : undefined }
  const { time: _time, metadata: _metadata, ...facts } = data
  return { ...facts, ...(row.type === "shell" && object(data.metadata) ? { background: data.metadata.background } : {}) }
}

export function captureEvidence(rows: readonly Row[]): Evidence {
  return rows.filter((row) => row.type !== "idle" && !(row.type === "compaction" && row.status !== "completed"))
    .map((row) => [row.id, createHash("sha256").update(JSON.stringify(evidence(row))).digest("hex")] as const)
}

/** One tool part of the step beside the checkpoint call, kept as the record proves it. */
type Sibling = { readonly id: string; readonly name: string; readonly input: string }
/** A step as a staging records it: the row, the checkpoint call, and every other tool part of
 *  that row, whatever it is. The cut judges each recorded step whole or regenerates. */
export type Step = { readonly messageID: string; readonly id: string; readonly siblings: readonly Sibling[] }

/** The input keys the live store holds for a built-in file edit or write. */
const FILE_EDIT: Readonly<Record<string, readonly string[]>> = { edit: ["path", "oldString", "newString"], write: ["path", "content"] }
/** The repair of every refusal a step earns: the edit again, where nothing sits beside it. */
export const AGAIN = "; send the checkpoint again as the only call of a step."
const toolParts = (row: Row | undefined): Record<string, unknown>[] =>
  row?.type === "assistant" ? (row.content ?? []).filter((part): part is Record<string, unknown> => object(part) && part.type === "tool") : []
const inputHash = (input: unknown): string => createHash("sha256").update(JSON.stringify(input)).digest("hex")

/** A tool part beside the checkpoint: what the record keeps of it, or why the step cannot carry
 *  a cut. A part still streaming holds its input as text, so it is refused, never hashed. */
function beside(part: Record<string, unknown>): Sibling | string {
  const { id, name } = part, state = object(part.state) ? part.state : {}, input = state.input
  if (typeof name !== "string" || typeof id !== "string" || !Object.hasOwn(FILE_EDIT, name)) return `the ${String(name)} beside it is not a file edit or write${AGAIN}`
  const keys = FILE_EDIT[name]
  if (!object(input)) return `the ${name} beside it is still streaming${AGAIN}`
  if (!keys.every((key) => typeof input[key] === "string")) return `the ${name} beside it is not a file edit or write${AGAIN}`
  if (state.status === "error") return `the ${name} beside it failed${AGAIN}`
  return { id, name, input: inputHash(input) }
}

/** The record of the step that holds this checkpoint call, or why the edit cannot ride a staged
 *  cut. The step is staged as a whole: beside exactly one checkpoint call, every other tool
 *  part is a built-in file edit or write whose input is in and that has not failed. Anything
 *  else — a shell, a read, a failed edit, a second checkpoint — leaves the cut to the compactor. */
export function stagedStep(rows: readonly Row[], publication: Publication): { readonly step: Step } | { readonly reason: string } {
  const own = rows.filter((row) => row.id === publication.messageID)
  if (own.length !== 1) return { reason: own.length ? "its step is duplicated in the transcript." : "its step is not in the transcript yet." }
  const parts = toolParts(own[0]), calls = parts.filter((part) => part.name === "checkpoint_now")
  if (calls.length !== 1 || calls[0].id !== publication.id)
    return { reason: calls.length > 1 ? `another checkpoint call shares this step${AGAIN}` : "its publication could not be isolated in its step." }
  const siblings: Sibling[] = []
  for (const part of parts) {
    if (part === calls[0]) continue
    const judged = beside(part)
    if (typeof judged === "string") return { reason: judged }
    siblings.push(judged)
  }
  return { step: { messageID: publication.messageID, id: publication.id, siblings } }
}

/** Why a recorded step can no longer carry its staging, naming the step and the call beside
 *  it; undefined when every step is whole. Its row is found exactly once, its checkpoint call
 *  completed, and its tool parts its checkpoint and the siblings it recorded, no more — each
 *  completed, with the name and the input it had. */
export function stepFailure(rows: readonly Row[], steps: readonly Step[]): string | undefined {
  for (const [at, step] of steps.entries()) {
    const place = `step ${at + 1}: `
    const own = rows.filter((row) => row.id === step.messageID)
    if (own.length !== 1) return `${place}its row is ${own.length ? "duplicated" : "gone"}`
    const parts = toolParts(own[0]), call = parts.find((part) => part.id === step.id), others = parts.filter((part) => part.id !== step.id)
    if (!call || call.name !== "checkpoint_now" || !object(call.state) || call.state.status !== "completed")
      return `${place}the checkpoint call did not complete successfully`
    for (const kept of step.siblings) {
      const part = others.find((item) => item.id === kept.id), state = part && object(part.state) ? part.state : undefined
      if (!part || part.name !== kept.name || state?.status !== "completed" || !object(state.input) || inputHash(state.input) !== kept.input)
        return `${place}the ${kept.name} beside it ${!part ? "is gone" : state?.status === "error" ? "failed" : state?.status !== "completed" ? "did not complete" : "changed"}`
    }
    if (others.length !== step.siblings.length) return `${place}its tool calls changed after staging`
  }
  return undefined
}

/** A handoff is authored with the last model request's evidence; other results, new rows and
 *  edits invalidate the fast path. The publication row is outside the comparison: it did not
 *  exist at that build, and its step is judged by stepFailure. */
export function changedEvidence(before: Evidence, rows: readonly Row[], publication: Publication): string | undefined {
  const after = captureEvidence(rows.filter((row) => row.id !== publication.messageID))
  const expected = before.filter(([id]) => id !== publication.messageID)
  if (expected.length !== after.length || expected.some(([id, hash], at) => after[at][0] !== id || after[at][1] !== hash))
    return "Conversation evidence changed after the model authored the edit."
  return undefined
}

// Always-on with the two tool descriptions, this schema stays under the cap
// test/prompts.test.mjs sets. The validator names every defect anyway — an empty
// string, an unknown field — so the schema spends nothing on minLength, and nothing is
// closed: the host deletes an unlisted key of a closed object without a word whenever
// the object's required list is met, which here is always, so until 0.47.0 a misspelled
// or misplaced key never reached the refusal that names it. Open, it does, and the whole
// edit is refused by name. A constraint is a union with the entry first: a consumer that
// flattens a union to its first branch sees the entry alone, and the order is the
// instruction — the entry is a new rule's shape, a string a restatement or the user's own
// words, which the validator judges.
const text = { type: "string" } as const
const list = { type: "array", items: text } as const
const entry = <P extends Record<string, unknown>>(required: readonly string[], properties: P) => ({ type: "object" as const, required, properties })
export const CHECKPOINT_INPUT = {
  type: "object", properties: {
    archive: { ...text, description: "Required unless an edit of this round since the last cut carries one: 'Title: <name>' first line, then target 150 words of conclusions in English: what you concluded and why, ruled out, still unsure — written before working, not a copy of it." },
    working: { type: "object", properties: {
      // 0.62.0: said as send-only-to-change — *kept verbatim* and *required without prior state* read as the
      // writer's to do, and the objective was echoed back word for word in 412 of 564 edits over a prior state.
      objective: { ...text, description: "The user's goal in one sentence, in English, sent only when the user changes it or it proves wrong; omitted, the prior one carries. Required without prior state." },
      replyLanguage: { ...text, description: "The user's language when it is not English: reply and query recall in it. Blank or \"english\" clears." },
      lanes: { type: "array", description: "Work streams toward the objective — design, implementation, review; resent whole, steps go in next, a single-lane task needs none, recently done lanes stay as the record. Items {lane, status: pending|active|done, doneWhen, evidence}.",
        // Only the name is asked of the host: a status left out, or one no table knows, is refused by name at the parse, so a misspelled key reaches that read.
        items: entry(["lane"], { lane: text, status: text, doneWhen: text, evidence: text }) },
      addRules: { type: "array", description: "New standing user rules only — ones the user stated that are not kept yet; kept rules carry over unsent, so leave them out; task steps, facts and one-off feedback go in state/next.",
        items: { anyOf: [entry(["rule"], {
          rule: { ...text, description: "Your formulation: one imperative of at most ~20 words, self-contained." },
          quote: { ...text, description: "The user's words that state it (archived messages count); merging several rules needs none." },
          replaces: { ...list, description: "Exact standing rules it gathers." },
        }), { type: "string", description: "The user's own words copied from one user message, never a formulation — what it locates becomes the rule." }] } },
      state: { ...list, description: "Verified facts; label an unverified claim or unsettled approach UNVERIFIED, with the check that settles it. Reference detail (tables, payloads, geometry) lives in a file: keep its path." },
      next: { ...list, description: "Executable steps at named places, never an unanalysed design; an UNVERIFIED item's check comes first; a step waiting on a subagent or background job names its id and what its result decides." },
      references: { type: "array", description: "Episode IDs such as E12, never paths, URLs or call ids; at most three are kept.", items: entry(["id", "why"], { id: text, why: text }) },
    } },
    retire: { type: "array", description: "New-user withdrawal of a standing rule: exact old rule plus verbatim user quote.",
      items: entry(["constraint", "quote"], { constraint: text, quote: text }) },
  },
} as const
