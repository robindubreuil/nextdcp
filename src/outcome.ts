// What a `checkpoint_now` result says — as the runtime writes it (src/runtime.ts and
// src/working.ts) and as `ocq health` reads it back from the rows the host stored, from this
// build's calls and older builds' alike. A leaf: nothing here reads the host or the plugin's
// state, and every phrase the reading depends on is defined here, so the writer and the reader
// cannot drift apart.

/** A dropped rule whose quote is in the message being admitted: no proof yet, and no alarm. */
export const QUEUED = "its quote is in the message being admitted, not yet a row of this cut; the next cut can prove it"

/** How a result opens. */
export const OPEN = {
  refused: "Not admitted:", failed: "Failed:", pending: "Already pending:",
  prepared: "Prepared: the compact state is staged at this step boundary.",
} as const

/** A fragment after the opening. */
export const TEXT = {
  /** A refusal for size alone, which goes on with its ceiling and advice. */
  size: "the merged state is ~",
  /** A refusal for the archive note's size alone — the working state fits: one of size too, in health. */
  note: "the archive note is ~",
  untouched: ". Nothing was truncated or requested.",
  /** A refusal for what the edit says — its schema, language or proof: no base is kept. */
  editRefused: ". Nothing of this edit was kept: send it whole again.",
  /** The same refusal over a kept base: that base stands, so the re-send may come in part. */
  editRefusedOver: ". Nothing of this edit was kept; the earlier edit still carries — send the checkpoint again, in part or whole.",
  /** A regenerate keeps the validated edit as the round's base: the re-send may come in part. */
  kept: " Your edit is kept for this round: send the checkpoint again as the only call of your next step, in part or whole — what you leave out carries from it; {} drops it, and any other tool call lands the cut here, the compactor generating.",
  /** Over a staged edit: its cut lands anyway. */
  stands: " The earlier staged edit stands and its cut lands at your next step.",
  /** The base a refusal kept is spent: its round ended or a cut landed. */
  dead: " Nothing carries from the edit refused earlier: its round ended or a cut landed.",
  /** The one refusal whose repair is the resend — a first seed without an objective: to say "whole again" sent the same edit back. */
  keptNothing: ". Nothing of this edit was kept.",
  resent: " re-sent — already kept",
  restaged: " Re-staged over the earlier call of this round",
  builtOver: " Built over the refused edit of this round",
  /** Staged: the edit was composed, field by field, with the edit a refused call of the
   *  round kept; the fields that carried follow, then the verb. */
  composed: " Composed with the edit kept from the earlier call of this round",
  /** A composed edit staged nothing and kept no base: the kept edit went with it. */
  asideSpent: " The edit kept from the earlier call went with this one: send it again, the archive and working together.",
  /** An edit would have composed with a kept edit that its round or checkpoint outlived; a reason follows. */
  asideGone: " Nothing carries from the edit kept at the refused call earlier: ",
  asideRepair: "; send it again with your next edit.",
  /** `{}` over a kept edit: the compactor generates, and nothing carries from the keep. */
  asideDropped: " The edit kept at the refused call earlier was not used: {} asks the compactor to generate, and nothing carries from it.",
  editStaged: "Validated working-state edit staged —",
  editNotStaged: "Edit not staged: ",
  next: " Continue with your next tool call:",
  /** Keys near their fields' names, read as them: each as sent, then the field. */
  readAs: " Keys read as their fields: ",
  /** List fields sent as the JSON text of their lists, read as the lists: each with its count. */
  listsFromText: " Lists read from text: ",
  dropped: " Dropped from the edit: ",
  archiveLong: " Archive note: ",
  /** Printed by builds before 0.43.0: a result no longer advises on size, the cut's note does. */
  overTarget: " Above the ~",
} as const

/** The fixed part of every reason a dropped entry carries. A reason is its part and what
 *  follows: the user's words a retirement quotes, the rules a gather names, an echo. */
export const WHY = {
  unproven: "not a quote from a user message, and no standing rule matches it: send a rule in your own words as {rule, quote}",
  notQuote: "not a quote from a user message",
  quoteNotFound: "quote not found in a user message",
  quoteNotFoundCut: "quote not found in a user message of this cut",
  noQuote: "no quote: send the user's words that state the rule",
  retiredHere: "retired in this handoff, so not kept",
  retiredOnWords: "retired on the user's words \"",
  mainOnly: "only the main model may replace standing rules",
  gathersMissing: "gathers a rule that is not standing (\"",
  gathersAmbiguous: "gathers a rule that several standing rules match (\"",
  malformed: "malformed: a retirement takes {constraint, quote} strings, quote non-empty, optional messageID",
  namesSeveral: "names several standing rules (",
  notStanding: "not a current standing rule",
  retiredTwice: "retired more than once in this handoff",
  laneUnnamed: "no lane name",
  laneTwice: "a second entry for the same lane",
  notEpisode: "not an archived episode id",
  beyondThree: "beyond the three references kept",
  /** An edit's unknown key whose value says nothing: dropped, never taken for the field it sits near. */
  blank: "blank: says nothing, and was not read as a field",
} as const

/** Which reasons drop entries of which kind. */
const HEADS: Readonly<Record<string, readonly string[]>> = {
  constraint: [WHY.unproven, WHY.notQuote, WHY.quoteNotFound, WHY.noQuote, WHY.retiredHere, WHY.retiredOnWords, WHY.mainOnly, WHY.gathersMissing,
    WHY.gathersAmbiguous, QUEUED],
  retirement: [WHY.quoteNotFoundCut, WHY.malformed, WHY.namesSeveral, WHY.notStanding, WHY.retiredTwice, QUEUED],
  lane: [WHY.laneUnnamed, WHY.laneTwice],
  reference: [WHY.notEpisode, WHY.beyondThree],
  /** The fixed part of the blank-key reason: every such key is one row of a health table. */
  key: ["blank"],
}

export const DROPPED_KINDS = ["constraint", "reference", "retirement", "lane", "key"] as const
export type DroppedKind = (typeof DROPPED_KINDS)[number]

/** One dropped entry, as a result prints it. */
export const droppedEntry = (kind: DroppedKind, value: string, reason: string): string => `${kind} "${value}" (${reason})`

/** The classes a call falls into. The first four are a staged call's outcome, read from the
 *  rows after it: the plugin's compaction landed, the host compacted on its own (no staged
 *  state read), a later staging replaced it, or nothing followed. */
export type Class = "cut" | "native" | "superseded" | "open" | "size" | "refused" | "pending" | "failed" | "unknown"
/** Every class, in the order a table shows them. They partition a build's calls. */
export const CLASSES: readonly Class[] = ["cut", "native", "superseded", "open", "size", "refused", "pending", "failed", "unknown"]

/** What a staged result reports of the state it carries or left out; a call has each at most once. */
export type Note = "resent" | "editNotStaged" | "readAs" | "listsFromText" | "dropped" | "overTarget" | "archiveLong" | "restaged" | "builtOver" | "composed" | "asideSpent" | "asideGone" | "asideDropped" | "kept"
export const NOTES: readonly Note[] = ["resent", "editNotStaged", "readAs", "listsFromText", "dropped", "overTarget", "archiveLong", "restaged", "builtOver", "composed", "asideSpent", "asideGone", "asideDropped", "kept"]

/** What one stored result says, before the rows after it are read. */
export type Reading = {
  /** `staged` while those rows are unread: they tell a staged call's outcome. */
  class: Class | "staged"
  notes: Note[]
  /** Why the call staged nothing, and what its notes blame — each reason once. */
  why: string[]
}

/** Results of builds before 0.35.0 that staged a cut as this one's `Prepared:` does. */
const STAGED: readonly string[] = [OPEN.prepared, "Requested:", "Checkpointing now", "The budget gate is already open"]
/** How a build before 0.60.0 wrote the notes it reworded then — of the kept `working`, not the
 *  kept edit. A session's rows span builds, and a note counts whatever build wrote it. */
const EARLIER: Readonly<Partial<Record<Note, readonly string[]>>> = {
  composed: [" Composed with the working kept from the earlier call of this round."],
  asideSpent: [" The working kept from the earlier call went with this edit: send it again with the archive."],
  asideGone: [" Nothing carries from the working kept at the refused call earlier: "],
}
/** Whether a stored result carries a note: by what this build writes, or an earlier one did. */
const carriesNote = (text: string, note: Note): boolean => text.includes(TEXT[note]) || (EARLIER[note] ?? []).some((earlier) => text.includes(earlier))

const flat = (text: string): string => text.replace(/\s+/g, " ").trim()

/** A reason's head: its words to the first sentence end, or a colon, semicolon or comma that
 *  ends a clause — long enough to tell two reasons apart, short enough to gather one reason
 *  across builds — cut at a word boundary with an ellipsis where a build wrote more. */
export function head(text: string, max = 72): string {
  const words = flat(text)
  const end = words.search(/[.;:,](?=\s|$)/)
  const body = end === -1 ? words : words.slice(0, end)
  if (body.length <= max) return body || words.slice(0, max)
  const at = body.lastIndexOf(" ", max - 2)
  return `${body.slice(0, at > max / 2 ? at : max - 1)}…`
}

const ENTRY = /^(constraint|reference|retirement|lane|key) "([\s\S]*)$/

/** An entry's tail: its reason closes the entry, and nothing follows it in the piece. */
const CLOSED = /" \([^]*\)$/

/** The entries of a drop note. A value may hold quotes, parentheses and `; kind "` itself —
 *  a head that opens no entry, since no reason closes it —, so an entry runs from its head
 *  to the next one's, and its reason is what follows the entry's last `" (`, which every
 *  reason starts with. Only a value holding a whole closed entry and another head reads as
 *  two: the note's shape cannot tell them apart. */
export function dropped(note: string): { kind: string; reason: string }[] {
  const entries: string[] = []
  for (const piece of note.split(/(?:^|; )(?=(?:constraint|reference|retirement|lane|key) ")/)) {
    const open = entries.at(-1)
    if (open !== undefined && !CLOSED.test(open)) entries[entries.length - 1] = `${open}; ${piece}`
    else entries.push(piece)
  }
  return entries.flatMap((entry) => {
    const match = ENTRY.exec(entry.trim())
    if (!match) return []
    const body = match[2]!, at = body.lastIndexOf('" (')
    return [{ kind: match[1]!, reason: at === -1 ? "" : body.slice(at + 3).replace(/\)$/, "") }]
  })
}

/** Why an entry was dropped — one of its kind's reasons — or the head of a reason this
 *  reader does not know, which an older build wrote. */
export function dropReason(kind: string, reason: string): string {
  const known = (HEADS[kind] ?? []).filter((why) => reason.startsWith(why)).sort((one, other) => other.length - one.length)[0]
  // A prefix opens the entry it names — a quote, a parenthesis — and is no part of its reason.
  return known !== undefined ? known.replace(/[\s("]+$/, "") : head(reason) || "reason unreadable"
}

/** The notes a staged result carries that no entry of its own explains, as a
 *  table names them. The other two are read entry by entry: each edit that
 *  staged nothing and each dropped entry is a reason of its own. */
export const NOTE_LABELS = {
  resent: "note: standing rules re-sent, already kept",
  overTarget: "note: state above target",
  archiveLong: "note: archive note long, twice its target",
  restaged: "note: re-staged over the earlier call of the round",
  builtOver: "note: built over the refused edit of the round",
  composed: "note: composed with the kept edit",
  readAs: "note: a near-miss key read as its field",
  listsFromText: "note: lists sent as text, read",
  asideSpent: "note: composed, the kept edit lost",
  asideGone: "note: kept edit gone",
  asideDropped: "note: kept edit dropped, {} asked for generation",
  kept: "note: edit kept for the round, nothing staged",
} as const satisfies Partial<Record<Note, string>>

/** Why a call is counted in the table of reasons, each reason once: what it
 *  staged nothing for, what it dropped, and the notes above it carries. */
export function reasons(reading: Reading): string[] {
  return [...new Set([...reading.why, ...reading.notes.flatMap((note) => note in NOTE_LABELS ? [NOTE_LABELS[note as keyof typeof NOTE_LABELS]] : [])])]
}

/** The classes a call refuses, fails or stages no edit under, in the order its reasons are
 *  read: the first that matches counts the call once. `other` is no class of its own: what
 *  no class names yet is shown by the head of its reason, `other: <head>`. */
export const REFUSALS: readonly string[] = ["host schema", "host input", "not reached", "beside", "no archive", "edit schema", "staged stands", "guard", "other"]

/** What opens the why of each class. The host's come first — its schema, an input it could
 *  not read or a send the provider cut, then a send lost on the way, none of them reaching
 *  the plugin —. A refusal and an edit that did not stage say the same words of a step, an
 *  archive or a schema, so those three read either. */
const REFUSAL_OPENINGS: readonly (readonly [string, RegExp])[] = [
  ["host schema", /^failed: invalid arguments:/],
  ["host input", /^failed: (?:tool\.input-|provider\.invalid-output)/],
  ["not reached", /^failed: provider\./],
  ["beside", /^(?:refused|edit not staged): (?:The checkpoint must be the only tool in its step|another checkpoint call shares this step|the .+? beside it |its step is (?:duplicated|not in the transcript)|its publication could not be isolated)/],
  ["no archive", /^(?:refused|edit not staged): (?:an authored edit needs archive conclusions|Archive note (?:must begin with|is required))/],
  ["edit schema", /^(?:refused|edit not staged): (?:Invalid checkpoint edit schema|Handoff has an invalid handoff schema|Handoff references an unavailable archive|Invalid constraint retirement|New standing constraints must be verbatim quotes|provide a working-state edit object)/],
  ["staged stands", /^refused: (?:another checkpoint call of this step holds the staging|\{\} asks the compactor to generate)/],
  ["guard", /^refused: (?:A failed cut is cooling down|A recent request covered|checkpointing needs an active round|session archive is closed|nextdcp is unloading)/],
]
/** The why of a call that refused, failed or staged no edit: its reason follows this opening. */
const REFUSED_WHY = /^(?:failed|refused|edit not staged): /

/** The class a call refused, failed or staged no edit under, or undefined for a call that
 *  staged, waits its turn, was refused for size or cannot be read. */
export function refusal(reading: Reading): string | undefined {
  for (const why of reading.why) {
    for (const [class_, opening] of REFUSAL_OPENINGS) if (opening.test(why)) return class_
    if (REFUSED_WHY.test(why)) return `other: ${head(why.replace(REFUSED_WHY, ""))}`
  }
  return undefined
}

/** The drop note of a staged result: its entries, without the notes that may follow. */
function dropNote(text: string): string {
  const start = text.indexOf(TEXT.dropped)
  if (start === -1) return ""
  const rest = text.slice(start + TEXT.dropped.length)
  const ends = [rest.indexOf(TEXT.archiveLong), rest.indexOf(TEXT.next)].filter((at) => at !== -1)
  return rest.slice(0, ends.length ? Math.min(...ends) : rest.length).replace(/\.$/, "").trim()
}

/** A failed call's reason: its error type and the head of its message — an invalid-argument
 *  error by the fields it names, their indices folded, so one schema path gathers across calls. */
function failure(status: string, errorType: string, errorMessage: string, text: string): string | undefined {
  if (!errorType && status !== "error") return undefined
  const fields = [...new Set([...errorMessage.matchAll(/^- (.+?): (.+)$/gm)].map(([, path, problem]) => `${path!.replace(/\[\d+\]/g, "[]")}: ${problem}`))]
  if (errorType === "tool.execution" && fields.length) return `failed: invalid arguments: ${fields.join("; ")}`
  return `failed: ${[errorType, head(errorMessage || text)].filter(Boolean).join(": ") || "no error recorded"}`
}

/** Read one stored result: its text as the host joined its text parts, the call's status, and
 *  the type and message of its error when it has one. */
export function read(result: unknown, status: unknown, errorType: unknown = null, errorMessage: unknown = null): Reading {
  const text = typeof result === "string" ? result : ""
  const state = typeof status === "string" ? status : "", notes = NOTES.filter((note) => carriesNote(text, note))
  const type = typeof errorType === "string" ? errorType : "", message = typeof errorMessage === "string" ? errorMessage : ""
  const failed = failure(state, type, message, text)
  if (failed !== undefined) return { class: "failed", notes, why: [failed] }
  if (STAGED.some((opening) => text.startsWith(opening))) {
    const why: string[] = []
    const at = text.indexOf(TEXT.editNotStaged)
    if (at !== -1) why.push(`edit not staged: ${head(text.slice(at + TEXT.editNotStaged.length))}`)
    const note = dropNote(text)
    if (notes.includes("dropped") && !note) why.push("dropped: unreadable")
    for (const { kind, reason } of dropped(note)) why.push(`dropped: ${kind}: ${dropReason(kind, reason)}`)
    return { class: "staged", notes, why: [...new Set(why)] }
  }
  // What a refusal ends with says what was kept or still stands, never why: left unread.
  // The gone notice carries its reason up to its closing sentence, whichever repair a build
  // wrote there: both go with it.
  const rest = (opening: string) => {
    const said = text.slice(opening.length)
    const gone = [TEXT.asideGone, ...(EARLIER.asideGone ?? [])].map((notice) => said.indexOf(notice)).filter((at) => at !== -1)
    const at = gone.length ? Math.min(...gone) : -1
    const body = at === -1 ? said : said.slice(0, at) + said.slice(said.indexOf(".", at) + 1)
    return [TEXT.keptNothing, TEXT.untouched, TEXT.editRefusedOver, TEXT.editRefused, TEXT.stands, TEXT.dead, TEXT.asideSpent, TEXT.asideDropped, ...(EARLIER.asideSpent ?? [])].reduce((left, tail) => left.replace(tail, ""), body)
  }
  if (text.startsWith(OPEN.refused)) {
    const said = rest(OPEN.refused)
    return said.includes(TEXT.size) || said.includes(TEXT.note) ? { class: "size", notes, why: [] }
      : { class: "refused", notes, why: [`refused: ${head(said) || "no reason given"}`] }
  }
  for (const class_ of ["pending", "failed"] as const) {
    if (text.startsWith(OPEN[class_])) return { class: class_, notes, why: [`${class_}: ${head(rest(OPEN[class_])) || "no reason given"}`] }
  }
  return { class: "unknown", notes, why: [`unknown: ${text ? head(text) : state || "no status"}`] }
}
