#!/usr/bin/env node
// ocq — read-only inspector for the local OpenCode session database.
//
//   ocq sessions [--sort date|tokens|cost] [--grep TEXT] [--tool NAME] [--limit N | --all] [--json]
//   ocq messages [session] [--type user,assistant,...] [--seq A[:B]] [--limit N | --all] [--json]
//   ocq calls    [session|all] [--name a,b] [--status completed,error,running] [--build a,b] [--grep TEXT] [--seq A[:B]] [--limit N | --all] [--json | --lines]
//   ocq hits     [session|all] --find TEXT [--find TEXT] [--in user,text,reasoning] [--around N] [--count] [--seq A[:B]] [--limit N | --all] [--json | --lines]
//   ocq show     [session] [seq] [--part N] [--max-chars N] [--json]
//   ocq cuts     [session|all] [--author main,compactor,legacy,native,unknown] [--seq A[:B]] [--unread] [--limit N | --all] [--json]
//   ocq state    [session|all] [--limit N | --all] [--json]
//   ocq health   [--all] [--json]
//   ocq census   [--limit N | --all] [--json]
//
// Complements nextdcp's curated recall archive with raw facts straight from
// the live database. Strictly read-only: sqlite opens the file with
// readOnly and no code path here writes, creates or moves anything.
//
// A session reference may be omitted: the host exports OPENCODE_SESSION_ID
// to every shell a session spawns, so `ocq calls --name checkpoint_now`
// inspects the session it runs in without the model having to know its id.
//
// `health` is the count of the plugin's own calls in every session: which
// build each is laid to, how each ended, what the calls that staged nothing
// blamed, who wrote the compactions, and the stretch each upgrade took.
// Nothing narrows it — a part of the rows would tell of that part alone —
// so --limit is refused. `calls --build` keeps the calls of one build by
// the same rule.
//
// `census` counts the plugin's two tools — checkpoint_now and recall — day
// by day over the days ending today: how many calls each day, how each
// ended, how long recall's searches took, and what the calls blamed.
//
// `hits` finds where phrases occur in the text a session holds — a user
// message's, an assistant's text and its reasoning, over both storage
// eras — or, with all, in every session's: one row per phrase and part,
// the text around the phrase's first occurrence, and --count the rows and
// occurrences by kind instead of the rows.
//
// Assistant parts moved to session_part on 2026-11-25; older rows keep them
// inline in the message JSON. Both are read alike, so every message is
// handled in the host's row shape: its JSON with `content` re-attached.
//
// `cuts` reads compaction rows — who authored each cut (the session model, a
// selected compaction model, an older plugin build, or the host itself when
// nextdcp fell back), whether a subagent's session made it, whether a later
// row read it before a later cut replaced it, and the rows around it — and
// `state` reads nextdcp's own records from the kv table: the checkpoint
// chain, the latest working state and every stored fallback warning. The
// plugin's console output never reaches the server log, so these two views
// are where a fallback can be seen at all.
//
// Every listing is bounded to the rows nearest the present, and `state`
// names each stored field and entry this build cannot read: an older ocq
// must not hide what a newer nextdcp wrote, nor call it nothing.

import { createHash } from "node:crypto"
import { existsSync, readFileSync, writeSync } from "node:fs"
import { object } from "./guards.ts"
import { inflightBlocks } from "./inflight.ts"
import { WORKING_FIELDS, laneLine } from "./working.ts"
import { durableTokens } from "./estimate.ts"
import { partTokens, tokens, type Part } from "./tokens.ts"
import { defaultDatabase } from "./host.ts"
import { RECORD_FIELDS, type Row } from "./memory.ts"
import { rowCalls } from "./store.ts"
import { CLASSES, read } from "./outcome.ts"
import { Builds, endings, health, type Call as HealthCall, type Cut as HealthCut, type Health } from "./health.ts"
import { RECALL_CLASSES, census, classify, type Census, type RecallCall } from "./census.ts"

const PROGRAM = "ocq"

const USAGE = `ocq — read-only inspector for the local OpenCode session database

usage:
  ocq sessions  [--sort date|tokens|cost] [--grep TEXT] [--tool NAME] [--limit N | --all] [--json]
  ocq messages  [session] [--type user,assistant,...] [--seq A[:B]] [--limit N | --all] [--json]
  ocq calls     [session|all] [--name a,b] [--status completed,error,running] [--build a,b] [--grep TEXT] [--seq A[:B]] [--limit N | --all] [--json | --lines]
  ocq hits      [session|all] --find TEXT [--find TEXT] [--in user,text,reasoning] [--around N] [--count] [--seq A[:B]] [--limit N | --all] [--json | --lines]
  ocq show      [session] [seq] [--part N] [--max-chars N] [--json]
  ocq cuts      [session|all] [--author main,compactor,legacy,native,unknown] [--seq A[:B]] [--unread] [--limit N | --all] [--json]
  ocq state     [session|all] [--limit N | --all] [--json]
  ocq health    [--all] [--json]
  ocq census    [--limit N | --all] [--json]

  <session>  a full or shortened ses_ id, or a slug prefix; omitted, the
             session ocq runs in (OPENCODE_SESSION_ID)
  all        every session, for calls, hits, cuts and state
  --db PATH  database to inspect (default: the live opencode.db)
  --version  print the version of the nextdcp build this ocq ships with and exit

The database is only ever opened read-only. EST figures are nextdcp's
chars/4 estimator, not provider counts — providers do not store
per-message usage in the database. Assistant parts live in session_part
for current rows and inline in the message JSON for older ones; both are
shown the same way. 'ocq calls' lists tool calls — filter by --name to
follow one tool across a session, or pass all to sweep every session's,
newest first with SESSION first (--seq numbers one session's rows, so it
is refused there) — then 'ocq show <session> <seq> --part N' for a call's
full input and output. MS is a call's birth to its end, apart into GEN
(birth to the tool's start) and EXEC (the tool's start to the end); a
call still going is timed to the present, and one the tool never
started is not timed — nor is a row of the older inline era, which
keeps no record of a call's times — so all three print -, as does a
span its record does not time. --json prints the rows as one array whatever
their count; --lines prints the same rows one compact object to a
line, for a reader that takes a big export as it comes. Both are
written as they are read, from one snapshot of the store.

'ocq hits' finds where phrases occur in a session's text —
a user message's, an assistant's text parts and their
reasoning, over both storage eras — or, with all, in every
session's, newest first with SESSION first. One phrase per
--find, repeated as grep -e is, since a phrase may hold
commas. A phrase is read without regard to case, and a run
of whitespace in it matches any run of whitespace, so it
finds itself across a line break. A row is one phrase in one
part: IN is the kind it sits in, MATCHES the times it occurs
there, CONTEXT the text around its first occurrence, each
occurrence within it between » «, cut at each end for length
and marked … there (--around sets how many characters are
kept each side; 60); ORD is - for a user message, and --in
keeps the kinds named. A session forked from another
repeats that session's rows: a repeated row is listed once.
--count gives, per phrase, the rows holding it by kind, the
rows and the occurrences, instead of the rows themselves,
and takes no --limit.

--build a,b keeps the calls laid to one nextdcp build by the rule
'ocq health' counts by: the build that wrote the plugin's latest cut
anywhere in the store at or before the call — pre-0.35 where no version
was recorded, none before the first —; a call that staged state takes
the build of the compaction answering it. The label is what the cuts
evidence at the call's time, not a claim that the build ran it. It
narrows before --limit, and the rows then carry BUILD. The rule reads
every checkpoint call of the store, as health does — unless --name
admits none.

--limit (default 30) keeps the rows nearest the present: the first N of a
listing ranked newest or largest first (sessions, calls all, hits all,
cuts all, state all), and the latest N of one read oldest first
(messages, a session's calls, a session's hits, a session's cuts; a
session's state, 1 by default), up to
the end --seq names (:B, A:B); a start with no end (A, A:) takes the first
N from there. For census, --limit counts days: the N ending
today (default 14).

'ocq cuts' lists compaction rows with their author: main (the session
model wrote the state), compactor (a selected compaction model), legacy
(an older nextdcp build, which recorded none), native (the host compacted
on its own — the fallback nextdcp reports as a warning) or unknown (one
this ocq does not know: a newer nextdcp build's — update nextdcp). FLAGS
marks a cut made in a
subagent's session (sub) and one that no later row read (unread: no user
message and no tool-calling turn came after it before a later cut
replaced it; --unread lists only those). BEFORE is what a cut
replaced: its four nearest earlier rows, with the tools they called,
nearest last. 'ocq state' reads nextdcp's saved records: the checkpoint
chain — its head by default, the latest N or all of it oldest first with
--limit N or --all, each with the working state it stored — and the
fallback warnings kept per session; a stored field or entry its own build
cannot read is named, not skipped.

'ocq health' counts the plugin's checkpoint calls in
every session — nothing narrows them, and --limit is
refused — by the build each is laid to, with the date of
its latest call, and by how it ended: cut (the plugin's
compaction landed after it), native (the host compacted
on its own: the staged state went unused — the fallback
nextdcp reports as a warning), superseded (a later call
staged again first), open (neither followed), size,
refused, pending, failed, unknown, as a share of its
build's calls. A call's build is that of the latest
compaction of the plugin anywhere in the store at or
before it, none before the first — a build runs in every
session alike; one that staged state takes the build of
the compaction answering it; one an earlier build left
without a version counts as pre-0.35. The six newest
builds are shown, older ones are folded into older, and
--all shows every one. UPGRADES lists, oldest first, the
stretch from each build's last cut to its successor's
first with the calls made in it: laid to the older build
above, though the newer may have made them. REFUSALS
counts, by class and build, every call that refused,
failed or staged no edit — once, under the first class
its reason matches; what no class names yet is other, by
the head of its reason. WHY lists what the calls staged
nothing for and what a staged call dropped, each reason
once per call; AUTHOR CUTS counts the completed
compactions by who wrote them. A session forked from
another repeats that session's rows: a repeated row is
counted once.

'ocq census' counts the plugin's two tools day by day —
checkpoint_now and recall, in every session, a fork's
repeated rows folded as health folds them — over the --limit
days ending today (default 14), or from the first day with a
call to today under --all; each day is the process's own
(TZ=UTC gives UTC), and a silent day prints a zero row. A
checkpoint call is counted as health counts it — by how a
staged call ended, or by the class of one that staged
nothing — beside the day's completed cuts by author. A
recall call is counted once it is over, by what its
result is: FETCH or
SEARCH for what fit, TRUNC for a read or a search cut for
size, MISS for an answer that nothing matched, REFUSED for
one about the input, ERROR for a failure; beside them the
tool's own time at the half and the ninth decile over the
day's searches (a cut one too), and the result characters.
WHY lists what the calls of the window blamed: a checkpoint
call's reasons as health reads them, a recall refusal or
failure by the head of its text.`

function fail(message: string): never {
  console.error(`${PROGRAM}: ${message}`)
  process.exit(1)
}

// --- arguments -----------------------------------------------------------------

const VALUE_OPTIONS = new Set(["db", "sort", "grep", "tool", "limit", "type", "seq", "name", "status", "build", "author", "part", "max-chars", "find", "in", "around"])
const FLAG_OPTIONS = new Set(["all", "json", "lines", "help", "unread", "version", "count"])
/** Options given once more per value, as grep takes -e: every value is kept, in order, beside the last one `options` holds. */
const REPEATED = new Set(["find"])

type Options = Record<string, string | true>
type Repeated = Readonly<Record<string, readonly string[]>>

function parseArgs(argv: readonly string[]) {
  const options: Options = {}, repeated: Record<string, string[]> = {}, positionals: string[] = []
  for (let at = 0; at < argv.length; at++) {
    const argument = argv[at]!
    if (!argument.startsWith("--")) { positionals.push(argument); continue }
    const equals = argument.indexOf("=")
    const name = (equals === -1 ? argument : argument.slice(0, equals)).slice(2)
    if (FLAG_OPTIONS.has(name)) {
      if (equals !== -1) fail(`--${name} takes no value`)
      options[name] = true
      continue
    }
    if (!VALUE_OPTIONS.has(name)) fail(`unknown option ${argument} (see ${PROGRAM} --help)`)
    let raw: string
    if (equals !== -1) raw = argument.slice(equals + 1)
    else {
      const next = argv[at + 1]
      if (next === undefined || next.startsWith("--")) fail(`--${name} needs a value`)
      raw = next
      at++
    }
    options[name] = raw
    if (REPEATED.has(name)) (repeated[name] ??= []).push(raw)
  }
  return { options, positionals, repeated }
}

function value(options: Options, name: string): string | undefined {
  const raw = options[name]
  return typeof raw === "string" ? raw : undefined
}

function count(options: Options, name: string): number | undefined {
  const raw = value(options, name)
  if (raw === undefined) return undefined
  // A blank is refused as the other options' are: Number("") is 0, which a blank --around would make a silent one.
  const parsed = Number(raw)
  if (raw.trim() === "" || !Number.isInteger(parsed) || parsed < 0) fail(`--${name} expects a non-negative integer, got "${raw}"`)
  return parsed
}

/** Applies --limit (default 30) unless --all; reports truncation on stderr.
 *  A listing ranked newest or largest first keeps its first N rows. One read
 *  oldest first keeps its latest N — the rows nearest the present, up to the
 *  end --seq names — except that a start with no end takes the first N from
 *  there: its latest rows would be the listing's own, and --seq would select
 *  nothing. Each notice names the end it kept and how many rows lie past it. */
function bounded<T>(rows: readonly T[], options: Options, keep: "first" | "last"): readonly T[] {
  if (options.all === true) {
    if (options.limit !== undefined) fail("--all and --limit are mutually exclusive")
    return rows
  }
  const limit = count(options, "limit") ?? 30
  if (limit < 1) fail("--limit expects a positive integer")
  if (rows.length <= limit) return rows
  const hidden = rows.length - limit, repair = "pass --all or --limit N"
  const { from, to } = seqRange(options)
  if (keep === "last" && from !== undefined && to === undefined) {
    console.error(`${PROGRAM}: showing the first ${limit} of ${rows.length} — ${hidden} later hidden; ${repair}`)
    return rows.slice(0, limit)
  }
  if (keep === "first") {
    console.error(`${PROGRAM}: showing ${limit} of ${rows.length} — ${repair}`)
    return rows.slice(0, limit)
  }
  console.error(`${PROGRAM}: showing the latest ${limit} of ${rows.length} — ${hidden} earlier hidden; ${repair}`)
  return rows.slice(-limit)
}

/** A comma-separated list option; empty entries are ignored, an empty list fails. */
function list(options: Options, name: string): string[] | undefined {
  const raw = value(options, name)
  if (raw === undefined) return undefined
  const entries = raw.split(",").map((entry) => entry.trim()).filter(Boolean)
  if (!entries.length) fail(`--${name} expects a comma-separated list, got "${raw}"`)
  return entries
}

type Bind = (entry: SQLInputValue) => string

/** Places a value and returns its placeholder. Every placeholder is anonymous
 *  and values are bound in the order the statement reads them: Node 22.18's
 *  SQLite counts a numbered `?1` as a named parameter and then refuses
 *  positional values, which broke each statement that bound one. */
function binder(params: SQLInputValue[]): Bind {
  return (entry) => { params.push(entry); return "?" }
}

/** --seq A, A:B, :B or A: as its bounds; one the option leaves open is undefined. */
function seqRange(options: Options): { from: number | undefined; to: number | undefined } {
  const range = value(options, "seq")
  if (range !== undefined && !/^(?:\d+|\d+:\d*|\d*:\d+)$/.test(range)) fail(`--seq expects A, A:B, :B or A:, got "${range}"`)
  const [from, to] = (range?.split(":") ?? []).map((part) => (part === "" || part === undefined ? undefined : Number(part)))
  return { from, to }
}

/** --seq A, A:B, :B or A: → SQL conditions and their parameters. */
function seqFilter(options: Options, where: string[], bind: Bind) {
  const { from, to } = seqRange(options)
  if (from !== undefined) where.push(`seq >= ${bind(from)}`)
  if (to !== undefined) where.push(`seq <= ${bind(to)}`)
}

// --- formatting ----------------------------------------------------------------

const numeric = (input: unknown): number | undefined => (typeof input === "number" && Number.isFinite(input) ? input : undefined)
const trimmed = (ratio: number) => String(Math.round(ratio * 10) / 10)

/** 12 345 → "12k", 1 234 567 → "1.2M" */
function compact(value: number): string {
  if (value >= 1e6) return `${trimmed(value / 1e6)}M`
  if (value >= 1e3) return `${trimmed(value / 1e3)}k`
  return String(Math.round(value))
}

function money(value: number): string {
  if (value === 0) return "0"
  if (value < 0.01) return value.toFixed(3)
  if (value < 10) return value.toFixed(2)
  return String(Math.round(value))
}

function since(timestamp: number | undefined, now: number): string {
  if (timestamp === undefined) return "-"
  const seconds = Math.max(0, (now - timestamp) / 1000)
  if (seconds < 60) return `${Math.floor(seconds)}s`
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 172_800) return `${Math.floor(seconds / 3_600)}h`
  if (seconds < 1_209_600) return `${Math.floor(seconds / 86_400)}d`
  return new Date(timestamp).toISOString().slice(0, 10)
}

function duration(milliseconds: number | undefined): string {
  if (milliseconds === undefined) return "-"
  return milliseconds < 1_000 ? `${Math.round(milliseconds)}ms` : `${trimmed(milliseconds / 1_000)}s`
}

const oneline = (input: unknown): string => (typeof input === "string" ? input.replace(/\s+/g, " ").trim() : "")

/** Cut at a character boundary: a surrogate pair is never split. */
function clip(input: string, max: number): { body: string; more: number } {
  const chars = [...input]
  return chars.length <= max ? { body: input, more: 0 } : { body: chars.slice(0, max).join(""), more: chars.length - max }
}

/** A text within a width: whole when it fits, else cut at a word boundary with an ellipsis —
 *  at a character boundary where no word ends past its middle. */
function brief(input: string, max: number): string {
  const chars = [...input]
  if (chars.length <= max) return input
  const kept = chars.slice(0, max - 1), at = kept.lastIndexOf(" ")
  return `${(at > max / 2 ? kept.slice(0, at) : kept).join("").trimEnd()}…`
}

/** Terminal columns a cell occupies: CJK ideographs, kana, hangul, fullwidth
 *  forms and emoji render two wide, everything else one. Padding by string
 *  length would misalign every row that carries a CJK title. */
const WIDE = /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1FAFF}\u{20000}-\u{3FFFD}]/u
const displayWidth = (cell: string): number => [...cell].reduce((width, char) => width + (WIDE.test(char) ? 2 : 1), 0)

function printTable(head: readonly string[], rows: readonly (readonly string[])[], right: readonly boolean[]) {
  // A control character in a cell — ESC, a C1 byte, BEL or NUL in stored text — never reaches the
  // terminal as itself, where it would be read as a command: each run of them is one space.
  const safe = rows.map((row) => row.map((cell) => cell.replace(/\p{Cc}+/gu, " ")))
  // A reduce, not Math.max(...widths): a whole store's sweep has more rows than a call takes arguments.
  const widths = head.map((label, column) => safe.reduce((width, row) => Math.max(width, displayWidth(row[column]!)), displayWidth(label)))
  const line = (row: readonly string[]) =>
    row.map((cell, column) => {
      const fill = " ".repeat(Math.max(0, widths[column]! - displayWidth(cell)))
      return right[column] ? fill + cell : cell + fill
    }).join("  ")
  console.log(line(head))
  for (const row of safe) console.log(line(row))
}

// --- database ------------------------------------------------------------------

type Database = import("node:sqlite").DatabaseSync
type SQLInputValue = import("node:sqlite").SQLInputValue

function openDatabase(path: string): Database {
  if (!existsSync(path)) fail(`no database at ${path} — start OpenCode first, or pass --db PATH`)
  try {
    return new DatabaseSync(path, { readOnly: true })
  } catch (error) {
    return fail(`cannot open ${path} read-only: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const escapeLike = (input: string) => input.replace(/[\\%_]/g, (char) => `\\${char}`)

type SessionRef = { id: string; slug: string | null; title: string | null }

/** Full id or slug, else a unique id or slug prefix. Ambiguity lists candidates. */
function resolveSession(database: Database, ref: string): string {
  const exact = database.prepare("SELECT id FROM session_v2 WHERE id = ? OR slug = ? ORDER BY time_updated DESC").get(ref, ref)
  if (object(exact) && typeof exact.id === "string") return exact.id
  const rows = database
    .prepare(`SELECT id, slug, title FROM session_v2
              WHERE id LIKE ? ESCAPE '\\' OR slug LIKE ? ESCAPE '\\'
              ORDER BY time_updated DESC`)
    .all(`${escapeLike(ref.startsWith("ses_") ? ref : `ses_${ref}`)}%`, `${escapeLike(ref)}%`) as SessionRef[]
  if (rows.length === 1) return rows[0]!.id
  if (!rows.length) fail(`no session matches "${ref}" (tried exact id/slug, id prefix and slug prefix)`)
  const listing = rows.slice(0, 8).map((row) => `  ${row.id}  ${oneline(row.title) || row.slug || ""}`)
  fail(`"${ref}" is ambiguous across ${rows.length} sessions:\n${listing.join("\n")}${rows.length > 8 ? `\n  … and ${rows.length - 8} more` : ""}`)
}

/** The one session a command reads: the reference it was given, else the
 *  session ocq runs in — the host exports OPENCODE_SESSION_ID to every shell
 *  a session spawns, so a model can inspect its own session without its id. */
function ownSession(args: readonly string[], command: string, database: Database): string {
  const own = args[0] ?? process.env.OPENCODE_SESSION_ID
  if (!own) fail(`${command} needs a session reference: none was given and OPENCODE_SESSION_ID is not set`)
  return resolveSession(database, own)
}

interface SessionRow {
  id: string; slug: string | null; title: string | null; directory: string | null
  cost: unknown; tokens_input: unknown; tokens_output: unknown; tokens_reasoning: unknown
  tokens_cache_read: unknown; tokens_cache_write: unknown; time_created: unknown; time_updated: unknown; msgs: number
}

// The id breaks ties, so a listing reads the same whatever order the database
// happens to find its rows in.
const ORDERS = {
  date: "time_updated DESC, id",
  tokens: "(IFNULL(tokens_input,0) + IFNULL(tokens_output,0) + IFNULL(tokens_reasoning,0) + IFNULL(tokens_cache_read,0) + IFNULL(tokens_cache_write,0)) DESC, id",
  cost: "IFNULL(cost,0) DESC, id",
} as const

// --- calls, as the database holds them ---------------------------------------------

// Tool calls across both storage eras: session_part rows, and the inline
// content of assistant rows written before the host split the table. An era
// names where a call's row lives, which rows are calls, and the columns a call
// is read by: its session, ordinal, timestamps and payload — and, where the
// payload sits inside a larger text, that text: a name is first sought in it
// as a substring, which costs less than parsing the text for the payload. A
// payload that is a row of its own has no such text: parsing it costs less
// than scanning it.
type Era = { from: string; call: string; session: string; ordinal: string; times: string; payload: string; text?: string }

const ERAS: readonly Era[] = [
  {
    from: "session_part p JOIN session_message m ON m.id = p.message_id", call: "p.type = 'tool'", session: "p.session_id",
    ordinal: "p.ordinal", times: "p.time_created, p.time_updated", payload: "p.data",
  },
  {
    from: "session_message m, json_each(m.data, '$.content') j", call: "m.type = 'assistant' AND json_extract(j.value, '$.type') = 'tool'",
    session: "m.session_id", ordinal: "j.key", times: "m.time_created, m.time_updated", payload: "j.value", text: "m.data",
  },
]

/** One SELECT over every era, each reading the same columns under the same
 *  conditions; the scope's values are bound once per era. */
const overEras = (select: (era: Era, index: number) => string, scope: (era: Era) => string) =>
  ERAS.map((era, index) => `SELECT ${select(era, index)} FROM ${era.from} WHERE ${era.call} AND ${scope(era)}`).join(" UNION ALL ")

/** An era's conditions as its scope: joined in the order they bind their
 *  values, the ones that come back empty left out; 1 when none is left. */
const underScope = (era: Era, conditions: readonly ((era: Era) => string)[]) =>
  conditions.map((condition) => condition(era)).filter((condition) => condition !== "").join(" AND ") || "1"

/** True for every call of one of these names, and false for most other calls
 *  without parsing them: the text around the payload contains the name. Only
 *  an era with such a text has the test, and only for names a JSON writer
 *  leaves as they are — printable ASCII without quote or backslash; any other
 *  name is left to the exact test alone. Empty when neither applies. The seek
 *  is a LIKE pattern: it matches without regard to case, so it lets more rows
 *  through to the exact test, and SQLite reads a long text with LIKE in about
 *  half the time instr takes. */
function nameWithin(era: Era, bind: Bind, names: readonly string[]): string {
  const text = era.text
  if (text === undefined) return ""
  const plain = names.filter((name) => /^[\x20-\x21\x23-\x5b\x5d-\x7e]+$/.test(name))
  return plain.length ? `(${plain.map((name) => `${text} LIKE ${bind(`%${escapeLike(name)}%`)} ESCAPE '\\'`).join(" OR ")})` : ""
}

/** The sessions that called a tool, and how often: one pass over the calls of
 *  every era, grouped by session. */
const TOOL_HITS = (bind: Bind, name: string) => `(${overEras((era) => `${era.session} AS session_id`,
  (era) => underScope(era, [(era) => nameWithin(era, bind, [name]), (era) => `json_extract(${era.payload}, '$.name') = ${bind(name)}`]))}) GROUP BY session_id`

function sessionsCommand(args: readonly string[], options: Options, database: Database) {
  if (args.length) fail(`sessions takes no arguments (got ${args.map((a) => `"${a}"`).join(", ")})`)
  const sort = value(options, "sort") ?? "date"
  if (!Object.hasOwn(ORDERS, sort)) fail(`--sort expects date, tokens or cost, got "${sort}"`)
  // Values follow the order the statement reads them: the table joined, then the conditions.
  const conditions: string[] = [], params: SQLInputValue[] = [], bind = binder(params)
  const tool = value(options, "tool")
  // A session that never called the tool has no row to join, so it is left out.
  const from = tool === undefined ? "session_v2 s"
    : `session_v2 s JOIN (SELECT session_id, COUNT(*) AS calls FROM ${TOOL_HITS(bind, tool)}) h ON h.session_id = s.id`
  const callCount = tool === undefined ? "" : ", h.calls"
  const grep = value(options, "grep")
  if (grep !== undefined) {
    conditions.push(`(title LIKE ${bind(`%${escapeLike(grep)}%`)} ESCAPE '\\' OR slug LIKE ${bind(`%${escapeLike(grep)}%`)} ESCAPE '\\')`)
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""
  const rows = database
    .prepare(`SELECT id, slug, title, directory, cost, tokens_input, tokens_output, tokens_reasoning,
                     tokens_cache_read, tokens_cache_write, time_created, time_updated,
                     (SELECT COUNT(*) FROM session_message m WHERE m.session_id = s.id) AS msgs
                     ${callCount}
              FROM ${from} ${where} ORDER BY ${ORDERS[sort as keyof typeof ORDERS]}`)
    .all(...params) as unknown as (SessionRow & { calls?: number })[]
  const limited = bounded(rows, options, "first")
  const now = Date.now()
  if (options.json === true) {
    console.log(JSON.stringify(limited.map((row) => ({
      id: row.id,
      slug: row.slug,
      title: row.title,
      directory: row.directory,
      messages: row.msgs,
      ...(tool === undefined ? {} : { calls: row.calls ?? 0 }),
      cost: numeric(row.cost) ?? null,
      tokens: {
        input: numeric(row.tokens_input) ?? null, output: numeric(row.tokens_output) ?? null,
        reasoning: numeric(row.tokens_reasoning) ?? null, cacheRead: numeric(row.tokens_cache_read) ?? null,
        cacheWrite: numeric(row.tokens_cache_write) ?? null,
        total: [row.tokens_input, row.tokens_output, row.tokens_reasoning, row.tokens_cache_read, row.tokens_cache_write]
          .reduce((sum: number, field) => sum + (numeric(field) ?? 0), 0),
      },
      timeCreated: numeric(row.time_created) ?? null, timeUpdated: numeric(row.time_updated) ?? null,
    })), null, 2))
    return
  }
  const calls = tool === undefined ? [] : ["CALLS"]
  printTable(
    ["ID", "TITLE", "MSGS", ...calls, "IN", "OUT", "RSN", "RD", "COST", "UPDATED"],
    limited.map((row) => [
      row.id.slice(0, 13),
      clip(oneline(row.title) || row.slug || row.id, 40).body,
      String(row.msgs),
      ...(tool === undefined ? [] : [String(row.calls ?? 0)]),
      compact(numeric(row.tokens_input) ?? 0),
      compact(numeric(row.tokens_output) ?? 0),
      compact(numeric(row.tokens_reasoning) ?? 0),
      compact(numeric(row.tokens_cache_read) ?? 0),
      money(numeric(row.cost) ?? 0),
      since(numeric(row.time_updated), now),
    ]),
    [false, false, true, ...calls.map(() => true), true, true, true, true, true, true],
  )
}

// --- messages -------------------------------------------------------------------

const compactJson = (input: unknown) => JSON.stringify(input) ?? "undefined"

type StoredMessage = { id: string; seq: number; type: string; time_created: number; data: unknown }

/** One message in the shape the host hands rows to the plugin: its stored JSON
 *  with the assistant parts attached — session_part rows for current messages,
 *  the inline content of rows written before the host split the table. */
type Message = {
  readonly seq: number; readonly type: string; readonly time_created: number
  readonly data: Record<string, unknown>
  readonly content: readonly unknown[]
}

const rawJson = (input: unknown): unknown => {
  if (typeof input !== "string") return input
  try { return JSON.parse(input) } catch { return undefined }
}

function reader(database: Database) {
  const parts = database.prepare("SELECT data FROM session_part WHERE message_id = ? ORDER BY ordinal")
  return (stored: StoredMessage): Message => {
    const parsed = rawJson(stored.data), data = object(parsed) ? parsed : {}
    const detached = (parts.all(stored.id) as { data: unknown }[]).map((part) => rawJson(part.data))
    if (detached.length) return { seq: stored.seq, type: stored.type, time_created: stored.time_created, data: { ...data, content: detached }, content: detached }
    const content = Array.isArray(data.content) ? data.content : []
    return { seq: stored.seq, type: stored.type, time_created: stored.time_created, data, content }
  }
}

type MessageData = {
  time?: { created?: unknown; firstToken?: unknown; streamed?: unknown; completed?: unknown }
  agent?: unknown
  model?: { id?: unknown; providerID?: unknown; variant?: unknown }
}

const messageData = (message: Message): MessageData => {
  const { data } = message
  return { time: object(data.time) ? data.time : {}, agent: data.agent, model: object(data.model) ? data.model : undefined }
}

const modelLabel = (model: MessageData["model"]): string | null =>
  !model || typeof model.id !== "string" ? null
    : typeof model.variant === "string" && model.variant !== "" ? `${model.id}#${model.variant}` : model.id

/** The plugin's own estimator over the host row shape, for parity with live metering. */
function estimate(message: Message): number {
  let total = durableTokens([{ ...message.data, type: message.type, content: message.content } as unknown as Row])
  const { data } = message
  if (message.type === "compaction") {
    if (typeof data.summary === "string") total += tokens(data.summary)
    const metadata = object(data.metadata) ? data.metadata : undefined
    if (metadata !== undefined && typeof metadata.recent === "string") total += tokens(metadata.recent)
  }
  return total
}

/** One line of what a message says: its text and the tools it called, or a
 *  compaction's summary. */
function preview(message: Message): string {
  const { data } = message
  if (message.type !== "assistant") return typeof data.summary === "string" ? data.summary : typeof data.text === "string" ? data.text : ""
  const texts = message.content.flatMap((part) => object(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [])
  const names = message.content.flatMap((part) => object(part) && part.type === "tool" && typeof part.name === "string" ? [part.name] : [])
  return [texts.join(" "), names.length ? `[${names.join(",")}]` : ""].filter(Boolean).join(" ")
}

function timings(data: MessageData): { ttft: number | undefined; stream: number | undefined } {
  const time = data.time ?? {}
  const created = numeric(time.created), first = numeric(time.firstToken)
  const end = numeric(time.completed) ?? numeric(time.streamed)
  return {
    ttft: created !== undefined && first !== undefined ? first - created : undefined,
    stream: first !== undefined && end !== undefined ? end - first : undefined,
  }
}

function messagesCommand(args: readonly string[], options: Options, database: Database) {
  if (args.length > 1) fail("messages takes at most one session reference")
  const id = ownSession(args, "messages", database)
  const where = ["session_id = ?"], params: SQLInputValue[] = [id], bind = binder(params)
  const types = list(options, "type")
  if (types !== undefined) where.push(`type IN (${types.map((entry) => bind(entry)).join(",")})`)
  seqFilter(options, where, bind)
  const stored = database
    .prepare(`SELECT id, seq, type, time_created, data FROM session_message WHERE ${where.join(" AND ")} ORDER BY seq`)
    .all(...params) as unknown as StoredMessage[]
  const limited = bounded(stored, options, "last")
  const read = reader(database)
  const view = limited.map((row) => {
    const message = read(row), data = messageData(message)
    return { message, data, parts: message.type === "assistant" ? message.content.length : null, timing: timings(data), est: estimate(message) }
  })
  if (options.json === true) {
    console.log(JSON.stringify(view.map(({ message, data, parts, timing, est }) => ({
      seq: message.seq, type: message.type,
      agent: typeof data.agent === "string" ? data.agent : null,
      model: data.model ?? null,
      parts, estTokens: est, preview: clip(oneline(preview(message)), 60).body,
      ttftMs: timing.ttft ?? null, streamMs: timing.stream ?? null,
      created: numeric(message.time_created) ?? null,
    })), null, 2))
    return
  }
  printTable(
    ["SEQ", "TYPE", "AGENT", "MODEL", "PARTS", "EST", "TTFT", "STREAM", "PREVIEW"],
    view.map(({ message, data, parts, timing, est }) => [
      String(message.seq), message.type,
      typeof data.agent === "string" ? data.agent : "-",
      modelLabel(data.model) ?? "-",
      parts === null ? "-" : String(parts),
      compact(est), duration(timing.ttft), duration(timing.stream),
      clip(oneline(preview(message)), 60).body,
    ]),
    [true, false, false, false, true, true, true, true, false],
  )
}

// --- calls ----------------------------------------------------------------------

/** The list filters over calls, and the JSON path each reads. */
const CALL_FILTERS = [["name", "$.name"], ["status", "$.state.status"]] as const

/** Where a call's row lives: its era, then the message and the ordinal that
 *  locate it there. A message written by both eras is read by both. */
type CallWhere = { era: number; message_id: string; ordinal: number }

const callKey = (row: CallWhere) => `${row.era}:${row.message_id}:${row.ordinal}`

/** What locates a call and times it. The payload is read for the rows shown
 *  only: a sweep would otherwise carry every call's input and output into memory. */
type CallKey = CallWhere & {
  session_id: string; seq: number; time_created: number; time_updated: number; model_id: unknown; model_variant: unknown
}

type CallPayload = CallWhere & { data: unknown }

type Call = {
  seq: number; ordinal: number; id: string | null; name: string; status: string; model: string | null
  /** Birth to end — generation and execution together — or null for a call the tool never
   *  started, and for a row of the older inline era, which keeps no record of a call's times. */
  ms: number | null
  /** Generation — from the call's birth to the tool's start — and execution, from the tool's
   *  start to the call's end: so far, for a call still going; null where the record does not
   *  time the span — and both for a call the tool never started. */
  gen: number | null; exec: number | null
  input: unknown; output: unknown; error: unknown; inTokens: number; outTokens: number; created: number
  /** The build the call is laid to, by `health`'s rule — a field only under --build. */
  build?: string
}

/** A span between two of a call's own times, in ms: null unless the record holds
 *  both as numbers and the later is not before the earlier. */
const span = (from: number | undefined, to: number | undefined): number | null =>
  from === undefined || to === undefined || to < from ? null : to - from

/** The statuses a tool call does not leave. */
const CALL_OVER = new Set(["completed", "error"])

/** Metered as the plugin meters a row: the arguments as a tool call, the result
 *  as the host converts it for the provider. A running call has no result yet.
 *  Timed from the call's own record, `time` beside its state: created when the
 *  model began it, ran when the tool started, completed when it ended. A call
 *  the record timed into being whose status is not final is still going: it
 *  ends at the present. One it timed into running but not out — a final status
 *  without an end — takes the span of the row that holds it. One the tool never
 *  started is not timed: its end is the step's, not its own — the step may have
 *  run on for hours beside it — and a row of the inline era, which keeps no
 *  record, is not timed either. */
function toCall(key: CallKey, data: unknown, now: number): Call {
  const parsed = rawJson(data), part = object(parsed) ? parsed : {}
  const state = object(part.state) ? part.state : {}, time = object(part.time) ? part.time : {}
  const call = rowCalls({ id: "", type: "assistant", content: [part] })[0]
  const name = typeof part.name === "string" ? part.name : "?"
  const status = typeof state.status === "string" ? state.status : "?"
  const created = numeric(time.created), ran = numeric(time.ran)
  const completed = numeric(time.completed) ?? (created === undefined || CALL_OVER.has(status) ? undefined : now)
  return {
    seq: key.seq, ordinal: key.ordinal, id: typeof part.id === "string" ? part.id : null, name, status,
    model: modelLabel({ id: key.model_id, variant: key.model_variant }),
    ms: ran === undefined ? null : span(created, completed) ?? key.time_updated - key.time_created,
    gen: span(created, ran), exec: span(ran, completed), created: key.time_created,
    input: state.input ?? null, output: state.content ?? null, error: state.error ?? null,
    inTokens: partTokens({ type: "tool-call", name, input: state.input } as Part),
    outTokens: call ? partTokens({ type: "tool-result", ...call } as Part) : 0,
  }
}

/** The kept keys with their payloads. A message's tool parts are read when its
 *  first kept call is reached and held for the calls that follow it: a sweep's
 *  order is not the statement's, so a message's calls may lie apart and its
 *  parts are read again then — a lookup by primary key, not a pass over the
 *  store. A key whose payload was not read is not shown. One row is built at a
 *  time: a whole-store export is past what memory or one string can hold. A `lay` names
 *  the build each row's call is laid to, for it to carry. */
function* callRows(database: Database, kept: readonly CallKey[], now: number, lay?: (key: CallKey) => string): Generator<{ key: CallKey; call: Call }> {
  const read = database.prepare(overEras(
    (era, index) => `${index} AS era, m.id AS message_id, ${era.ordinal} AS ordinal, ${era.payload} AS data`,
    () => "m.id IN (SELECT value FROM json_each(?))",
  ))
  let held = "", parts = new Map<string, unknown>()
  for (const key of kept) {
    if (key.message_id !== held) {
      const id = JSON.stringify([key.message_id])
      parts = new Map((read.all(id, id) as unknown as CallPayload[]).map((row) => [callKey(row), row.data]))
      held = key.message_id
    }
    const data = parts.get(callKey(key))
    if (data === undefined) continue
    const call = toCall(key, data, now)
    if (lay !== undefined) call.build = lay(key)
    yield { key, call }
  }
}

/** A moment's synchronous wait. */
const WAIT = new Int32Array(new SharedArrayBuffer(4))

/** Writes text to stdout whole and in order. Stdout is blocking under Node — a
 *  file, a terminal or a pipe — so a write to a pipe whose reader is behind
 *  waits, which keeps a whole export out of memory. Anything that reads
 *  process.stdout first makes the pipe non-blocking instead: a full pipe comes
 *  back as EAGAIN and is asked again a moment later. A reader that went away
 *  (EPIPE, as after `| head`) ends the program quietly: its output was cut
 *  short on purpose. */
function writeOut(text: string): void {
  const bytes = Buffer.from(text, "utf8")
  for (let at = 0; at < bytes.length; ) {
    try {
      at += writeSync(1, bytes, at, bytes.length - at)
    } catch (error) {
      if (!(error instanceof Error && "code" in error)) throw error
      if (error.code === "EPIPE") process.exit(0)
      if (error.code === "EAGAIN") { Atomics.wait(WAIT, 0, 0, 1); continue }
      throw error
    }
  }
}

/** The rows as `JSON.stringify(rows, null, 2)` prints them — a pretty array
 *  and a newline — written one row at a time. A row's lines are indented as an
 *  element's are. */
function writeJson<T>(rows: Iterable<T>, asJson: (row: T) => unknown): void {
  writeOut("[")
  let first = true
  for (const row of rows) {
    // A value JSON.stringify leaves out stands as null, as it would in the array.
    writeOut(`${first ? "\n" : ",\n"}  ${(JSON.stringify(asJson(row), null, 2) ?? "null").replace(/\n/g, "\n  ")}`)
    first = false
  }
  writeOut(first ? "]\n" : "\n]\n")
}

function callsCommand(args: readonly string[], options: Options, database: Database) {
  if (args.length > 1) fail('calls takes at most one session reference, or "all"')
  const every = args[0] === "all"
  // A sweep is newest first across sessions that each number their own rows.
  if (every && value(options, "seq") !== undefined) fail("--seq numbers one session's rows and cannot narrow calls all — name the session instead")
  const id = every ? undefined : ownSession(args, "calls", database)
  // What narrows the calls before they are counted and cut: conditions inside
  // each era, then filters over the columns extracted for them.
  const scoped: SQLInputValue[] = [], narrow = binder(scoped)
  const inside: ((era: Era) => string)[] = []
  const grep = value(options, "grep")
  if (grep !== undefined) inside.push((era) => `${era.payload} LIKE ${narrow(`%${escapeLike(grep)}%`)} ESCAPE '\\'`)
  if (id !== undefined) inside.push((era) => `${era.session} = ${narrow(id)}`)
  const names = list(options, "name")
  // A name is first sought in the text around an inline payload before it is parsed.
  if (names !== undefined) inside.push((era) => nameWithin(era, narrow, names))
  const builds = list(options, "build")
  const filters = CALL_FILTERS.filter(([option]) => list(options, option) !== undefined)
  // The eras are composed first: their values are bound as their text is
  // read, once per era, before the values of the filters wrapped around them.
  const calls = overEras((era, index) => [
    `${index} AS era`, `${era.session} AS session_id, m.id AS message_id, m.seq`, `${era.ordinal} AS ordinal`, era.times,
    // The model is the message's, so both eras read it from the same row.
    "json_extract(m.data, '$.model.id') AS model_id, json_extract(m.data, '$.model.variant') AS model_variant",
    ...filters.map(([column, path]) => `json_extract(${era.payload}, '${path}') AS ${column}`),
  ].join(", "), (era) => underScope(era, inside))
  const where: string[] = [], params = [...scoped], bind = binder(params)
  for (const [option] of filters) {
    const entries = list(options, option)!
    where.push(`${option} IN (${entries.map((entry) => bind(entry)).join(",")})`)
  }
  seqFilter(options, where, bind)
  // One read transaction over the keys and every payload read below: the
  // store is WAL, so the server writes on meanwhile, and every row comes from
  // one snapshot of it — a message the host removes meanwhile does not
  // shorten the export.
  database.exec("BEGIN")
  try {
    // --build narrows by what no row holds: the rule that lays a call to a build reads the store's
    // cuts and its checkpoint calls in this snapshot, and narrows before --limit cuts the rows.
    const rule = builds === undefined ? undefined : buildRule(database, builds, names === undefined || names.includes(CHECKPOINT))
    const keys = database
      .prepare(`SELECT * FROM (${calls})${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY ${every ? "time_created DESC, session_id, seq DESC, ordinal DESC" : "seq, ordinal"}`)
      .all(...params) as unknown as CallKey[]
    const chosen = rule === undefined ? keys : keys.filter((key) => rule.wanted.has(rule.lays(key)))
    // One clock for the export: a call still going ends here, and TIME counts from here.
    const now = Date.now(), rows = callRows(database, bounded(chosen, options, every ? "first" : "last"), now, rule?.lays)
    const asJson = ({ key, call }: { key: CallKey; call: Call }): Call | ({ session: string } & Call) => (every ? { session: key.session_id, ...call } : call)
    // --lines takes precedence: the format follows the flag, not whether --json is passed too.
    if (options.lines === true) {
      for (const row of rows) writeOut(`${JSON.stringify(asJson(row)) ?? "null"}\n`)
      return
    }
    if (options.json === true) {
      writeJson(rows, asJson)
      return
    }
    // The cells, not the rows: a table of a whole store keeps a short line per call, never its payload.
    printTable(
      [...(every ? ["SESSION"] : []), "SEQ", "ORD", "NAME", ...(rule ? ["BUILD"] : []), "STATUS", "MS", "GEN", "EXEC", "IN", "OUT", "INPUT", ...(every ? ["TIME"] : [])],
      Array.from(rows, ({ key, call }) => [
        ...(every ? [key.session_id] : []), String(call.seq), String(call.ordinal), call.name, ...(rule ? [call.build!] : []), call.status,
        duration(call.ms ?? undefined), duration(call.gen ?? undefined), duration(call.exec ?? undefined),
        compact(call.inTokens), compact(call.outTokens), clip(oneline(compactJson(call.input)), 70).body, ...(every ? [since(call.created, now)] : []),
      ]),
      [...(every ? [false] : []), true, true, false, ...(rule ? [false] : []), false, true, true, true, true, true, false, ...(every ? [false] : [])],
    )
  } finally {
    database.exec("COMMIT")
  }
}

// --- hits: where phrases occur --------------------------------------------------------

type HitSource = { session_id: string; seq: number; ordinal: number | null; kind: string; text: unknown; created: number }
type Hit = { session_id: string; seq: number; ordinal: number | null; kind: string; word: string; matches: number; context: string; created: number }
type Kind = "user" | "text" | "reasoning"
type Tally = { word: string; user: number; text: number; reasoning: number; rows: number; matches: number }

const KINDS: readonly Kind[] = ["user", "text", "reasoning"]
const byText = (one: string, other: string) => (one < other ? -1 : one > other ? 1 : 0)

/** A phrase as a pattern: its characters read literally, a run of whitespace in it as any run of
 *  whitespace — most of the store's parts hold a line break, and a phrase typed on one line is
 *  meant across one. Under the i flag the pattern alone is folded, so each match is read straight
 *  out of the stored text and nothing is indexed into a copy of it. */
const phrasePattern = (phrase: string) => phrase.split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+")

/** The text around a phrase's first occurrence, `around` characters each side: an end cut for
 *  length marked …, a surrogate pair never split, every run of whitespace as one space, and every
 *  occurrence within the excerpt between » «. */
function excerpt(text: string, matches: readonly { at: number; matched: string }[], around: number): string {
  const first = matches[0]!
  let from = Math.max(0, first.at - around), to = Math.min(text.length, first.at + first.matched.length + around)
  const code = (index: number) => text.charCodeAt(index)
  if (from > 0 && code(from) >= 0xdc00 && code(from) <= 0xdfff && code(from - 1) >= 0xd800 && code(from - 1) <= 0xdbff) from--
  if (to < text.length && code(to - 1) >= 0xd800 && code(to - 1) <= 0xdbff && code(to) >= 0xdc00 && code(to) <= 0xdfff) to++
  const space = (part: string) => part.replace(/\s+/g, " ")
  const pieces: string[] = []
  let cursor = from
  for (const { at, matched } of matches) {
    // One the excerpt cuts through is left as it lies rather than half marked.
    if (at + matched.length > to) break
    pieces.push(space(text.slice(cursor, at)), `»${space(matched)}«`)
    cursor = at + matched.length
  }
  pieces.push(space(text.slice(cursor, to)))
  const body = [from > 0 ? `…${pieces[0]!.trimStart()}` : pieces[0]!, ...pieces.slice(1, -1), to < text.length ? `${pieces.at(-1)!.trimEnd()}…` : pieces.at(-1)!]
  return body.join("").trim()
}

/** `hits`: where phrases occur in a session's text — a user message's, an assistant's text parts and
 *  their reasoning, over both storage eras — or, with all, in every session's. One row per phrase and
 *  part; --count the rows and occurrences per phrase by kind instead. Every row is read in one pass
 *  and matched in memory: an ORDER BY over the parts would copy their whole text out first. */
function hitsCommand(args: readonly string[], options: Options, database: Database, repeated: Repeated) {
  if (args.length > 1) fail('hits takes at most one session reference, or "all"')
  const every = args[0] === "all"
  // A sweep is newest first across sessions that each number their own rows.
  if (every && value(options, "seq") !== undefined) fail("--seq numbers one session's rows and cannot narrow hits all — name the session instead")
  if (options.count === true && options.limit !== undefined) fail("--count counts every row, so --limit is refused here")
  // One phrase per --find, as grep takes each -e: a phrase may hold commas, spaces and a line's words.
  // Of two spellings that would find the same rows — they differ in case or in whitespace alone, which
  // the pattern folds both — the first is kept.
  const words: string[] = [], patterns = new Set<string>()
  for (const given of repeated.find ?? []) {
    const word = given.trim()
    if (!word) fail("--find expects a phrase that is not blank")
    const pattern = phrasePattern(word).toLowerCase()
    if (!patterns.has(pattern)) { patterns.add(pattern); words.push(word) }
  }
  if (!words.length) fail("hits needs a phrase: pass --find TEXT, once per phrase")
  const kinds = list(options, "in") ?? [...KINDS]
  for (const kind of kinds) if (!KINDS.includes(kind as Kind)) fail(`--in expects user, text or reasoning, got "${kind}"`)
  const around = count(options, "around") ?? 60
  const session = every ? undefined : ownSession(args, "hits", database)
  const finds = words.map((word) => ({ word, find: new RegExp(phrasePattern(word), "gi") }))
  // One test tells whether any phrase occurs in a text before each is sought there on its own, so a
  // text with none — nearly every text — costs one pass. Neither pattern is tested with the g flag,
  // which would leave the next test to start where the last match ended.
  const any = new RegExp(finds.map((find) => find.find.source).join("|"), "i")
  const parts = kinds.filter((kind) => kind !== "user"), user = kinds.includes("user")
  // Where text is stored, each read alike: a user message's text; a part that is a row of
  // session_part; a part inline in an assistant message of the older era. A row whose text is not a
  // string never comes through. Each statement's parameters follow its text: the scope's value,
  // then the --seq bounds, then the kinds it admits.
  const marks = parts.map(() => "?").join(",")
  const sources = [
    ...(user ? [{
      session: "m.session_id", kinds: [] as string[],
      sql: (scope: string, window: string) => `SELECT m.session_id, m.seq, NULL AS ordinal, 'user' AS kind, json_extract(m.data, '$.text') AS text, m.time_created AS created
              FROM session_message m WHERE ${scope}${window} AND m.type = 'user' AND json_type(m.data, '$.text') = 'text'`,
    }] : []),
    ...(parts.length ? [
      {
        session: "p.session_id", kinds: parts,
        sql: (scope: string, window: string) => `SELECT p.session_id, m.seq, p.ordinal, p.type AS kind, json_extract(p.data, '$.text') AS text, p.time_created AS created
              FROM session_part p JOIN session_message m ON m.id = p.message_id WHERE ${scope}${window} AND p.type IN (${marks}) AND json_type(p.data, '$.text') = 'text'`,
      },
      {
        session: "m.session_id", kinds: parts,
        sql: (scope: string, window: string) => `SELECT m.session_id, m.seq, j.key AS ordinal, json_extract(j.value, '$.type') AS kind, json_extract(j.value, '$.text') AS text, m.time_created AS created
              FROM session_message m, json_each(m.data, '$.content') j WHERE ${scope}${window} AND m.type = 'assistant' AND json_extract(j.value, '$.type') IN (${marks}) AND json_type(j.value, '$.text') = 'text'`,
      },
    ] : []),
  ]
  const rows: Hit[] = [], seen = new Set<string>()
  // One read transaction over the fork relation and every row read below: the store is WAL, so the
  // server writes on meanwhile, and every row comes from one snapshot of it.
  database.exec("BEGIN")
  try {
    // A fork repeats the rows of the session it came from — a copy keeps its kind, its time and its
    // text — and a fork of a fork repeats both. The sessions nothing forked from are read first,
    // then each level of forks. A forked session's row is dropped when an earlier read met its like;
    // a row of a session nothing forked from always stands, so two sessions that merely hold the same
    // words at the same instant keep them both.
    const levels = every ? forkLevels(database) : [], forked = new Set(levels.flat())
    // A digest is worth taking only where a copy can meet the row it repeats: in a forked session, and
    // in one a fork repeats. In every other session, nearly all of a store's, no row is compared.
    const digested = new Set(every ? [...forked, ...forkParents(database).values()] : [])
    // A count needs where each occurrence lies no more than it needs the text.
    const counting = options.count === true
    const take = (row: HitSource) => {
      const text = row.text
      if (typeof text !== "string" || !any.test(text)) return
      const found: { word: string; matches: number; context: string }[] = []
      for (const { word, find } of finds) {
        const occurrences: { at: number; matched: string }[] = []
        let matches = 0
        for (const match of text.matchAll(find)) { matches++; if (!counting) occurrences.push({ at: match.index!, matched: match[0] }) }
        if (matches) found.push({ word, matches, context: counting ? "" : excerpt(text, occurrences, around) })
      }
      if (!found.length) return
      if (digested.has(row.session_id)) {
        const key = `${row.kind}\0${row.created}\0${createHash("sha1").update(text).digest("base64")}`
        if (forked.has(row.session_id) && seen.has(key)) return
        seen.add(key)
      }
      for (const { word, matches, context } of found) rows.push({ session_id: row.session_id, seq: row.seq, ordinal: row.ordinal, kind: row.kind, word, matches, context, created: row.created })
    }
    const scan = (scope: { sql: (column: string) => string; value?: SQLInputValue }) => {
      const params: SQLInputValue[] = [], bind = binder(params), seq: string[] = []
      if (scope.value !== undefined) params.push(scope.value)
      seqFilter(options, seq, bind)
      const window = seq.length ? ` AND ${seq.join(" AND ")}` : ""
      for (const source of sources) {
        const statement = database.prepare(source.sql(scope.sql(source.session), window))
        for (const row of statement.iterate(...params, ...source.kinds) as Iterable<HitSource>) take(row)
      }
    }
    if (every) {
      scan(forked.size ? { sql: (column) => `${column} NOT IN (SELECT value FROM json_each(?))`, value: JSON.stringify([...forked]) } : { sql: () => "1" })
      for (const level of levels) for (const fork of level) scan({ sql: (column) => `${column} = ?`, value: fork })
    } else scan({ sql: (column) => `${column} = ?`, value: session })
  } finally {
    database.exec("COMMIT")
  }
  if (options.count === true) {
    const tally: Tally[] = words.map((word) => ({ word, user: 0, text: 0, reasoning: 0, rows: 0, matches: 0 }))
    const byWord = new Map(tally.map((entry) => [entry.word, entry]))
    for (const row of rows) {
      const entry = byWord.get(row.word)!
      entry[row.kind as Kind]++
      entry.rows++
      entry.matches += row.matches
    }
    // --lines takes precedence here too: each phrase's count compact on its own line.
    if (options.lines === true) { for (const entry of tally) writeOut(`${JSON.stringify(entry)}\n`); return }
    if (options.json === true) { console.log(JSON.stringify(tally, null, 2)); return }
    printTable(
      ["WORD", "USER", "TEXT", "REASONING", "ROWS", "MATCHES"],
      tally.map((entry) => [entry.word, String(entry.user), String(entry.text), String(entry.reasoning), String(entry.rows), String(entry.matches)]),
      [false, true, true, true, true, true],
    )
    return
  }
  // A sweep is newest first; one session's rows are read oldest first, a part by its ordinal, a
  // phrase by its word — the id and the word break ties, so a listing reads the same whatever order
  // the statements found their rows in.
  const depth = (row: Hit) => row.ordinal ?? -1
  rows.sort(every
    ? (a, b) => b.created - a.created || byText(a.session_id, b.session_id) || b.seq - a.seq || depth(b) - depth(a) || byText(a.word, b.word)
    : (a, b) => a.seq - b.seq || depth(a) - depth(b) || byText(a.word, b.word))
  const kept = bounded(rows, options, every ? "first" : "last")
  // One clock for the listing: TIME counts from here.
  const now = Date.now()
  const fields = ({ seq, ordinal, kind, word, matches, context, created }: Hit) => ({ seq, ordinal, kind, word, matches, context, created })
  const asJson = (row: Hit) => (every ? { session: row.session_id, ...fields(row) } : fields(row))
  // --lines takes precedence: the format follows the flag, not whether --json is passed too.
  if (options.lines === true) { for (const row of kept) writeOut(`${JSON.stringify(asJson(row))}\n`); return }
  if (options.json === true) { writeJson(kept, asJson); return }
  printTable(
    [...(every ? ["SESSION"] : []), "SEQ", "ORD", "IN", "WORD", "MATCHES", "CONTEXT", ...(every ? ["TIME"] : [])],
    kept.map((row) => [
      ...(every ? [row.session_id] : []), String(row.seq), row.ordinal === null ? "-" : String(row.ordinal), row.kind, row.word, String(row.matches), row.context,
      ...(every ? [since(row.created, now)] : []),
    ]),
    [...(every ? [false] : []), true, true, false, false, true, false, ...(every ? [false] : [])],
  )
}

// --- show ------------------------------------------------------------------------

type Block = { label: string; body: string }

const itemText = (item: unknown): string => {
  if (!object(item)) return compactJson(item)
  if (item.type === "text") return typeof item.text === "string" ? item.text : ""
  if (item.type === "media") return `[media ${object(item.media) && typeof item.media.mediaType === "string" ? item.media.mediaType : "?"}]`
  return compactJson(item)
}

function partBlock(part: unknown, index: number): Block {
  if (!object(part)) return { label: `#${index} ?`, body: compactJson(part) }
  if (part.type === "text" || part.type === "reasoning") {
    return { label: `#${index} ${part.type}`, body: typeof part.text === "string" ? part.text : "" }
  }
  if (part.type === "tool" && typeof part.name === "string" && object(part.state)) {
    const state = part.state, lines = [`in:  ${compactJson(state.input)}`]
    if (Array.isArray(state.content)) lines.push(`out: ${state.content.map(itemText).join("\n")}`)
    if (state.error !== undefined) lines.push(`err: ${compactJson(state.error)}`)
    return { label: `#${index} tool ${part.name}${typeof state.status === "string" ? ` (${state.status})` : ""}`, body: lines.join("\n") }
  }
  return { label: `#${index} ${typeof part.type === "string" ? part.type : "?"}`, body: compactJson(part) }
}

/** Blocks over the stored object — summary and compaction metadata included. */
function blocksFor(message: Message): Block[] {
  const { data } = message
  const blocks: Block[] = []
  if (message.content.length) message.content.forEach((part, index) => blocks.push(partBlock(part, index)))
  else if (typeof data.text === "string") blocks.push({ label: "text", body: data.text })
  if (typeof data.summary === "string") blocks.push({ label: "summary", body: data.summary })
  const metadata = object(data.metadata) ? data.metadata : undefined
  blocks.push(...inflightBlocks(metadata))
  if (metadata !== undefined && typeof metadata.recent === "string") blocks.push({ label: "recent", body: metadata.recent })
  if (!blocks.length) blocks.push({ label: "data", body: compactJson(data) })
  return blocks
}

function showCommand(args: readonly string[], options: Options, database: Database) {
  if (args.length > 2) fail('show takes a session reference and an optional message seq, or just a seq in the session ocq runs in')
  // A lone number is a seq: no session reference starts with digits.
  const [reference, seq] = args.length === 1 && /^\d+$/.test(args[0]!) ? [undefined, args[0]] : args
  if (seq !== undefined && !/^\d+$/.test(seq)) fail(`seq must be a non-negative integer, got "${seq}"`)
  const id = ownSession(reference === undefined ? [] : [reference], "show", database)
  const selector = "SELECT id, seq, type, time_created, data FROM session_message WHERE session_id = ?"
  const row = seq !== undefined
    ? database.prepare(`${selector} AND seq = ?`).get(id, Number(seq)) as StoredMessage | undefined
    : database.prepare(`${selector} ORDER BY seq DESC LIMIT 1`).get(id) as StoredMessage | undefined
  if (!row) fail(`no ${seq !== undefined ? `message ${seq} ` : "messages "}in ${id}`)
  const message = reader(database)(row)
  const data = messageData(message)
  const part = count(options, "part")
  const { content } = message
  if (options.json === true) {
    // Raw fidelity: the stored JSON as it lies in the database, with parts
    // re-attached from session_part where the host keeps them.
    console.log(JSON.stringify(part === undefined ? message.data
      : content.length === 0 ? fail(`--part ${part}: this message has no parts array (its text is shown directly)`)
      : part < content.length ? content[part] : fail(`--part ${part}: this message has ${content.length} parts`), null, 2))
    return
  }
  const maxChars = count(options, "max-chars") ?? 600
  if (maxChars < 1) fail("--max-chars expects a positive integer")
  const timing = timings(data), model = modelLabel(data.model)
  const created = numeric(message.time_created) ?? numeric(data.time?.created)
  console.log([
    id, `#${message.seq}`, message.type,
    typeof data.agent === "string" ? data.agent : "-",
    model ?? "-",
    created === undefined ? "-" : new Date(created).toISOString().slice(0, 19) + "Z",
    `ttft ${duration(timing.ttft)}`,
    `stream ${duration(timing.stream)}`,
    `est ${compact(estimate(message))}`,
  ].join("  "))
  const blocks = blocksFor(message)
  if (part !== undefined) {
    if (!content.length) fail(`--part ${part}: this message has no parts array (its text is shown directly)`)
    if (part >= content.length) fail(`--part ${part}: this message has ${content.length} parts`)
  }
  for (const block of part === undefined ? blocks : [blocks[part]!]) {
    console.log(block.label)
    const clipped = clip(block.body, maxChars)
    for (const line of clipped.body.split("\n")) console.log(`  ${line}`)
    if (clipped.more > 0) console.log(`  … +${clipped.more} more chars`)
  }
}

// --- cuts -----------------------------------------------------------------------

const AUTHORS = ["main", "compactor", "legacy", "native", "unknown"] as const
type Author = (typeof AUTHORS)[number]
type CutRow = StoredMessage & { session_id: string; sub: number; unread: number }
type Cut = {
  session: string; seq: number; status: string; author: Author; build: string | null; model: string | null; generator: string | null
  est: number; summary: string; created: number
  sub: boolean; unread: boolean; before: readonly string[]; after: string
}

// Conditions on a session_message row, as SQL over an alias. A toolful row
// called a tool: a session_part row for current messages, inline content for
// older ones. A reading row acts on what precedes it: a user message, or an
// assistant message that went on to call tools — an idle marker or a
// text-only reply shows that nobody read on.
const TOOLFUL = (r: string) => `((EXISTS (SELECT 1 FROM session_part p WHERE p.message_id = ${r}.id AND p.type = 'tool')
  OR EXISTS (SELECT 1 FROM json_each(${r}.data, '$.content') j WHERE json_extract(j.value, '$.type') = 'tool')))`
const READING = (r: string) => `(${r}.type = 'user' OR (${r}.type = 'assistant' AND ${TOOLFUL(r)}))`
// The row was read: a later row reads it before any later cut replaces it.
const READ = (m: string) => `EXISTS (SELECT 1 FROM session_message r WHERE r.session_id = ${m}.session_id AND r.seq > ${m}.seq
  AND r.seq < COALESCE((SELECT MIN(c.seq) FROM session_message c WHERE c.session_id = ${m}.session_id AND c.type = 'compaction' AND c.seq > ${m}.seq), 9223372036854775807)
  AND ${READING("r")})`
// The row belongs to a subagent's session.
const SUB = (m: string) => `EXISTS (SELECT 1 FROM session_v2 s WHERE s.id = ${m}.session_id AND s.parent_id IS NOT NULL)`
// The tool names an assistant row called, in order.
const NAMES = (r: string) => `COALESCE((SELECT group_concat(json_extract(p.data, '$.name'), ',' ORDER BY p.ordinal) FROM session_part p WHERE p.message_id = ${r}.id AND p.type = 'tool'),
  (SELECT group_concat(json_extract(j.value, '$.name'), ',') FROM json_each(${r}.data, '$.content') j WHERE json_extract(j.value, '$.type') = 'tool'))`

type WindowRow = { type: string; reading: number; names: unknown }

/** A row as an entry: its type, and for an assistant row the tools it called — the first three, then how many more. */
function entry(row: WindowRow): string {
  if (typeof row.names !== "string") return row.type
  const names = row.names.split(",")
  return `${row.type}[${names.slice(0, 3).join(",")}${names.length > 3 ? `+${names.length - 3}` : ""}]`
}

/** The rows around a cut, as entries. Before: the four nearest earlier rows, oldest first. After: the rows up to and including the first that reads the cut or replaces it — four shown, the rest counted. Both statements are prepared once; a loop that breaks out of iterate() leaves its statement ready for the next cut. */
function neighbourhood(database: Database) {
  const before = database.prepare(`SELECT r.type, ${NAMES("r")} AS names FROM session_message r WHERE r.session_id = ? AND r.seq < ? ORDER BY r.seq DESC LIMIT 4`)
  const after = database.prepare(`SELECT r.id, r.type, ${READING("r")} AS reading, ${NAMES("r")} AS names FROM session_message r WHERE r.session_id = ? AND r.seq > ? ORDER BY r.seq`)
  return (session: string, seq: number): { before: string[]; after: string } => {
    const earlier = (before.all(session, seq) as unknown as WindowRow[]).reverse()
    const following: WindowRow[] = []
    let more = 0
    for (const row of after.iterate(session, seq) as Iterable<WindowRow>) {
      if (following.length < 4) following.push(row)
      else more++
      if (row.reading === 1 || row.type === "compaction") break
    }
    return { before: earlier.map(entry), after: following.map(entry).join(" ") + (more ? ` +${more}` : "") }
  }
}

/** Entries joined within a width: whole entries go from the farthest end until they fit; a lone entry too long by itself is cut at a character boundary. */
function within(entries: readonly string[], max: number): string {
  let kept = entries
  while (kept.length > 1 && [...kept.join(" ")].length > max) kept = kept.slice(1)
  const text = kept.join(" "), clipped = clip(text, max - 1)
  return clipped.more > 0 ? `${clipped.body}…` : text
}

/** Who wrote the state a compaction row carries. The plugin records its author
 *  in metadata.nextdcp; an older build left only the version marker; the
 *  host's own compaction leaves neither — the native fallback nextdcp warns
 *  about. `build` is the nextdcp build that wrote it, `null` before 0.35.0 and
 *  for a native cut. `generator` names the stateless compaction model when one
 *  wrote the handoff; without it the row's model, the session model, did. */
function cutAuthor(data: Record<string, unknown>): { author: Author; build: string | null; generator: string | null } {
  const metadata = object(data.metadata) ? data.metadata : undefined
  const next = metadata !== undefined && object(metadata.nextdcp) ? metadata.nextdcp : undefined
  const build = typeof next?.build === "string" ? next.build : null
  if (!next) return { author: "native", build: null, generator: null }
  // No build before this one recorded an author beyond main and compactor, and an older one recorded none:
  // an author this ocq does not know is a newer nextdcp build's, never a legacy one's — nor is a build's that left none.
  const author = next.author === "main" || next.author === "compactor" ? next.author : next.author === undefined && build === null ? "legacy" : "unknown"
  return { author, build, generator: typeof next.model === "string" ? next.model : null }
}

function toCut(row: CutRow, read: (row: StoredMessage) => Message): Omit<Cut, "before" | "after"> {
  const message = read(row), { data } = message, { author, build, generator } = cutAuthor(data)
  return {
    session: row.session_id, seq: row.seq, author, build, generator,
    status: typeof data.status === "string" ? data.status : "?",
    model: generator ?? modelLabel(object(data.model) ? data.model : undefined),
    est: estimate(message), summary: typeof data.summary === "string" ? data.summary : "", created: row.time_created,
    sub: row.sub === 1, unread: row.unread === 1,
  }
}

function cutsCommand(args: readonly string[], options: Options, database: Database) {
  if (args.length > 1) fail('cuts takes at most one session reference, or "all"')
  const every = args[0] === "all"
  const id = every ? undefined : ownSession(args, "cuts", database)
  const authors = list(options, "author")
  for (const author of authors ?? []) if (!(AUTHORS as readonly string[]).includes(author)) fail(`--author expects main, compactor, legacy, native or unknown, got "${author}"`)
  const where: string[] = ["m.type = 'compaction'"], params: SQLInputValue[] = [], bind = binder(params)
  if (id !== undefined) where.push(`m.session_id = ${bind(id)}`)
  seqFilter(options, where, bind)
  if (options.unread === true) where.push(`NOT ${READ("m")}`)
  const rows = database
    .prepare(`SELECT m.id, m.session_id, m.seq, m.type, m.time_created, m.data, ${SUB("m")} AS sub, NOT ${READ("m")} AS unread
              FROM session_message m
              WHERE ${where.join(" AND ")} ORDER BY ${every ? "m.time_created DESC, m.session_id, " : ""}m.seq`)
    .all(...params) as unknown as CutRow[]
  const read = reader(database), around = neighbourhood(database)
  const matched = rows.map((row) => toCut(row, read)).filter((cut) => authors === undefined || authors.includes(cut.author))
  // The rows around a cut are read for the cuts shown only. Across every session the cuts are newest first, so --seq anchors nothing there.
  const cuts = bounded(matched, options, every ? "first" : "last").map((cut) => ({ ...cut, ...around(cut.session, cut.seq) })), now = Date.now()
  if (options.json === true) {
    console.log(JSON.stringify(cuts.map((cut) => ({
      session: cut.session, seq: cut.seq, status: cut.status, author: cut.author, build: cut.build, model: cut.model, generator: cut.generator,
      estTokens: cut.est, preview: clip(oneline(cut.summary), 60).body, created: cut.created,
      sub: cut.sub, unread: cut.unread, before: cut.before.join(" "), after: cut.after,
    })), null, 2))
    return
  }
  printTable(
    [...(every ? ["SESSION"] : []), "SEQ", "AUTHOR", "STATUS", "MODEL", "EST", "FLAGS", "SUMMARY", "BEFORE", "TIME"],
    cuts.map((cut) => [
      ...(every ? [cut.session] : []), String(cut.seq), cut.author, cut.status, cut.model ?? "-", compact(cut.est),
      [cut.sub && "sub", cut.unread && "unread"].filter(Boolean).join(",") || "-",
      clip(oneline(cut.summary), 60).body, cut.before.length ? within(cut.before, 40) : "-", since(cut.created, now),
    ]),
    [...(every ? [false] : []), true, false, false, false, true, false, false, false, false],
  )
}

// --- state ----------------------------------------------------------------------

/** The plugin's namespace in the host's kv table: `plugin:` plus the UTF-16
 *  code units of its name as four-digit hex, then `:`. */
const STORE = `plugin:${[..."nextdcp"].map((char) => char.charCodeAt(0).toString(16).padStart(4, "0")).join("")}:sessions/`

/** A stored value decodes twice: the host wraps every string it stores, and
 *  the plugin stores its records as JSON strings. A plain text (the latest
 *  warning) is kept as is when its second parse fails. */
function stored(value: string): unknown {
  let parsed: unknown = JSON.parse(value)
  if (typeof parsed === "string") { try { parsed = JSON.parse(parsed) } catch { /* plain text */ } }
  return parsed
}

type Warning = { time: number; message: string }
type Records = { records: Map<string, Record<string, unknown>>; warnings: Warning[]; updated: number }
/** A checkpoint record on a session's chain; seq is its compaction row's, null once that row is gone. */
type Checkpoint = { id: string; seq: number | null; record: Record<string, unknown> }
type StateEntry = { session: string; head: { id: string; seq: number } | null; chain: number; checkpoints: readonly Checkpoint[]; warnings: readonly Warning[]; updated: number }

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [])

/** Checkpoint records and fallback warnings under the plugin's session
 *  namespaces: one session's, or every session that has any. Keys are read in
 *  a bounded range off the kv index and filtered by kind in SQL, so no row or
 *  call payload is ever decoded. */
function storedRecords(database: Database, id: string | undefined): Map<string, Records> {
  const from = STORE + (id === undefined ? "" : `${encodeURIComponent(id)}/`), to = `${from.slice(0, -1)}0`
  const rows = database.prepare(`SELECT key, value, time_updated FROM kv
    WHERE key >= ? AND key < ? AND (key LIKE '%/checkpoints/%' OR key LIKE '%/model/warnings')`).all(from, to) as
    { key: string; value: string; time_updated: number }[]
  const sessions = new Map<string, Records>()
  for (const row of rows) {
    const session = decodeURIComponent(row.key.slice(STORE.length).split("/")[0]!)
    const entry = sessions.get(session) ?? { records: new Map<string, Record<string, unknown>>(), warnings: [], updated: 0 }
    sessions.set(session, entry)
    entry.updated = Math.max(entry.updated, row.time_updated)
    let value: unknown
    try { value = stored(row.value) } catch { continue } // An unreadable record is skipped, as the plugin skips it.
    if (row.key.includes("/checkpoints/")) {
      if (object(value)) entry.records.set(decodeURIComponent(row.key.slice(row.key.lastIndexOf("/") + 1)), value)
    } else if (Array.isArray(value)) {
      entry.warnings = value.flatMap((item) => object(item) && typeof item.time === "number" && typeof item.message === "string" ? [{ time: item.time, message: item.message }] : [])
    }
  }
  return sessions
}

/** Every completed compaction row: its seq by message id, and per session the latest — the checkpoint the plugin resolves memory from. */
function compactions(database: Database) {
  const seqs = new Map<string, number>(), latest = new Map<string, { id: string; seq: number }>()
  const rows = database.prepare(`SELECT session_id, id, seq FROM session_message
    WHERE type = 'compaction' AND json_extract(data, '$.status') = 'completed' ORDER BY seq`).all() as { session_id: string; id: string; seq: number }[]
  for (const row of rows) { seqs.set(row.id, row.seq); latest.set(row.session_id, { id: row.id, seq: row.seq }) }
  return { seqs, latest }
}

/** The head's records, oldest first: each record's parent, back to the first or to a cut that left none — a native one, which the plugin cannot inherit from either. */
function chainOf(records: ReadonlyMap<string, Record<string, unknown>>, seqs: ReadonlyMap<string, number>, head: { id: string } | null): Checkpoint[] {
  const chain: Checkpoint[] = [], seen = new Set<string>()
  for (let id = head?.id; id !== undefined && records.has(id) && !seen.has(id);) {
    seen.add(id)
    chain.unshift({ id, seq: seqs.get(id) ?? null, record: records.get(id)! })
    const parent = records.get(id)!.parent
    id = typeof parent === "string" ? parent : undefined
  }
  return chain
}

/** One checkpoint's block: its place on the chain, and the working state the next context reads from it. */
function printCheckpoint(session: string, label: string, record: Record<string, unknown>) {
  console.log(`${session}  ${label}`)
  const episode = object(record.episode) ? record.episode : undefined
  const working = object(record.working) ? record.working : undefined
  const items = (name: string, list: readonly string[]) => { if (list.length) console.log(`${name} (${list.length}):\n${list.map((item) => `  - ${item}`).join("\n")}`) }
  // What this build cannot read, it names. The writer admits a field or an entry
  // only in the shape of its own build, so one stored beyond that shape came from
  // a writer this build does not know: an older ocq must not print a state
  // shorter than the one stored without saying so.
  const unread = new Map<string, number>()
  const count = (name: string, stored: unknown, shown: number) => {
    const total = Array.isArray(stored) ? stored.length : stored === undefined ? 0 : 1
    if (total > shown) unread.set(name, total - shown)
  }
  /** Rules as the next context reads them, each with the user's words that prove
   *  it: a bare string is an older record's rule, the user's own words. */
  const rules = (list: unknown): readonly (readonly [string, string | undefined])[] => (Array.isArray(list) ? list : []).flatMap((item: unknown): readonly (readonly [string, string | undefined])[] => {
    if (!object(item)) return typeof item === "string" ? [[item, undefined] as const] : []
    const rule = typeof item.rule === "string" ? item.rule : "", quote = typeof item.quote === "string" ? item.quote : ""
    const proof = typeof item.messageID === "string" && item.messageID && quote && quote !== rule ? quote : undefined
    return rule ? [[rule, proof] as const] : []
  })
  // A merge of standing rules is its own proof, and an older record's rule is the
  // user's words already: neither has a line beneath it.
  const constraints = (list: unknown) => {
    const entries = rules(list)
    count("constraints", list, entries.length)
    if (entries.length) console.log(`constraints (${entries.length}):\n${entries.map(([rule, proof]) => `  - ${rule}${proof ? `\n      user: ${proof}` : ""}`).join("\n")}`)
  }
  if (working) {
    count("objective", working.objective, typeof working.objective === "string" ? 1 : 0)
    if (typeof working.objective === "string") console.log(`objective: ${working.objective}`)
    // The reply language, as the next context reads it: shown only when one is set — a blank clears it.
    count("replyLanguage", working.replyLanguage, typeof working.replyLanguage === "string" ? 1 : 0)
    const language = typeof working.replyLanguage === "string" ? working.replyLanguage.trim() : ""
    if (language) console.log(`reply language: ${language}`)
    // Lanes as the next context reads them; an unreadable entry is skipped, as in every other list, and counted.
    const lanes = Array.isArray(working.lanes) ? working.lanes.flatMap((lane: unknown) => {
      if (!object(lane) || typeof lane.lane !== "string" || !lane.lane) return []
      const status = lane.status === "active" || lane.status === "done" ? lane.status : "pending"
      return [laneLine({ lane: lane.lane, status, ...(typeof lane.doneWhen === "string" ? { doneWhen: lane.doneWhen } : {}), ...(typeof lane.evidence === "string" ? { evidence: lane.evidence } : {}) })]
    }) : []
    items("lanes", lanes)
    count("lanes", working.lanes, lanes.length)
    constraints(working.constraints)
    const state = strings(working.state), next = strings(working.next)
    items("state", state)
    count("state", working.state, state.length)
    items("next", next)
    count("next", working.next, next.length)
    const references = Array.isArray(working.references)
      ? working.references.flatMap((ref) => (object(ref) && typeof ref.id === "string" && typeof ref.why === "string" ? [`${ref.id}: ${ref.why}`] : [])) : []
    count("references", working.references, references.length)
    if (references.length) console.log(`references (${references.length}): ${references.join("; ")}`)
    // The spill pointer, as the next context reads it: the file and how many batches it names.
    const pointer: Record<string, unknown> = object(working.spilled) ? working.spilled : {}
    const batches = Array.isArray(pointer.batches) ? pointer.batches : []
    count("spilled", working.spilled, batches.length ? 1 : 0)
    if (batches.length && typeof pointer.file === "string")
      console.log(`spilled: ${batches.length} ${batches.length === 1 ? "batch" : "batches"} in ${pointer.file}`)
  } else {
    // A stored working state of another shape is not shown, and is counted, as a mis-shaped entry is.
    if (record.working !== undefined) unread.set("working", 1)
    constraints(record.constraints)
    const summary = typeof episode?.summary === "string" ? oneline(episode.summary) : ""
    if (summary) console.log(`summary: ${clip(summary, 120).body}`)
  }
  // A stored field outside the lists this build reads was written by a writer this build does not know,
  // as was an entry left unread above: named as stored and not shown, instead of skipped in silence.
  // The check reads the shape, not the writer — a test, an adapter or a hand edit stores the same shape.
  const unknown = [
    ...Object.keys(record).filter((key) => !Object.hasOwn(RECORD_FIELDS, key)).map((key) => `record.${key}`),
    ...Object.keys(working ?? {}).filter((key) => !WORKING_FIELDS.includes(key)),
  ]
  const foreign = "stored by a writer this build does not know (a newer nextdcp or another tool)"
  if (unknown.length) console.log(`unknown fields (${unknown.length}): ${unknown.join(", ")} — ${foreign}; not shown here`)
  if (unread.size) console.log(`not shown (${[...unread.values()].reduce((total, n) => total + n, 0)}), of a shape this build does not read: ${[...unread].map(([name, n]) => `${name} ${n}`).join(", ")} — ${foreign}`)
  if (typeof record.note === "string") console.log(`note: ${record.note}`)
}

/** A session's state: the checkpoints shown, oldest first, then the head's row when no record answers it, and its warnings once. */
function printState({ session, head, chain, checkpoints, warnings }: StateEntry) {
  // Several checkpoints are each numbered by their place; one is placed by the chain's length alone.
  const first = chain - checkpoints.length + 1
  for (const [index, { id, seq, record }] of checkpoints.entries()) {
    const episode = object(record.episode) ? record.episode : undefined
    printCheckpoint(session, `checkpoint ${id}${seq === null ? "" : ` (#${seq})`}  episode ${typeof episode?.id === "string" ? episode.id : "?"}${typeof record.author === "string" ? ` ${record.author}` : ""}${episode?.native ? " native" : ""}  chain ${first + index}${checkpoints.length > 1 ? ` of ${chain}` : ""}`, record)
  }
  if (!checkpoints.length) {
    console.log(`${session}  ${head ? `checkpoint ${head.id} (#${head.seq}) without a nextdcp record` : "no completed compaction"}`)
  }
  if (!warnings.length) console.log("warnings: none")
  else {
    console.log(`warnings (${warnings.length}, latest ${new Date(Math.max(...warnings.map((item) => item.time))).toISOString().slice(0, 19)}Z):`)
    for (const item of warnings) console.log(`  - ${item.message}`)
  }
}

function stateCommand(args: readonly string[], options: Options, database: Database) {
  if (args.length > 1) fail('state takes at most one session reference, or "all"')
  const every = args[0] === "all"
  const id = every ? undefined : ownSession(args, "state", database)
  // The sweep shows each head; one session shows its head too, until --limit N or --all opens the chain behind it.
  const history = !every && (options.all === true || options.limit !== undefined)
  const { seqs, latest } = compactions(database)
  const entries: StateEntry[] = [...storedRecords(database, id)].map(([session, { records, warnings, updated }]) => {
    const head = latest.get(session) ?? null, chain = chainOf(records, seqs, head)
    return { session, head, chain: chain.length, checkpoints: history ? bounded(chain, options, "last") : chain.slice(-1), warnings, updated }
  }).sort((a, b) => b.updated - a.updated || (a.session < b.session ? -1 : a.session > b.session ? 1 : 0))
  const shown = every ? bounded(entries, options, "first") : entries
  if (options.json === true) {
    console.log(JSON.stringify(shown.map(({ updated: _updated, ...entry }) => entry), null, 2))
    return
  }
  if (!shown.length) fail(`no nextdcp records${id === undefined ? " in any session" : ` for ${id}`}`)
  for (const entry of shown) printState(entry)
}

// --- health ----------------------------------------------------------------------

/** The one tool `health` reads, and `calls --build` lays calls by. */
const CHECKPOINT = "checkpoint_now"

type ToolCallRow = {
  ordinal: number; session_id: string; seq: number; time_created: number; call_id: string | null
  status: unknown; error_type: unknown; error_message: unknown; result: unknown; time_ran: unknown; time_completed: unknown
}
type HealthCutRow = { session_id: string; seq: number; time_created: number; next: unknown; sub: number; unread: number }

/** Each forked session and the session it was forked from. */
function forkParents(database: Database): Map<string, string> {
  return new Map((database.prepare("SELECT id, fork_session_id FROM session_v2 WHERE fork_session_id IS NOT NULL").all() as { id: string; fork_session_id: string }[]).map((row) => [row.id, row.fork_session_id]))
}

/** For each forked session, the session whose rows it repeats, followed to
 *  the first: a session forked from a forked one repeats them both. */
function forkRoots(database: Database): Map<string, string> {
  const forks = forkParents(database)
  const roots = new Map<string, string>()
  for (const id of forks.keys()) {
    const seen = new Set([id])
    let root = forks.get(id)!
    while (forks.has(root) && !seen.has(root)) { seen.add(root); root = forks.get(root)! }
    roots.set(id, root)
  }
  return roots
}

/** The forked sessions by how many forks deep they sit, the shallowest level first and by id within
 *  a level: a fork of a fork repeats the rows of the fork it came from, which is to be read first. */
function forkLevels(database: Database): string[][] {
  const parents = forkParents(database), byDepth = new Map<number, string[]>()
  for (const id of parents.keys()) {
    const walked = new Set([id])
    let depth = 1, parent = parents.get(id)!
    while (parents.has(parent) && !walked.has(parent)) { walked.add(parent); depth++; parent = parents.get(parent)! }
    const level = byDepth.get(depth)
    if (level) level.push(id)
    else byDepth.set(depth, [id])
  }
  // By depth with none skipped: where the only forks form a cycle, a malformed store, the first is deeper than one.
  return [...byDepth].sort(([one], [other]) => one - other).map(([, level]) => level.sort())
}

/** A session's root — itself, or the first session whose rows a fork of it repeats — as `fold` names a row's. */
function rooted(database: Database): (session: string) => string {
  const roots = forkRoots(database)
  return (session) => roots.get(session) ?? session
}

/** The plugin's calls of one tool as `health` and `census` count them and `calls --build` lays
 *  calls by: every one, each with what its result said, the time of its row — which the two eras
 *  read from different tables — and the record the host keeps beside the call's state, the
 *  tool's start and end. Unlike `calls`, every row's result is read: every row is counted, and
 *  a row after a staged call tells how that call ended. */
function pluginCalls(database: Database, tool: string): ToolCallRow[] {
  const scoped: SQLInputValue[] = [], narrow = binder(scoped)
  // A result's text parts in their stored order: an aggregate's order is arbitrary without
  // ORDER BY, which SQLite 3.44 takes — the floor Node 22.18 bundles 3.50.2.
  const result = (payload: string) => `(SELECT group_concat(json_extract(o.value, '$.text'), '') FROM json_each(${payload}, '$.state.content') o WHERE json_extract(o.value, '$.type') = 'text' ORDER BY o.key)`
  return database
    .prepare(overEras((era) => [
      `${era.ordinal} AS ordinal, ${era.session} AS session_id, m.seq, ${era.times}`, `json_extract(${era.payload}, '$.id') AS call_id`,
      `json_extract(${era.payload}, '$.state.status') AS status`, `json_extract(${era.payload}, '$.state.error.type') AS error_type`,
      `json_extract(${era.payload}, '$.state.error.message') AS error_message`, `${result(era.payload)} AS result`,
      `json_extract(${era.payload}, '$.time.ran') AS time_ran`, `json_extract(${era.payload}, '$.time.completed') AS time_completed`,
    ].join(", "), (era) => underScope(era, [(era) => nameWithin(era, narrow, [tool]), (era) => `json_extract(${era.payload}, '$.name') = ${narrow(tool)}`])))
    .all(...scoped) as unknown as ToolCallRow[]
}

function checkpointCalls(database: Database): HealthCall[] {
  const root = rooted(database)
  return pluginCalls(database, CHECKPOINT).map((row) => ({
    session: row.session_id, root: root(row.session_id), seq: row.seq, ordinal: row.ordinal, created: row.time_created, id: row.call_id,
    reading: read(row.result, row.status, row.error_type, row.error_message),
  }))
}

/** The plugin's recall calls that are over: each with what its result was and the tool's own
 *  time, where the record times it — the tool's start to its end, as `calls` shows EXEC. A call
 *  still going has no result yet: it is counted once it ends. */
function recallCalls(database: Database): RecallCall[] {
  const root = rooted(database)
  return pluginCalls(database, "recall").filter((row) => CALL_OVER.has(row.status as string)).map((row) => ({
    session: row.session_id, root: root(row.session_id), seq: row.seq, ordinal: row.ordinal, created: row.time_created, id: row.call_id,
    exec: span(numeric(row.time_ran), numeric(row.time_completed)),
    reading: classify(row.status, typeof row.result === "string" ? row.result : "", row.error_type, row.error_message),
  }))
}

/** The completed compactions with the flags `cuts` shows; a failed one carries no state. */
function healthCuts(database: Database): HealthCut[] {
  const root = rooted(database)
  return (database.prepare(`SELECT m.session_id, m.seq, m.time_created, json_extract(m.data, '$.metadata.nextdcp') AS next, ${SUB("m")} AS sub, NOT ${READ("m")} AS unread
              FROM session_message m WHERE m.type = 'compaction' AND json_extract(m.data, '$.status') = 'completed'`)
    .all() as unknown as HealthCutRow[]).map((row) => {
    const { author, build } = cutAuthor({ metadata: { nextdcp: rawJson(row.next) } })
    return { session: row.session_id, root: root(row.session_id), seq: row.seq, created: row.time_created, author, build, sub: row.sub === 1, unread: row.unread === 1 }
  })
}

/** For `calls --build`: the rule that lays a call to a build, read from the store's cuts and —
 *  unless no kept call can be a staged one, under a --name that admits no checkpoint call — its
 *  checkpoint calls, the sweep `health` makes. Fails when a wanted build is none of the store's. */
function buildRule(database: Database, wanted: readonly string[], sweep: boolean): { lays: (key: CallKey) => string; wanted: Set<string> } {
  const cuts = healthCuts(database)
  const store = new Builds(cuts, endings(sweep ? checkpointCalls(database) : [], cuts).ended)
  const unknown = wanted.filter((build) => !store.labels.includes(build))
  if (unknown.length) fail(`--build expects ${store.labels.join(", ")}; not known: ${unknown.join(", ")}`)
  return {
    lays: (key) => store.of({ session: key.session_id, seq: key.seq, ordinal: key.ordinal, created: key.time_created }),
    wanted: new Set(wanted),
  }
}

/** A class's share of a build's calls: zero as 0, under a tenth of a percent as <0.1, else one decimal. */
const share = (part: number, total: number) => (total === 0 || part === 0 ? "0" : (part / total) * 100 < 0.1 ? "<0.1" : ((part / total) * 100).toFixed(1))

function healthCommand(args: readonly string[], options: Options, database: Database) {
  if (args.length) fail("health takes no arguments: it counts the checkpoint calls of every session")
  if (options.limit !== undefined) fail("--limit is refused here — health counts every call; --all shows every build")
  // Both reads in one transaction: the store is WAL, so the server writes on meanwhile, and a
  // cut landing between them would leave the staged call it answers open.
  database.exec("BEGIN")
  let report: Health
  try { report = health(checkpointCalls(database), healthCuts(database), options.all === true) } finally { database.exec("COMMIT") }
  if (options.json === true) { console.log(JSON.stringify(report, null, 2)); return }
  if (!report.calls.rows) fail("no checkpoint calls in any session")
  const day = (time: number) => new Date(time).toISOString().slice(0, 10)
  // A build's last cut and its successor's first can lie within an hour: the day is too coarse here.
  const moment = (time: number) => new Date(time).toISOString().slice(0, 16).replace("T", " ")
  const { calls: counted, cuts: written, builds, windows, refusals, reasons, authors } = report
  const folded = (repeats: number) => (repeats ? `, ${repeats} repeats folded` : "")
  console.log(`calls ${counted.rows} rows${folded(counted.folded)}, ${counted.sessions} sessions, ${day(counted.first!)} to ${day(counted.latest!)};  cuts ${written.rows} rows${folded(written.folded)}`)
  console.log("\nby build:")
  printTable(
    ["BUILD", "CALLS", ...CLASSES.map((class_) => class_.toUpperCase()), "LAST CALL"],
    builds.map((build) => [
      build.build, String(build.calls), ...CLASSES.map((class_) => share(build.classes[class_]!, build.calls)),
      build.latest === null ? "-" : day(build.latest),
    ]),
    [false, true, ...CLASSES.map(() => true), false],
  )
  // One build only, and nothing was upgraded: no window to show.
  if (windows.length) {
    console.log("\nupgrades: from each build's last cut to its successor's first — the calls made there are laid to the older build above, though the newer may have made them")
    printTable(
      ["FROM", "TO", "LAST CUT", "FIRST CUT", "CALLS"],
      windows.map((window) => [window.from, window.to, moment(window.lastCut), moment(window.firstCut), String(window.calls)]),
      [false, false, false, false, true],
    )
  }
  const window = builds.map((build) => build.build.toUpperCase())
  console.log("\nrefusals by class and build — a call that refused, failed or staged no edit counts once")
  printTable(
    ["CLASS", ...window, "TOTAL"],
    refusals.map((refusal) => [brief(oneline(refusal.class), 72), ...refusal.byBuild.map(String), String(refusal.total)]),
    [false, ...window.map(() => true), true],
  )
  console.log("\nwhy: calls naming each reason, by build — a call counts once per reason it reports")
  printTable(
    ["WHY", ...window, "TOTAL"],
    reasons.map((reason) => [brief(oneline(reason.why), 72), ...reason.byBuild.map(String), String(reason.total)]),
    [false, ...window.map(() => true), true],
  )
  console.log("\ncuts by author:")
  printTable(
    ["AUTHOR", "CUTS", "SUB", "UNREAD"],
    authors.map((author) => [author.author, String(author.cuts), String(author.sub), String(author.unread)]),
    [false, true, true, true],
  )
}

/** `census`'s --limit, in days: --all gives none; the default is the last fortnight. */
const FORTNIGHT = 14

function censusCommand(args: readonly string[], options: Options, database: Database) {
  if (args.length) fail("census takes no arguments: it counts the plugin's calls of every session")
  if (options.all === true && options.limit !== undefined) fail("--all and --limit are mutually exclusive")
  const days = value(options, "limit") === undefined ? FORTNIGHT : count(options, "limit")!
  if (days < 1) fail("--limit expects a positive number of days")
  // Both reads in one transaction, as `health`: a cut landing between them would leave the
  // staged call it answers open.
  database.exec("BEGIN")
  let report: Census
  try { report = census(checkpointCalls(database), healthCuts(database), recallCalls(database), Date.now(), options.all === true ? undefined : days) } finally { database.exec("COMMIT") }
  if (options.json === true) { console.log(JSON.stringify(report, null, 2)); return }
  const { window, totals, days: rows, why } = report
  const counted = (tool: { calls: number; rows: number }) => `${tool.calls} calls (${tool.rows} rows)`
  console.log(`${window.from} to ${window.to}, ${window.days} days;  checkpoint_now ${counted(totals.checkpoint_now)}, ${totals.checkpoint_now.sessions} sessions;  recall ${counted(totals.recall)}`)
  console.log("\ncheckpoint_now by day: sessions are the root sessions with a call; a staged call by how it ended (cut, native, superseded, open), one that staged nothing by its class; cuts are the completed compactions by author, unread those no later row read")
  printTable(
    ["DAY", "SESSIONS", "CALLS", ...CLASSES.map((class_) => class_.toUpperCase()), "CUTS", "MAIN", "COMPACTOR", "NATIVE", "OTHER", "UNREAD"],
    rows.map((row) => [
      row.day, String(row.checkpoint.sessions), String(row.checkpoint.calls), ...CLASSES.map((class_) => String(row.checkpoint.classes[class_])),
      String(row.checkpoint.cuts.total), String(row.checkpoint.cuts.main), String(row.checkpoint.cuts.compactor), String(row.checkpoint.cuts.native), String(row.checkpoint.cuts.other), String(row.checkpoint.cuts.unread),
    ]),
    [false, ...Array(17).fill(true)],
  )
  console.log("\nrecall by day: fetch and search are what fit; overview, an episode too long for one call answered by its archive note and a page map; trunc, a read or a search cut for size; miss, an answer that nothing matched; refused, an answer about the input; error, a failure; exec is the tool's own time over the day's searches, a cut one too; out, the result characters")
  printTable(
    ["DAY", "CALLS", ...RECALL_CLASSES.map((class_) => class_.toUpperCase()), "P50 MS", "P90 MS", "OUT"],
    rows.map((row) => [
      row.day, String(row.recall.calls), ...RECALL_CLASSES.map((class_) => String(row.recall.classes[class_])),
      row.recall.p50 === null ? "-" : String(row.recall.p50), row.recall.p90 === null ? "-" : String(row.recall.p90), String(row.recall.out),
    ]),
    [false, ...Array(11).fill(true)],
  )
  console.log("\nwhy: calls of the days shown naming each reason — a checkpoint call counts once per reason it reports, a recall call by the head of what it answered when it refused or failed")
  printTable(["TOOL", "CALLS", "WHY"], why.map((reason) => [reason.tool, String(reason.calls), brief(oneline(reason.why), 72)]), [false, true, false])
}

// --- dispatch --------------------------------------------------------------------

const { DatabaseSync } = await import("node:sqlite")

const { options, positionals, repeated } = parseArgs(process.argv.slice(2))
if (options.help === true) { console.log(USAGE); process.exit(0) }
// The build is the package's own version, read from the manifest beside these sources — in a
// checkout and an install alike — and only when asked: a copy without it still runs every command.
if (options.version === true) {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }
  console.log(`${PROGRAM} ${version}`)
  process.exit(0)
}
const [command = "", ...args] = positionals
const commands: Record<string, (args: readonly string[], options: Options, database: Database, repeated: Repeated) => void> = {
  sessions: sessionsCommand, messages: messagesCommand, calls: callsCommand, hits: hitsCommand, show: showCommand, cuts: cutsCommand, state: stateCommand,
  health: healthCommand, census: censusCommand,
}
const run = Object.hasOwn(commands, command) ? commands[command] : undefined
if (run === undefined) fail(`${command ? `unknown command "${command}"` : "missing a command"}\n\n${USAGE}`)
const specific: readonly string[] = {
  sessions: ["sort", "grep", "tool"], messages: ["type", "seq"], calls: ["name", "status", "build", "grep", "seq", "lines"],
  hits: ["find", "in", "around", "count", "seq", "lines"], show: ["part", "max-chars"],
  cuts: ["author", "seq", "unread"], state: [], health: [], census: [],
}[command]!
for (const name of Object.keys(options)) {
  if (name !== "db" && name !== "limit" && name !== "all" && name !== "json" && !specific.includes(name)) {
    fail(`--${name} is not valid for ${command} (see ${PROGRAM} --help)`)
  }
}
const database = openDatabase(value(options, "db") ?? defaultDatabase())
try {
  run(args, options, database, repeated)
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}

