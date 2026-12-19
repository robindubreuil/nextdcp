import { tokens } from "./tokens.ts"
import { object } from "./guards.ts"
import { echoesRule, matchSource, userSources, type SourceRow, type UserSource } from "./user-sources.ts"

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
/** An entry that only re-sent a standing rule: the author's wording, and the rule that stands for it. */
export type Resent = { readonly rule: string; readonly standing: string }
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
  readonly lanes?: readonly Lane[]
  readonly constraints: readonly Rule[]
  readonly state: readonly string[]
  readonly next: readonly string[]
  readonly references: readonly { readonly id: string; readonly why: string }[]
}
export type Retirement = { readonly constraint: string; readonly messageID: string; readonly quote: string }
/** The state a handoff continues, in a checkpoint record's shape: its structured
 *  working state, or only the standing rules that survived a native checkpoint.
 *  The memory resolved at a cut is passed as is — a bare working state would
 *  read as constraints alone. `retired` are rules an earlier edit of the same
 *  round already withdrew: they stay withdrawn, and a re-send is refused. */
export type HandoffBase = { readonly working?: WorkingMemory; readonly constraints?: readonly (string | Rule)[]; readonly retired?: readonly Retirement[] }
export type Handoff = {
  readonly archive: string
  readonly working: WorkingMemory
  readonly retiredConstraints: readonly Retirement[]
  /** Standing rules this handoff gathered into the rules that replace them. */
  readonly replaced: readonly Replacement[]
  /** Entries that only re-sent standing rules, reworded or not: what the author
   *  sent, and the rule that already stands for it. Absent when nothing was. */
  readonly resent?: readonly Resent[]
  /** Entries the author sent that were not admitted. An unprovable rule, a
   *  retirement without its proof, an unknown reference or an unreadable lane is
   *  dropped and named here; it never fails the handoff. */
  readonly refused: readonly Refused[]
  /** The archive note is not in the language of the user's messages. The rest of
   *  the handoff stands: a main-authored edit is refused for it, a generated one
   *  loses only its note. */
  readonly drift?: true
}
export type Refused = { readonly kind: "constraint" | "reference" | "retirement" | "lane"; readonly value: string; readonly reason: string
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
  refused.map((item) => `${item.kind} "${item.value}" (${item.reason})`).join("; ")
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
export const QUEUED = "its quote is in the message being admitted, not yet a row of this cut; the next cut can prove it"
/** Whether a quote the cut's rows do not hold is in the prompt whose admission this
 *  cut precedes: `admitting`, one source with no row of its own. The user's own
 *  words, yet no proof here, so what quotes them is dropped without alarm, for the
 *  next cut to prove. As in the corpus, a quote that echoes a standing rule's
 *  wording counts only where the user wrote exactly that. */
const inQueued = (admitting: readonly UserSource[], quote: string, echoes: boolean): boolean => !!matchSource(admitting, quote, undefined, !echoes)
/** The language refusal, named: carried verbatim into a main model's answer. */
export const LANGUAGE_FAILURE = "Archive note must stay in the language of the user's messages: no user message is CJK prose, but the note mostly is"
/** Why a quote that copies a rule's wording is refused: it is the author's
 *  memory of the rule, not the user's words, so it proves nothing. */
const ECHO = "it repeats a standing rule's wording — quote the user's own words"
/** Whether a handoff asks for the archive before its verdict stands: a rule it
 *  could not prove, or a note whose language no recorded user message supports.
 *  A waiting rule asks for nothing: the message it quotes is no row, so the
 *  archive cannot hold it. */
export const needsArchive = (handoff: Handoff): boolean => handoff.drift === true || handoff.refused.some((item) => item.kind === "constraint" && !item.queued)
/** A main model's edit, or a staged one re-judged at the cut, is refused for a
 *  drifting note: its author is in the loop and can write the note again. The
 *  compactor loop never sees this refusal — it repairs, then salvages. */
export const anchored = (handoff: Handoff): Handoff => {
  if (handoff.drift) throw new HandoffError(LANGUAGE_FAILURE)
  return handoff
}
const text = (value: unknown): value is string => typeof value === "string" && !!value.trim()
const list = (value: unknown): value is string[] => Array.isArray(value) && value.every(text)
const keys = (value: Record<string, unknown>, expected: readonly string[]) => Object.keys(value).every((key) => expected.includes(key))
const source = (value: unknown): value is UserSource => object(value) && keys(value, ["id", "text"]) && text(value.id) && text(value.text)
/** One entry as an author sends it: a quote alone, or a formulated rule with the
 *  user's words behind it and the standing rules it gathers. */
const ruleInput = (value: unknown): value is string | RuleInput => text(value) || (object(value) && keys(value, ["rule", "quote", "replaces", "messageID", "sources"]) &&
  text(value.rule) && (value.quote === undefined || text(value.quote)) && (value.replaces === undefined || list(value.replaces)) &&
  (value.messageID === undefined || typeof value.messageID === "string") && (value.sources === undefined || (Array.isArray(value.sources) && value.sources.every(source))))

const validField = {
  objective: (value: unknown): value is string => text(value),
  constraints: (value: unknown): value is (string | RuleInput)[] => Array.isArray(value) && value.every(ruleInput),
  // Only a lanes field that is no list fails the handoff; each lane is admitted on its own.
  lanes: (value: unknown): value is unknown[] => Array.isArray(value),
  state: (value: unknown): value is string[] => list(value),
  next: (value: unknown): value is string[] => list(value),
  references: (value: unknown): value is WorkingMemory["references"] =>
    Array.isArray(value) && value.every((ref) => object(ref) && keys(ref, ["id", "why"]) && text(ref.id) && text(ref.why)),
} as const

/** Every field a working state can hold. A reader shows these and no others:
 *  one stored beyond them was written by another build, and is named, not skipped silently. */
export const WORKING_FIELDS: readonly string[] = Object.keys(validField)

/** Per-field shape failures, named: the offending key and its accepted shape. */
const fieldProblems = (fields: Record<string, unknown>): string[] => {
  // Keyed by the shared list: a field admitted without a message here fails the typecheck, not a handoff as "unknown".
  const shape: Record<keyof typeof validField, string> = { objective: "must be text", lanes: "must be a list of lanes {lane, status: pending|active|done, doneWhen?, evidence?} or of lane names",
    constraints: "must be a list of rules {rule, quote?, replaces?} or user quotes", state: "must be a string list",
    next: "must be a string list", references: "must be a list of {id, why} pairs" }
  return Object.keys(fields).map((key) => key in shape
    ? validField[key as keyof typeof validField](fields[key]) ? undefined : `${key} ${shape[key as keyof typeof validField]}`
    : `unknown field ${key}`).filter((problem): problem is string => problem !== undefined)
}

/** A lane's status as an author sends it: read past case, separators and the
 *  vocabulary every other plan tool trained into models (completed, in_progress).
 *  One no table knows — another language's word above all — is pending, the
 *  safer error: a done lane shown open costs a re-check, an open lane shown done
 *  skips work. */
const STATUSES: Readonly<Record<string, Lane["status"]>> = { pending: "pending", todo: "pending", planned: "pending", queued: "pending",
  active: "active", current: "active", inprogress: "active", done: "done", complete: "done", completed: "done", finished: "done" }
const statusOf = (value: unknown): Lane["status"] => STATUSES[String(value ?? "").toLowerCase().replace(/[\s_-]+/g, "")] ?? "pending"

/** One lane as its author sent it, admitted on its own: a bare string is a lane
 *  merely listed; anything without a readable name is refused and named, never
 *  fatal to the rest of the handoff. */
const laneOf = (item: unknown, refused: Refused[]): Lane | undefined => {
  if (text(item)) return { lane: item.trim(), status: "pending" }
  if (!object(item) || !text(item.lane)) {
    refused.push({ kind: "lane", value: JSON.stringify(item) ?? String(item), reason: "no lane name" })
    return undefined
  }
  const clause = (value: unknown) => (text(value) ? value.trim() : undefined), doneWhen = clause(item.doneWhen), evidence = clause(item.evidence)
  return { lane: item.lane.trim(), status: statusOf(item.status), ...(doneWhen ? { doneWhen } : {}), ...(evidence ? { evidence } : {}) }
}

/** The lanes a handoff leaves, by author. A lane keeps what an earlier cut wrote
 *  for the lane of that name — its doneWhen until done, its evidence once done —
 *  whatever a trimmed resend leaves out. A name is read as the objective is, past
 *  case, spacing and a closing mark, so a resend's spelling never forks one lane
 *  into two: a merge keeps the spelling the lane was opened with, a main-authored
 *  edit's stands. Such an edit replaces the list as every list does; a generated
 *  handoff, stateless and writing under a budget, only moves lanes between
 *  statuses: one it names is updated or added, an open one it does not name is
 *  kept, a done one it does not name is pruned. */
const settleLanes = (sent: readonly unknown[] | undefined, prior: readonly Lane[], replace: boolean, refused: Refused[]): readonly Lane[] => {
  if (sent === undefined) return prior
  const named = new Map(prior.map((lane) => [wording(lane.lane), lane])), lanes = new Map<string, Lane>()
  for (const item of sent) {
    const lane = laneOf(item, refused)
    if (!lane) continue
    const key = wording(lane.lane)
    if (lanes.has(key)) { refused.push({ kind: "lane", value: lane.lane, reason: "a second entry for the same lane" }); continue }
    const was = named.get(key), name = was && !replace ? was.lane : lane.lane
    if (lane.status === "done") {
      const evidence = lane.evidence ?? was?.evidence
      lanes.set(key, evidence ? { lane: name, status: "done", evidence } : { lane: name, status: "done" })
    } else {
      const doneWhen = lane.doneWhen ?? was?.doneWhen
      lanes.set(key, doneWhen ? { lane: name, status: lane.status, doneWhen } : { lane: name, status: lane.status })
    }
  }
  if (replace) return [...lanes.values()]
  const known = new Set(prior.map((lane) => wording(lane.lane)))
  return [...prior.flatMap((lane) => lanes.get(wording(lane.lane)) ?? (lane.status === "done" ? [] : [lane])),
    ...[...lanes.values()].filter((lane) => !known.has(wording(lane.lane)))]
}

/** The objective's wording, past what no rewording is: case, spacing and a
 *  closing mark. */
const wording = (value: string) => value.trim().replace(/\s+/g, " ").replace(/[.!。！？?]+$/u, "").toLowerCase()

/** What a handoff did to the objective and the lanes — said once, in a main
 *  author's result and in the cut's note, as what was dropped is: the
 *  objective's wording changed; open lanes left the plan, which only a
 *  main-authored edit can make happen; a lane was marked done without what
 *  verified it. */
export function laneFindings(before: WorkingMemory | undefined, after: WorkingMemory): string[] {
  const was = lanesOf(before), now = lanesOf(after), findings: string[] = []
  if (before && wording(before.objective) !== wording(after.objective)) {
    const open = now.filter((lane) => lane.status !== "done").length
    findings.push(`Objective reworded — was: "${before.objective}".` + (open ? ` Its ${open} open lane${open === 1 ? " was" : "s were"} kept.` : ""))
  }
  // Lanes are compared as they merge, by their name's wording: a respelling leaves none behind.
  const kept = new Set(now.map((lane) => wording(lane.lane)))
  const left = was.filter((lane) => lane.status !== "done" && !kept.has(wording(lane.lane)))
  if (left.length) findings.push(`Open lanes that left the plan: ${left.map((lane) => lane.lane).join("; ")}.`)
  const stood = new Map(was.map((lane) => [wording(lane.lane), lane]))
  const unproven = now.filter((lane) => lane.status === "done" && !lane.evidence && stood.get(wording(lane.lane))?.status !== "done")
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
export function renderWorking(working: WorkingMemory, through: string, gap = false, conclusions?: string): string {
  const section = (name: string, items: readonly string[]) => items.length ? `\n\n${name}:\n${items.map((item) => `- ${item}`).join("\n")}` : ""
  // Objective first, the lanes second: the broader objective and the current lane are the first lines read.
  return `## Current working state\nObjective: ${working.objective}` + section("Lanes", lanesOf(working).map(laneLine)) +
    section("User constraints", working.constraints.map((item) => asRule(item).rule)) + section("State", working.state) +
    section("Next", working.next) + section("References", working.references.map((ref) => `${ref.id}: ${ref.why}`)) +
    (conclusions?.trim() ? `\n\nConclusions of the last cut (${through}):\n${conclusions.trim()}` : "") +
    `\n\nOlder episodes and exact evidence: recall id=catalog; search: recall(query).` +
    (gap ? " Some original history was not archived; recall reports these gaps." : "")
}

/** Detect prose drift, not an identifier or punctuation in an otherwise English
 *  note. Code spans and paths are evidence; only predominantly CJK prose counts.
 *  The Title word itself is no evidence either way. */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const cjkProse = (value: string): boolean => {
  const prose = value.replace(/^(?:Title|标题)[:：][\t ]*/, "").replace(/`[^`]*`/g, "").replace(/\S*(?:[/\\]|\.[\p{L}\p{N}_])\S*/gu, "")
  const letters = prose.match(/\p{L}/gu) ?? []
  const cjk = letters.filter((letter) => CJK.test(letter)).length
  return cjk > 0 && cjk * 2 >= letters.length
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
  if (!object(value)) return "Handoff has an invalid handoff schema: top level must be an object"
  const problems: string[] = []
  const unknown = Object.keys(value).filter((key) => !["archive", "working", "retiredConstraints"].includes(key))
  if (unknown.length) problems.push(`unknown top-level ${unknown.join(", ")}`)
  if (!text(value.archive)) problems.push("archive must be text")
  if (value.working !== undefined && !object(value.working)) problems.push("working must be an object")
  if (value.retiredConstraints !== undefined && !Array.isArray(value.retiredConstraints)) problems.push("retiredConstraints must be an array")
  return `Handoff has an invalid handoff schema: ${problems.join("; ")}`
}

/** Parse a model response shell (fence-stripped): archive note, working object, retirements. */
function parseShell(raw: string): { archive: string; working: Record<string, unknown>; retiredConstraints: unknown[] } {
  const stripped = raw.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, "$1")
  let value: unknown
  try { value = JSON.parse(stripped) } catch { value = extractObject(stripped) }
  if (value === undefined) throw new HandoffError("Handoff did not contain valid JSON")
  if (!object(value)) throw new HandoffError(shellProblem(value))
  const archive = value.archive, working = value.working, retiredConstraints = value.retiredConstraints
  if (!text(archive) || !keys(value, ["archive", "working", "retiredConstraints"])) throw new HandoffError(shellProblem(value))
  if (working !== undefined && !object(working)) throw new HandoffError(shellProblem(value))
  if (retiredConstraints !== undefined && !Array.isArray(retiredConstraints)) throw new HandoffError(shellProblem(value))
  // An omitted working object or retirement list is an empty one: a model that
  // sent nothing to change meant exactly that, not a malformed handoff.
  return { archive, working: working ?? {}, retiredConstraints: retiredConstraints ?? [] }
}

/** The new episode's note: titled, and — when it is CJK prose — anchored in a
 *  user message. Only what the user wrote counts: a state or summary a model
 *  wrote cannot authorize a language. Drift is reported, never thrown: the
 *  compactor loop repairs and then salvages it; a main model's edit is refused. */
function shellArchive(note: string, corpus: readonly UserSource[]): { readonly archive: string; readonly drift?: true } {
  const archive = titled(note)
  return cjkProse(archive) && !corpus.some((row) => cjkProse(row.text)) ? { archive, drift: true } : { archive }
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
 *  author hears why. `admitting` is the prompt whose admission this cut precedes:
 *  a retirement quoting it is dropped like any other, but as waiting for that
 *  message, not as unproven. */
function shellRetirements(items: readonly unknown[], previous: readonly (string | Rule)[], users: readonly UserSource[], refused: Refused[],
  admitting: readonly UserSource[] = []): Retirement[] {
  const standing = previous.map(asRule), retired = new Set<string>(), withdrawals: Retirement[] = []
  for (const item of items) {
    const value = object(item) && text(item.constraint) ? item.constraint : JSON.stringify(item) ?? String(item)
    const refuse = (reason: string, queued = false) => { refused.push({ kind: "retirement", value, reason, ...(queued ? { queued: true } : {}) }) }
    if (!object(item) || !keys(item, ["constraint", "messageID", "quote"]) || !text(item.constraint) || !text(item.quote) ||
        item.messageID !== undefined && !text(item.messageID)) { refuse("malformed: {constraint, quote} strings, quote non-empty, optional messageID"); continue }
    const { constraint, quote, messageID } = item
    const found = resolveRule(constraint, standing)
    if (!found) { refuse("not a current standing rule"); continue }
    if (found === "ambiguous") {
      refuse(`names several standing rules (${nearRules(constraint, standing).map((one) => `"${one.rule}"`).join("; ")}): use the exact text`); continue
    }
    if (retired.has(found.rule)) { refuse("retired more than once in this handoff"); continue }
    // A quote that repeats a rule's wording is the author's memory, not proof of a withdrawal: it counts only where the user wrote it.
    const echoes = echoesRule(quote, wordingsOf(standing)), user = matchSource(users, quote, messageID, !echoes)
    if (!user) { const waiting = inQueued(admitting, quote, echoes); refuse(waiting ? QUEUED : `quote not found in a user message of this cut${echoes ? `: ${ECHO}` : ""}`, waiting); continue }
    retired.add(found.rule)
    withdrawals.push({ constraint: found.rule, messageID: user.id, quote: user.text })
  }
  return withdrawals
}

/** Case, typography and punctuation fold: the loose identity that two spellings
 *  of one rule share — a dropped final period, a merge of adjacent rules. */
const foldKey = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, " ").trim()

/** The words that carry a rule's meaning. A negation is one word, "not"; the
 *  words left are stemmed, so that "searching" and "search" are one. Digits are
 *  never stemmed: a number is a fact of its own. */
const SPLIT = /[^\p{L}\p{N}]+/u
const token = (text: string): string[] => text.normalize("NFKC").replace(/\u2019/g, "'").toLowerCase()
  .replace(/\bwon't\b/g, "will not").replace(/\bcan't\b/g, "can not").replace(/n't\b/g, " not").split(SPLIT).filter(Boolean)
const NEG = new Set(["not", "no", "never", "none", "nothing", "neither", "nor", "without", "unless", "cannot"])
/** Pure function words. NOT here: modality (must, should, can, may, always, only),
 *  time and condition (if, when, until, before, after, instead) — "ask before
 *  publishing" and "ask after publishing" are two rules. */
const STOP = new Set(("a an the i me my mine myself we us our ours ourselves you your yours yourself he him his himself she her hers herself it its itself they them their theirs themselves " +
  "this that these those who whom whose which what there each every all any some more most many much few several other another " +
  "and or but so such also both either am is are was were be been being do does did done have has had having will would shall " +
  "in on at by for with about against between into through during above below to from up down out off over under of as than onto upon per via among across along around beyond within " +
  "s t re ve ll d m").split(" "))
const stem = (word: string): string => {
  if (!/^\p{L}+$/u.test(word) || word.length < 4) return word
  let kept = word
  if (kept.endsWith("sses")) kept = kept.slice(0, -2)
  else if (kept.endsWith("ies")) kept = `${kept.slice(0, -3)}i`
  else if (!/ss|us|is$/u.test(kept) && kept.endsWith("s")) kept = kept.slice(0, -1)
  if (kept.length >= 6 && kept.endsWith("ing")) kept = kept.slice(0, -3)
  else if (kept.length >= 5 && kept.endsWith("ed")) kept = kept.slice(0, -2)
  if (kept.length >= 5 && kept.endsWith("e")) kept = kept.slice(0, -1)
  if (kept.length > 3 && /(.)\1$/u.test(kept) && !/[aeiou]|ss|ll|ff|zz$/u.test(kept)) kept = kept.slice(0, -1)
  return kept
}
/** The significant words of a text, stemmed, each negation as "not". */
const sig = (text: string): string[] => token(text).map((word) => NEG.has(word) ? "not" : STOP.has(word) ? "" : stem(word)).filter(Boolean)
/** `one` minus `other`, as multisets: what `one` holds that `other` does not. */
const minus = (one: readonly string[], other: readonly string[]): string[] => {
  const left = new Map<string, number>()
  for (const word of other) left.set(word, (left.get(word) ?? 0) + 1)
  return one.filter((word) => { const times = left.get(word) ?? 0; if (times > 0) left.set(word, times - 1); return times === 0 })
}
const digit = (word: string) => /\p{N}/u.test(word)
/** Multiset Dice of two bags of words: twice what they share over their total. */
const dice = (one: readonly string[], other: readonly string[]): number => one.length + other.length ? (2 * (one.length - minus(one, other).length)) / (one.length + other.length) : 0
/** Where a standing rule is proven: its own message, then the proofs of the rules it gathered. */
const proofs = (rule: Rule): UserSource[] => [...(rule.messageID ? [{ id: rule.messageID, text: rule.quote }] : []), ...(rule.sources ?? [])]
const unique = (items: readonly UserSource[]): UserSource[] => items.filter((one, at) => items.findIndex((other) => other.id === one.id && other.text === one.text) === at)
const holds = (long: string, short: string): boolean => { const a = foldKey(long), b = foldKey(short); return !!a && !!b && a.includes(b) }
/** The same proof: one message, and one wording that contains the other. */
const sameProof = (rule: Rule, quote: UserSource): boolean =>
  proofs(rule).some((proof) => proof.id === quote.id && (holds(proof.text, quote.text) || holds(quote.text, proof.text)))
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
/** Whether a formulation re-sends a standing rule, against one of its wordings
 *  (its text, then the texts it gathered). For any proof it must add nothing
 *  and drop no negation, at four fifths Dice; for the proof that proved the rule
 *  it may also cut the rule down, or extend it by at most two words at four
 *  fifths — none of them a scope word, which narrows or widens the rule and
 *  makes another. The standing text always stays, so a cut-down loses nothing. A
 *  rewording proven by the words that proved the rule is the rule again. */
const reSends = (text: string, standing: Rule, quote: UserSource | undefined): boolean => {
  const fresh = sig(text)
  const SCOPE = new Set("only except even unless instead must may can should always own if when until before after".split(" ").map(stem))
  for (const wording of [standing.rule, ...(standing.replaces ?? [])]) {
    const kept = sig(wording), up = minus(fresh, kept), down = minus(kept, fresh)
    if (!fresh.length || !kept.length || !noNewFact(up)) continue
    const overlap = dice(fresh, kept)
    if (!up.length && !down.includes("not") && overlap >= 4 / 5) return true
    if (quote && sameProof(standing, quote) && (!up.length || up.length <= 2 && !down.length && !up.some((word) => SCOPE.has(word)) && overlap >= 4 / 5)) return true
  }
  return false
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

/** Standing rules outlive every handoff until retired. Each entry the author sends
 *  is judged on its own. A rule is the author's formulation, proved by a quote
 *  located in user text — the new cut's or the checkpoints' archived sources — and
 *  pinned there with its message: the proof is kept, never shown, so a paraphrase
 *  cannot stick without its evidence. A bare string is a quote alone, and the
 *  user's pinned words are the rule. An entry that only restates standing rules
 *  adds nothing and needs no proof, for the rules it repeats are proven. Gathering
 *  standing rules into one (`replaces`) is the main model's call alone — a
 *  generated handoff cannot drop them by omission either — and is judged whole
 *  before it takes effect: an entry refused for its proof gathers nothing; a
 *  restatement leaves the standing rule it repeats its text and its proof and
 *  only moves the gather onto it, while a merge of several rules stands as
 *  written, its own quote, and without a gather adds nothing. A rule sent back
 *  with the rules it already gathered restates itself, whoever sends it: only a
 *  gather beyond those is the main model's call. A reworded re-send is reported
 *  the same way, and a formulation that re-sends a standing rule it gathers
 *  nothing from is that rule again whatever its proof: it adds no significant
 *  word over the rule, at four fifths Dice — for the proof that proved the rule
 *  it may also cut it down or extend it by two words. A formulation that gathers
 *  claims a refinement: like any new rule it proves its quote first, in user
 *  words other than the proof that proved the gathered rule. A quote that
 *  repeats a standing rule's wording is the author's memory, not the user's
 *  words: it counts only where the user wrote exactly that. A rule that gathers
 *  nothing and whose quote no message holds is proven by its own words where
 *  the user wrote them. A rule no message proves and no standing rule repeats
 *  is `lost` when dropped: the compactor spends its one repair on it. Anything unprovable
 *  is refused and named, never fatal; what quotes the prompt being admitted
 *  (`admitting`) is refused as waiting for that message, not as unproven. A
 *  source older than the cut keeps a rule reachable after its message left the
 *  context; the cut's own rows still win when both match. */
const mergeConstraints = (previous: readonly (string | Rule)[], retired: ReadonlySet<string>, next: readonly (string | RuleInput)[], corpus: readonly UserSource[], refused: Refused[], replace = false,
  admitting: readonly UserSource[] = []):
  { readonly rules: Rule[]; readonly replaced: Replacement[]; readonly resent: Resent[] } => {
  const standing = previous.map(asRule).filter((item) => !retired.has(item.rule)), replaced: Replacement[] = [], resent: Resent[] = []
  const gone = [...retired].map(foldKey)
  const restating = (key: string) => onlyRules(key, standing.map((item) => foldKey(item.rule)))
  /** The standing rules a strict restatement repeats: the one containing it, or the ones it is assembled from. */
  const repeats = (key: string) => standing.filter((one) => containsRule(foldKey(one.rule), key) || containsRule(key, foldKey(one.rule)))
  // A quote that repeats a standing wording — a rule's own, or one it gathered — is the author's
  // memory, not the user's words: it counts only where the user wrote exactly that.
  const echo = (quote: string) => echoesRule(quote, wordingsOf(standing))
  const locate = (quote: string): UserSource | undefined => matchSource(corpus, quote, undefined, !echo(quote))
  const again = (rule: string, olds: readonly Rule[]) => { for (const old of olds) resent.push({ rule, standing: old.rule }) }
  const retiredAgain = (value: string) => refused.push({ kind: "constraint", value, reason: "retired in this handoff, so not kept" })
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
      if (onlyRules(key, gone)) { retiredAgain(item); continue }
      const matches = standing.filter((one) => reSends(key, one, source))
      if (matches.length) { again(item, matches); continue }
      if (source) standing.push({ rule: source.text, quote: source.text, messageID: source.id })
      else refused.push(unproven(item, item, echo(item) ? `not a quote from a user message: ${ECHO}` : "not a quote from a user message, and no standing rule matches it"))
      continue
    }
    const rule = item.rule.trim(), olds = [...new Set(item.replaces ?? [])]
    // A stored rule sent back whole restates itself: the rules it already gathered are part of it,
    // so they ask for no power. Only a gather beyond those is the main model's call.
    const same = standing.find((one) => one.rule === rule)
    const fresh = olds.filter((old) => !(same?.replaces ?? []).some((done) => foldKey(done) === foldKey(old)))
    if (same && !fresh.length) { again(rule, [same]); continue }
    if (fresh.length && !replace) { refused.push({ kind: "constraint", value: item.rule, reason: "only the main model may replace standing rules" }); continue }
    const found = fresh.map((old) => resolveRule(old, standing))
    if (found.some((one) => !one)) { refused.push({ kind: "constraint", value: item.rule, reason: `gathers a rule that is not standing ("${fresh.filter((_, at) => !found[at]).join('"; "')}")` }); continue }
    if (found.includes("ambiguous")) { refused.push({ kind: "constraint", value: item.rule, reason: `gathers a rule that several standing rules match ("${fresh.filter((_, at) => found[at] === "ambiguous").join('"; "')}")` }); continue }
    const key = foldKey(rule)
    // A rule that stands cannot have been retired in this handoff, whatever part of it was.
    if (!same && onlyRules(key, gone)) { retiredAgain(item.rule); continue }
    // What the rule adds decides whether it needs proof: a restatement repeats proven rules, so
    // the standing rule it repeats stands as it is and takes over the gather; a merge of several
    // stands as written, its own proof; anything else is new, proves its quote first, and only
    // then gathers. Standing rules alone, gathering nothing, add nothing — a merge included.
    const restates = restating(key), kept = same ?? (restates ? standing.find((one) => containsRule(foldKey(one.rule), key)) : undefined)
    const moved = found.filter((one): one is Rule => !!one && one !== "ambiguous" && one !== kept)
    if (restates && !moved.length) { again(rule, repeats(key)); continue }
    const own = restates || moved.length > 1
    // A new formulation that gathers claims a refinement: like any new rule, it proves its quote first.
    const claimed = moved.length > 0 && !own
    const quote = own ? undefined : item.quote === undefined ? ownWords(rule, olds, undefined) : locate(item.quote) ?? ownWords(rule, olds, item.quote)
    // A formulation that only re-sends a rule it does not gather is that rule again, whatever its proof.
    const matches = standing.filter((one) => one !== same && one !== kept && !(moved.length > 1 && moved.includes(one)) && reSends(rule, one, quote))
    // An explicit gather proven by NEW user words is a refinement, and a merge is its own proof: both stand.
    const refined = (one: Rule) => moved.includes(one) && (own || (!!quote && !sameProof(one, quote)))
    if (matches.some((one) => !refined(one)) && (!claimed || quote)) { again(rule, matches); continue }
    // A restatement or a merge of several is its own proof: no message, the rule its own quote.
    const said = own ? { text: rule, id: "" } : quote
    if (!said) {
      refused.push(unproven(item.rule, item.quote, item.quote === undefined ? "no quote: send the user's words that state the rule" : `quote not found in a user message${echo(item.quote) ? `: ${ECHO}` : ""}`))
      continue
    }
    const by = kept?.rule ?? rule, sources = unique([...(kept?.sources ?? []), ...moved.flatMap(proofs)]), texts = moved.map((old) => old.rule)
    for (const old of moved) {
      standing.splice(standing.indexOf(old), 1)
      replaced.push({ by, old: old.rule })
    }
    if (kept) standing[standing.indexOf(kept)] = { ...kept, replaces: [...new Set([...(kept.replaces ?? []), ...texts])], ...(sources.length ? { sources } : {}) }
    else standing.push({ rule, quote: said.text, messageID: said.id, ...(texts.length ? { replaces: texts } : {}), ...(sources.length ? { sources } : {}) })
  }
  return { rules: standing, replaced, resent }
}

/** Validate before committing. A malformed field fails the whole handoff; an
 *  omitted field continues its prior value, or starts empty without one — only
 *  the objective is required then; an unprovable entry is refused and reported.
 *  `archived` are the user sources recorded along the checkpoint chain: they
 *  locate new rules and anchor the note's language, never retirements, which
 *  need a message newer than the cut. `replace` lets a main-authored edit gather
 *  standing rules; a generated handoff never does. `queued` is the prompt whose
 *  admission this cut precedes, when a deferred marker was resumed: it is no row
 *  of this cut and proves nothing here, but an entry quoting it is the user's
 *  own message on its way in — refused as waiting for it, never as an alarm. */
export function parseHandoff(raw: string, base: HandoffBase | undefined, rows: readonly SourceRow[], ids: ReadonlySet<string>, archived: readonly UserSource[] = [], replace = false, queued = ""): Handoff {
  const value = parseShell(raw)
  const problems = fieldProblems(value.working)
  if (problems.length) throw new HandoffError(`Handoff has an invalid handoff schema: ${problems.join("; ")}`)
  const fields = value.working as unknown as Partial<WorkingMemory>, prior = base?.working
  const objective = fields.objective ?? prior?.objective
  if (objective === undefined) throw new HandoffError("Handoff has an invalid handoff schema: working.objective is required because no prior working state can supply it")
  const users = userSources(rows), refused: Refused[] = [], references: { id: string; why: string }[] = []
  const admitting: UserSource[] = queued ? [{ id: "", text: queued }] : []
  const { archive, drift } = shellArchive(value.archive, [...archived, ...users])
  const priorRules = base?.working?.constraints ?? base?.constraints ?? []
  const withdrawn = shellRetirements(value.retiredConstraints, priorRules, users, refused, admitting)
  const earlier = base?.retired ?? [], retiredConstraints = [...earlier, ...withdrawn]
  // At most three references survive, and only to episodes that exist: an invented
  // id is dropped and named rather than failing an otherwise valid handoff.
  for (const ref of fields.references ?? prior?.references ?? []) {
    if (references.some((kept) => kept.id === ref.id)) continue
    if (!ids.has(ref.id)) { refused.push({ kind: "reference", value: ref.id, reason: "not an archived episode id" }); continue }
    if (references.length === 3) { refused.push({ kind: "reference", value: ref.id, reason: "beyond the three references kept" }); continue }
    references.push(ref)
  }
  const { rules, replaced, resent } = mergeConstraints(priorRules, new Set(retiredConstraints.map((item) => item.constraint)), fields.constraints ?? [], [...archived, ...users], refused, replace, admitting)
  const lanes = settleLanes(fields.lanes, lanesOf(prior), replace, refused)
  const working: WorkingMemory = {
    objective,
    ...(lanes.length ? { lanes } : {}),
    constraints: rules,
    state: fields.state ?? prior?.state ?? [],
    next: fields.next ?? prior?.next ?? [],
    references,
  }
  const handoff: Handoff = { archive, working, retiredConstraints, replaced, refused, ...(resent.length ? { resent } : {}) }
  return drift ? { ...handoff, drift } : handoff
}

/** A handoff as the shell its validator reads: the committed fields, never its report. */
export const handoffShell = (handoff: Handoff): string =>
  JSON.stringify({ archive: handoff.archive, working: handoff.working, retiredConstraints: handoff.retiredConstraints })

/** Count the entire rendered working state — headings, preserved constraints,
 *  references, the last cut's conclusions and gap notices — in budget units. */
export function measureWorking(working: WorkingMemory, through: string, gap = false, conclusions?: string): { readonly rendered: string; readonly size: number } {
  const rendered = renderWorking(working, through, gap, conclusions)
  return { rendered, size: tokens(rendered) }
}

/** The canonical over-budget failure, carried verbatim into the repair prompt. */
export const budgetFailure = (size: number, budget: number): string =>
  `Working state exceeds its budget (${size} > ${budget} estimated tokens); active constraints were not truncated`
