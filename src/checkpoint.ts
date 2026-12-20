import { createHash } from "node:crypto"
import { object } from "./guards.ts"
import type { Row } from "./memory.ts"
import { questionSource } from "./user-sources.ts"
import { HandoffError, parseHandoff, type Handoff, type HandoffBase, type RuleInput, type WorkingMemory } from "./working.ts"

export type CheckpointInput = {
  readonly archive?: string
  readonly working?: Partial<Omit<WorkingMemory, "constraints">> & { readonly constraints?: readonly (string | RuleInput)[] }
  readonly retire?: readonly { readonly constraint: string; readonly quote: string }[]
}
type Users = Parameters<typeof parseHandoff>[2]
type Archived = Parameters<typeof parseHandoff>[4]
export type Publication = { readonly messageID: string; readonly id: string }
export type Evidence = readonly (readonly [string, string])[]

/** The one whole-edit refusal left to a main author. A thinking model's reasoning
 *  is neither replayed after the cut nor searched, so what it worked out must be
 *  written where the archive keeps it. `{}` is not an edit: it delegates to the
 *  compactor, whose handoff already requires a note. */
export const CONCLUSIONS_REQUIRED = "an authored edit needs archive conclusions: 'Title: <name>' first line, then target 150 words on what you concluded and why, what you ruled out, what is still unsure; re-send with archive, or send {} for compactor generation"

/** What a note says beyond its Title line: a title alone names the episode and
 *  concludes nothing. */
const conclusions = (note: string): string => note.replace(/^(?:Title|标题)[:：][^\r\n]*(?:\r?\n|$)/, "").trim()

/** The words the target counts: a note's body past its Title line, whitespace words. */
export const noteWords = (archive: string): number => (conclusions(archive).match(/\S+/g) ?? []).length

/** Main-model edits use the same canonical merger and constraint proof as generated
 *  handoffs. Resolve quotes against user text — the new rows and the archived
 *  sources of the checkpoint chain — and structured human question replies, never
 *  assistant statements or arbitrary tool output. An unprovable retirement is
 *  refused like any other entry, and a note or prose not in English comes back
 *  as `noteDrift` and `proseDrift`: the caller refuses it by name — no user
 *  message authorizes another language, so the archive is never asked. */
export function parseCheckpoint(input: CheckpointInput, base: HandoffBase | undefined, users: Users, ids: ReadonlySet<string>, archived: Archived = []): Handoff {
  if (!object(input)) throw new HandoffError("Invalid checkpoint edit schema: input must be an object")
  const unknown = Object.keys(input).filter((key) => !["archive", "working", "retire"].includes(key))
  if (unknown.length) throw new HandoffError(`Invalid checkpoint edit schema: unknown ${unknown.join(", ")}; expect archive, working, retire`)
  if (input.retire !== undefined && !Array.isArray(input.retire))
    throw new HandoffError("Invalid checkpoint edit schema: retire must be an array of {constraint, quote}")
  if (input.archive !== undefined && typeof input.archive !== "string") throw new HandoffError("Invalid checkpoint edit schema: archive must be text")
  const note = (input.archive ?? "").trim()
  if (!conclusions(note)) throw new HandoffError(CONCLUSIONS_REQUIRED)
  // A first seed needs only the objective: the other fields start empty, and models
  // habitually omit an empty list. A main model's edit may gather standing rules.
  return parseHandoff(JSON.stringify({ archive: note, working: input.working ?? {}, retiredConstraints: input.retire ?? [] }),
    base, users, ids, archived, true)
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

/** A handoff is authored with the last model request's evidence. Its own sole tool
 *  publication is expected; other results, new rows and edits invalidate the fast path. */
export function changedEvidence(before: Evidence, rows: readonly Row[], publication: Publication, completed = false): string | undefined {
  const ownRows = rows.filter((row) => row.id === publication.messageID), own = ownRows[0]
  const parts = own?.type === "assistant" ? own.content ?? [] : []
  const isOwn = (part: unknown) => object(part) && part.type === "tool" && part.id === publication.id && part.name === "checkpoint_now"
  if (ownRows.length !== 1 || parts.filter(isOwn).length !== 1 ||
      parts.some((part) => !object(part) || !["text", "reasoning"].includes(String(part.type)) && !isOwn(part)))
    return "The checkpoint must be the only tool in its step; its publication could not be isolated."
  const call = parts.find(isOwn) as { state?: { status?: string } }
  if (completed && call.state?.status !== "completed") return "The checkpoint tool did not complete successfully."
  const after = captureEvidence(rows.filter((row) => row.id !== publication.messageID))
  const expected = before.filter(([id]) => id !== publication.messageID)
  if (expected.length !== after.length || expected.some(([id, hash], at) => after[at][0] !== id || after[at][1] !== hash))
    return "Conversation evidence changed after the model authored the edit."
  return undefined
}

// Always-on with the two tool descriptions, this schema stays under the cap
// test/prompts.test.mjs sets. The validator names every defect anyway — an empty
// string, an unknown field — so the schema spends nothing on minLength or on closing
// nested items; only the top-level objects are closed. A constraint is a union with the
// entry first: a consumer that flattens a union to its first branch sees the entry alone,
// and the order is the instruction — the entry is a new rule's shape, a string a
// restatement or the user's own words, which the validator judges.
const text = { type: "string" } as const
const list = { type: "array", items: text } as const
const entry = <P extends Record<string, unknown>>(required: readonly string[], properties: P) => ({ type: "object" as const, required, properties })
export const CHECKPOINT_INPUT = {
  type: "object", additionalProperties: false, properties: {
    archive: { ...text, description: "Required: 'Title: <name>' first line, then target 150 words of conclusions in English: what you concluded and why, ruled out, still unsure — written before working, not a copy of it." },
    working: { type: "object", additionalProperties: false, properties: {
      objective: { ...text, description: "The user's goal in one sentence, in English, kept verbatim across cuts unless the user changes it or it proves wrong; required without prior state." },
      replyLanguage: { ...text, description: "The user's language when it is not English: reply and query recall in it. Blank or \"english\" clears." },
      lanes: { type: "array", description: "Work streams toward the objective — design, implementation, review; resent whole, steps go in next, a single-lane task needs none, recently done lanes stay as the record. Items {lane, status: pending|active|done, doneWhen, evidence}.",
        items: entry(["lane", "status"], { lane: text, status: text, doneWhen: text, evidence: text }) },
      constraints: { type: "array", description: "Standing user rules only — what must still hold once this task ends; already kept across cuts, so send only new ones; task steps, facts and one-off feedback go in state/next.",
        items: { anyOf: [entry(["rule"], {
          rule: { ...text, description: "Your formulation: one imperative of at most ~20 words, self-contained." },
          quote: { ...text, description: "The user's words that state it (archived messages count); merging several rules needs none." },
          replaces: { ...list, description: "Exact standing rules it gathers." },
        }), { type: "string" }] } },
      state: { ...list, description: "Verified facts; label an unverified claim or unsettled approach UNVERIFIED, with the check that settles it. Reference detail (tables, payloads, geometry) lives in a file: keep its path." },
      next: { ...list, description: "Executable steps at named places, never an unanalysed design; an UNVERIFIED item's check comes first." },
      references: { type: "array", maxItems: 3, description: "Episode IDs such as E12, never paths, URLs or call ids.", items: entry(["id", "why"], { id: text, why: text }) },
    } },
    retire: { type: "array", description: "New-user withdrawal of a standing rule: exact old rule plus verbatim user quote.",
      items: entry(["constraint", "quote"], { constraint: text, quote: text }) },
  },
} as const
