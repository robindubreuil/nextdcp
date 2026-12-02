import { tokens } from "./tokens.ts"
import { object } from "./guards.ts"
import { matchSource, userSources, type SourceRow, type UserSource } from "./user-sources.ts"

export const DEFAULT_MEMORY_BUDGET = 2_000
export class HandoffError extends Error {}
export type WorkingMemory = {
  readonly objective: string
  readonly constraints: readonly string[]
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
export type HandoffBase = { readonly working?: WorkingMemory; readonly constraints?: readonly string[]; readonly retired?: readonly Retirement[] }
export type Handoff = {
  readonly archive: string
  readonly working: WorkingMemory
  readonly retiredConstraints: readonly Retirement[]
  /** Entries the author sent that were not admitted. An unprovable rule, a
   *  retirement without its proof, or an unknown reference is dropped and named
   *  here; it never fails the handoff. */
  readonly refused: readonly Refused[]
  /** The archive note is not in the language of the user's messages. The rest of
   *  the handoff stands: a main-authored edit is refused for it, a generated one
   *  loses only its note. */
  readonly drift?: true
}
export type Refused = { readonly kind: "constraint" | "reference" | "retirement"; readonly value: string; readonly reason: string }
/** The report as one sentence fragment: each dropped entry, and why. */
export const refusedNote = (refused: readonly Refused[]): string =>
  refused.map((item) => `${item.kind} "${item.value}" (${item.reason})`).join("; ")
/** The language refusal, named: carried verbatim into a main model's answer. */
export const LANGUAGE_FAILURE = "Archive note must stay in the language of the user's messages: no user message is CJK prose, but the note mostly is"
/** Whether a handoff asks for the archive before its verdict stands: a rule it
 *  could not prove, or a note whose language no recorded user message supports. */
export const needsArchive = (handoff: Handoff): boolean => handoff.drift === true || handoff.refused.some((item) => item.kind === "constraint")
/** A main model's edit, or a staged one re-judged at the cut, is refused for a
 *  drifting note: its author is in the loop and can write the note again. The
 *  compactor loop never sees this refusal — it repairs, then salvages. */
export const anchored = (handoff: Handoff): Handoff => {
  if (handoff.drift) throw new HandoffError(LANGUAGE_FAILURE)
  return handoff
}
/** Compact always-on archive pointer: how many episodes, since when, and how to open them. */
export type Anchor = { readonly count: number; readonly first?: string; readonly last?: string; readonly span?: string }
const text = (value: unknown): value is string => typeof value === "string" && !!value.trim()
const list = (value: unknown): value is string[] => Array.isArray(value) && value.every(text)
const keys = (value: Record<string, unknown>, expected: readonly string[]) => Object.keys(value).every((key) => expected.includes(key))

const validField = {
  objective: (value: unknown): value is string => text(value),
  constraints: (value: unknown): value is string[] => list(value),
  state: (value: unknown): value is string[] => list(value),
  next: (value: unknown): value is string[] => list(value),
  references: (value: unknown): value is WorkingMemory["references"] =>
    Array.isArray(value) && value.every((ref) => object(ref) && keys(ref, ["id", "why"]) && text(ref.id) && text(ref.why)),
} as const

/** Per-field shape failures, named: the offending key and its accepted shape. */
const fieldProblems = (fields: Record<string, unknown>): string[] => {
  const shape: Record<string, string> = { objective: "must be text", constraints: "must be a string list", state: "must be a string list",
    next: "must be a string list", references: "must be a list of {id, why} pairs" }
  return Object.keys(fields).map((key) => key in shape
    ? validField[key as keyof typeof validField](fields[key]) ? undefined : `${key} ${shape[key]}`
    : `unknown field ${key}`).filter((problem): problem is string => problem !== undefined)
}

/** Only the author's explicit Title line names an episode — `Title` or `标题`,
 *  either colon; the note body stays archived. */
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
 *  The handoff ends with one compact archive anchor: episode count, the covered span at
 *  adaptive precision, and how to browse or search — the only always-on archive context.
 *  The latest note holds the author's written conclusions: named, never carried. */
export function renderWorking(working: WorkingMemory, through: string, gap = false, title?: string, anchor?: Anchor): string {
  const section = (name: string, items: readonly string[]) => items.length ? `\n\n${name}:\n${items.map((item) => `- ${item}`).join("\n")}` : ""
  // The latest episode's title is already shown as the boundary; the anchor bounds the other
  // end without repeating it. With no boundary title, name both endpoints.
  let range = ""
  if (anchor?.count) {
    const { first, last } = anchor
    if (title) { if (first && first !== title) range = ` since "${first}"` }
    else if (first && last && first !== last) range = ` "${first}" … "${last}"`
    else if (first || last) range = ` "${first ?? last}"`
  }
  const tail = anchor?.count ? ` — ${anchor.count} episode${anchor.count === 1 ? "" : "s"}${range}${anchor.span ? `, ${anchor.span}` : ""}` : ""
  return `## Current working state\nObjective: ${working.objective}` +
    section("User constraints", working.constraints) + section("State", working.state) +
    section("Next", working.next) + section("References", working.references.map((ref) => `${ref.id}: ${ref.why}`)) +
    `\n\nArchive through ${through}${title ? ` (${title})` : ""}: older tasks and exact evidence are archived${tail}. This cut's conclusions: recall id=catalog ${through}; every episode: recall id=catalog; search: recall(query).` +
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

/** An omission is NOT evidence that a standing instruction stopped applying.
 *  Retirement must be explicit, auditable, and grounded in a new user message,
 *  with its quote pinned to the exact source span. A retirement that fails any
 *  test is refused and named, never fatal: the rule stays, and the author hears
 *  why. */
function shellRetirements(items: readonly unknown[], previous: readonly string[], users: readonly UserSource[], refused: Refused[]): Retirement[] {
  const retired = new Set<string>(), withdrawals: Retirement[] = []
  for (const item of items) {
    const value = object(item) && text(item.constraint) ? item.constraint : JSON.stringify(item) ?? String(item)
    const refuse = (reason: string) => refused.push({ kind: "retirement", value, reason })
    if (!object(item) || !keys(item, ["constraint", "messageID", "quote"]) || !text(item.constraint) || !text(item.quote) ||
        item.messageID !== undefined && !text(item.messageID)) { refuse("malformed: {constraint, quote} strings, quote non-empty, optional messageID"); continue }
    const { constraint, quote, messageID } = item
    if (!previous.includes(constraint)) { refuse("not a current standing rule"); continue }
    if (retired.has(constraint)) { refuse("retired more than once in this handoff"); continue }
    const user = matchSource(users, quote, messageID)
    if (!user) { refuse("quote not found in a user message of this cut"); continue }
    retired.add(constraint)
    withdrawals.push({ constraint, messageID: user.id, quote: user.text })
  }
  return withdrawals
}

/** Case, typography and punctuation fold: the loose identity that two spellings
 *  of one rule share — a dropped final period, a merge of adjacent rules. */
const foldKey = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, " ").trim()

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

/** Standing rules outlive every handoff until retired. Each rule the author sends
 *  is judged on its own: an exact, cut-down or merged re-send of standing rules is
 *  those rules; a quote located in user text — the new cut's or the checkpoints'
 *  archived sources — is pinned to the user's own span and added; anything else
 *  is refused and named, never fatal. A new protected rule is its own source
 *  quote: the author's quote is a locator, and the plugin pins the user's exact
 *  words as the stored rule — no unchecked paraphrase can stick forever. A
 *  source older than the cut keeps a rule reachable after its message left the
 *  context; the cut's own rows still win when both match. */
const mergeConstraints = (previous: readonly string[], retired: ReadonlySet<string>, next: readonly string[], corpus: readonly UserSource[], refused: Refused[]): string[] => {
  const standing = previous.filter((item) => !retired.has(item)), keys = standing.map(foldKey), gone = [...retired].map(foldKey)
  for (const item of next) {
    const source = matchSource(corpus, item), key = foldKey(source?.text ?? item)
    if (onlyRules(key, keys)) continue
    if (onlyRules(key, gone)) { refused.push({ kind: "constraint", value: item, reason: "retired in this handoff, so not kept" }); continue }
    if (source) { standing.push(source.text); keys.push(key) }
    else refused.push({ kind: "constraint", value: item, reason: "not a quote from a user message, and no standing rule matches it" })
  }
  return standing
}

/** Validate before committing. A malformed field fails the whole handoff; an
 *  omitted field continues its prior value, or starts empty without one — only
 *  the objective is required then; an unprovable entry is refused and reported.
 *  `archived` are the user sources recorded along the checkpoint chain: they
 *  locate new rules and anchor the note's language, never retirements, which
 *  need a message newer than the cut. */
export function parseHandoff(raw: string, base: HandoffBase | undefined, rows: readonly SourceRow[], ids: ReadonlySet<string>, archived: readonly UserSource[] = []): Handoff {
  const value = parseShell(raw)
  const problems = fieldProblems(value.working)
  if (problems.length) throw new HandoffError(`Handoff has an invalid handoff schema: ${problems.join("; ")}`)
  const fields = value.working as unknown as Partial<WorkingMemory>, prior = base?.working
  const objective = fields.objective ?? prior?.objective
  if (objective === undefined) throw new HandoffError("Handoff has an invalid handoff schema: working.objective is required because no prior working state can supply it")
  const users = userSources(rows), refused: Refused[] = [], references: { id: string; why: string }[] = []
  const { archive, drift } = shellArchive(value.archive, [...archived, ...users])
  const withdrawn = shellRetirements(value.retiredConstraints, base?.working?.constraints ?? base?.constraints ?? [], users, refused)
  const earlier = base?.retired ?? [], retiredConstraints = [...earlier, ...withdrawn]
  // At most three references survive, and only to episodes that exist: an invented
  // id is dropped and named rather than failing an otherwise valid handoff.
  for (const ref of fields.references ?? prior?.references ?? []) {
    if (references.some((kept) => kept.id === ref.id)) continue
    if (!ids.has(ref.id)) { refused.push({ kind: "reference", value: ref.id, reason: "not an archived episode id" }); continue }
    if (references.length === 3) { refused.push({ kind: "reference", value: ref.id, reason: "beyond the three references kept" }); continue }
    references.push(ref)
  }
  const working: WorkingMemory = {
    objective,
    constraints: mergeConstraints(base?.working?.constraints ?? base?.constraints ?? [], new Set(retiredConstraints.map((item) => item.constraint)), fields.constraints ?? [], [...archived, ...users], refused),
    state: fields.state ?? prior?.state ?? [],
    next: fields.next ?? prior?.next ?? [],
    references,
  }
  const handoff: Handoff = { archive, working, retiredConstraints, refused }
  return drift ? { ...handoff, drift } : handoff
}

/** A handoff as the shell its validator reads: the committed fields, never its report. */
export const handoffShell = (handoff: Handoff): string =>
  JSON.stringify({ archive: handoff.archive, working: handoff.working, retiredConstraints: handoff.retiredConstraints })

/** Count the entire rendered working state — headings, preserved constraints,
 *  references and gap notices included — in budget units. */
export function measureWorking(working: WorkingMemory, through: string, gap = false, title?: string, anchor?: Anchor): { readonly rendered: string; readonly size: number } {
  const rendered = renderWorking(working, through, gap, title, anchor)
  return { rendered, size: tokens(rendered) }
}

/** The canonical over-budget failure, carried verbatim into the repair prompt. */
export const budgetFailure = (size: number, budget: number): string =>
  `Working state exceeds its budget (${size} > ${budget} estimated tokens); active constraints were not truncated`
