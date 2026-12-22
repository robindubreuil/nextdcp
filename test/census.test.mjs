import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { census, classify, dayOf, percentile, RECALL_CLASSES } from "../src/census.ts"
import { CLASSES, read } from "../src/outcome.ts"

const CLI = fileURLToPath(new URL("../bin/ocq.mjs", import.meta.url))

// Results as the runtime writes them: a read by its label, the catalog, a search by its head line.
const FETCH = "recall id=E1 (whole output)\nepisode one, exact"
const PAGE = "recall id=call_a page 2 (page 2 of 3)\nmore of the original"
const CATALOG = "Archive catalog (newest first) — an objective's lanes and episodes: recall id=catalog objective E<n>"
const CUT_READ = "recall id=E5 layer full (whole output too large: first 60000 of 120000 characters; use a query to locate the relevant page first, or continue at page 3)\n…"
const OVERVIEW = "recall id=E5 layer full (whole output too large: 42000 characters in 7 pages; overview: the archive note, then a page map)\nArchive note for E5 — the catalog entry, an archive note, not original evidence:\nE5 — a title"
const SEARCH = "Historical evidence, page 1 of 2 (12 hits)\n- recall id=call_a page 1: …No matching snippets inside the evidence…"
const CUT_SEARCH = "Historical evidence, page 1 of 4 (40 hits; lines shorten by rank—each id fetches its whole page); top 40 matches only—scope the query to one episode\n- recall id=call_b page 1: …"
const REFUSED = "Provide either id or query."
const UNAVAILABLE = "Recall unavailable: session archive is closed."

test("classify: what a recall result is, by its status, its label and how it ends", () => {
  const shape = (result) => [result.class, result.search]
  for (const [text, name] of [[FETCH, "fetch"], [PAGE, "fetch"], [CATALOG, "fetch"], ["recall id=E9 page 2-4 (pages 2-4 of 7; next page: 5)\np2 p3 p4", "fetch"]]) {
    assert.deepEqual(shape(classify("completed", text)), [name, false], text.slice(0, 40))
  }
  // A page past the last is an answer about the address: it reads nothing, so it is no read.
  assert.deepEqual(shape(classify("completed", "recall id=E9 page 9-12 is out of range: this original has 8 pages; the last page is 8.")), ["refused", false])
  assert.deepEqual(shape(classify("completed", CUT_READ)), ["trunc", false], "a read cut for size")
  assert.deepEqual(shape(classify("completed", OVERVIEW)), ["overview", false], "an episode too long for one call answers with its note and a page map")
  assert.deepEqual(shape(classify("completed", SEARCH)), ["search", true])
  assert.deepEqual(shape(classify("completed", CUT_SEARCH)), ["trunc", true], "a search cut for size counts with the searches")
  for (const miss of ["No matching snippets. Try broader keywords or exact identifiers.", "No more search results.", "Nothing is archived to search yet.", "Nothing is archived yet.",
    'No matching episode, tool call, or archived row for "call_x". Try a query search by content instead.', 'No episode "E200" in the active archive; recall the catalog for current labels.',
    "Archived original call_x is unavailable; recall gap."]) {
    assert.deepEqual(shape(classify("completed", miss)), ["miss", false], miss)
  }
  assert.deepEqual(classify("completed", REFUSED), { class: "refused", out: REFUSED.length, search: false, why: ["refused: Provide either id or query"] })
  // The reason is the head of the answer, cut at its first clause end as health's reasons are.
  assert.deepEqual(classify("completed", "Something else, with no reason given"), { class: "refused", out: 36, search: false, why: ["refused: Something else"] })
  assert.deepEqual(classify("completed", "recall id=E9 page 4 is out of range: this original has 3 pages; the last page is 3.").why, ["refused: recall id=E9 page 4 is out of range"])
  assert.deepEqual(classify("completed", ""), { class: "error", out: 0, search: false, why: ["error: completed with no text"] }, "a completed call without text answered nothing")
  // A failure: its type, then the head of its message — as health names one; by its status when
  // it says nothing more; by the tool's own word that it could not.
  assert.deepEqual(classify("error", "", "aborted"), { class: "error", out: 0, search: false, why: ["error: aborted"] })
  assert.deepEqual(classify("error", "", "aborted", "Tool execution interrupted: recall").why, ["error: aborted: Tool execution interrupted"])
  assert.deepEqual(classify("error", "", null, "Tool execution interrupted: recall").why, ["error: Tool execution interrupted"])
  assert.deepEqual(classify("running", "").why, ["error: running"])
  assert.deepEqual(classify(undefined, "").why, ["error: no status"])
  assert.deepEqual(classify("completed", UNAVAILABLE), { class: "error", out: UNAVAILABLE.length, search: false, why: ["error: Recall unavailable"] })
  // A marker quoted below the label is evidence about an earlier result, not this result's shape.
  const quoting = `${FETCH}\nHistorical evidence, page 1 of 4 (40 hits; lines shorten by rank—each id fetches its whole page); top 40 matches only—narrow the query\nNo matching snippets.`
  assert.deepEqual(shape(classify("completed", quoting)), ["fetch", false])
  assert.deepEqual(shape(classify("completed", `${SEARCH}\nrecall id=E5 (whole output too large: first 1 of 2 characters)`)), ["search", true])
  assert.equal(classify("completed", SEARCH).out, SEARCH.length, "the result's characters, whatever its class")
})

test("dayOf: the local day, in whatever zone the process runs", () => {
  const zone = process.env.TZ
  const late = Date.UTC(2026, 11, 22, 23, 30) // 2026-12-22 23:30 UTC
  try {
    for (const [TZ, day] of [["UTC", "2026-12-22"], ["Asia/Tokyo", "2026-12-23"], ["America/Los_Angeles", "2026-12-22"], ["Pacific/Kiritimati", "2026-12-23"]]) {
      process.env.TZ = TZ
      assert.equal(dayOf(late), day, TZ)
    }
    process.env.TZ = "UTC"
    assert.equal(dayOf(Date.UTC(2026, 0, 1, 0, 0, 0)), "2026-01-01", "the year's first day is padded")
    assert.equal(dayOf(Date.UTC(2026, 1, 28, 12)), "2026-02-28")
  } finally {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  }
})

test("percentile: the nearest value observed", () => {
  assert.equal(percentile([], 0.5), null)
  assert.equal(percentile([4100], 0.9), 4100)
  assert.deepEqual([percentile([500, 300], 0.5), percentile([500, 300], 0.9)], [300, 500])
  const ten = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]
  assert.deepEqual([percentile(ten, 0.5), percentile(ten, 0.9)], [5, 9], "unsorted input, the input left as it was")
  assert.equal(percentile([54.4], 0.5), 54, "whole milliseconds")
})

const HOUR = 3_600_000, DAY = 86_400_000, NOV = Date.UTC(2026, 10, 1), DEC = Date.UTC(2026, 11, 1)
const NOW = Date.UTC(2026, 11, 22, 12)
const MAIN = "ses_main0001", FORK = "ses_fork0002", OTHER = "ses_other0003"
const STAGED = "Prepared: the compact state is staged at this step boundary. Validated working-state edit staged — Merged state: 1 state, 0 next, 0 kept rules, ~100 tokens. Continue with your next tool call: the cut lands there and newer work stays live."
const REFUSED_CHECKPOINT = "Not admitted: checkpointing needs an active round without a staged revert. Nothing was truncated or requested."
const PENDING = "Already pending: a compaction is running. No additional checkpoint was requested."

/** A row of a session that is its own root, made after every row built before it: its seq follows. */
let clock = 0
const call = (session, created, result, extra = {}) =>
  ({ session, root: session, seq: (clock += 1), ordinal: 0, created, id: `call_${clock}`, reading: read(result, "completed"), ...extra })
const cut = (session, created, extra = {}) =>
  ({ session, root: session, seq: (clock += 1), ordinal: 0, created, author: "main", build: "0.49.0", sub: false, unread: false, ...extra })
const recall = (session, created, text, exec = 100, extra = {}) =>
  ({ session, root: session, seq: (clock += 1), ordinal: 0, created, id: `call_${clock}`, exec, reading: classify("completed", text), ...extra })

test("census: the days ending today, a silent day as a zero row, every count as health makes it", () => {
  // In the order the session wrote them: a staged call and the cut answering it, a refusal, a
  // staged call, and the host's own compaction — which ends that call as health reads it.
  const answered = call(MAIN, DEC + 19 * DAY, STAGED), answer = cut(MAIN, DEC + 19 * DAY + HOUR)
  const refused = call(MAIN, DEC + 20 * DAY, REFUSED_CHECKPOINT), last = call(MAIN, DEC + 20 * DAY + HOUR, STAGED)
  const native = cut(MAIN, DEC + 20 * DAY + 2 * HOUR, { author: "native", build: null, unread: true })
  const report = census(
    [answered, refused, last],
    [answer, native],
    [recall(MAIN, DEC + 19 * DAY + 3 * HOUR, FETCH, 100), recall(MAIN, DEC + 19 * DAY + 4 * HOUR, SEARCH, 500), recall(MAIN, DEC + 19 * DAY + 5 * HOUR, SEARCH, 300),
      recall(OTHER, NOW - HOUR, REFUSED, 10), recall(OTHER, NOW - HOUR + 1, CUT_SEARCH, 900), recall(OTHER, NOW - HOUR + 2, "No matching snippets.", 7)],
    NOW, 3,
  )
  assert.deepEqual(report.window, { from: "2026-12-20", to: "2026-12-22", days: 3 })
  const classes = (counts) => Object.fromEntries(CLASSES.map((class_) => [class_, counts[class_] ?? 0]))
  const tallies = (counts) => Object.fromEntries(RECALL_CLASSES.map((class_) => [class_, counts[class_] ?? 0]))
  assert.deepEqual(report.days, [
    { day: "2026-12-20", checkpoint: { calls: 1, sessions: 1, classes: classes({ cut: 1 }), cuts: { total: 1, main: 1, compactor: 0, native: 0, other: 0, unread: 0 } },
      recall: { calls: 3, classes: tallies({ fetch: 1, search: 2 }), p50: 300, p90: 500, out: FETCH.length + SEARCH.length * 2 } },
    { day: "2026-12-21", checkpoint: { calls: 2, sessions: 1, classes: classes({ native: 1, refused: 1 }), cuts: { total: 1, main: 0, compactor: 0, native: 1, other: 0, unread: 1 } },
      recall: { calls: 0, classes: tallies({}), p50: null, p90: null, out: 0 } },
    { day: "2026-12-22", checkpoint: { calls: 0, sessions: 0, classes: classes({}), cuts: { total: 0, main: 0, compactor: 0, native: 0, other: 0, unread: 0 } },
      recall: { calls: 3, classes: tallies({ refused: 1, trunc: 1, miss: 1 }), p50: 900, p90: 900, out: REFUSED.length + CUT_SEARCH.length + "No matching snippets.".length } },
  ])
  assert.deepEqual(report.totals, {
    checkpoint_now: { rows: 3, folded: 0, calls: 3, sessions: 1, classes: classes({ cut: 1, native: 1, refused: 1 }), cuts: { total: 2, main: 1, compactor: 0, native: 1, other: 0, unread: 1 } },
    recall: { rows: 6, folded: 0, calls: 6, classes: tallies({ fetch: 1, search: 2, trunc: 1, miss: 1, refused: 1 }), p50: 500, p90: 900, out: FETCH.length + SEARCH.length * 2 + REFUSED.length + CUT_SEARCH.length + "No matching snippets.".length },
  })
  assert.deepEqual(report.why, [
    { tool: "checkpoint_now", why: "refused: checkpointing needs an active round without a staged revert", calls: 1 },
    { tool: "recall", why: "refused: Provide either id or query", calls: 1 },
  ], "what the calls blamed, a tie by tool then by reason")
})

test("census: a fork's repeats fold away; --all runs from the first call; nothing makes one day", () => {
  const early = call(MAIN, NOV + 29 * DAY + 3 * HOUR, PENDING)
  const repeat = { ...early, session: FORK, root: MAIN }
  const search = recall(MAIN, DEC + 20 * DAY, SEARCH, 250)
  const again = { ...search, session: FORK, root: MAIN }
  const everything = census([early, repeat], [], [search, again], NOW, undefined)
  assert.deepEqual(everything.window, { from: "2026-11-30", to: "2026-12-22", days: 23 }, "the window runs from the first day with a call to today")
  assert.deepEqual([everything.totals.checkpoint_now.rows, everything.totals.checkpoint_now.folded, everything.totals.checkpoint_now.calls, everything.totals.checkpoint_now.sessions], [2, 1, 1, 1])
  assert.deepEqual([everything.totals.recall.rows, everything.totals.recall.folded, everything.totals.recall.calls], [2, 1, 1])
  assert.deepEqual(everything.days.filter((day) => day.checkpoint.calls || day.recall.calls).map((day) => [day.day, day.checkpoint.calls, day.checkpoint.classes.pending, day.recall.calls]), [["2026-11-30", 1, 1, 0], ["2026-12-21", 0, 0, 1]])
  // The fortnight by default: the earlier call lies before it, and is not counted.
  const fortnight = census([early, repeat], [], [search, again], NOW, 14)
  assert.deepEqual(fortnight.window, { from: "2026-12-09", to: "2026-12-22", days: 14 })
  assert.deepEqual([fortnight.totals.checkpoint_now.rows, fortnight.totals.checkpoint_now.folded, fortnight.totals.checkpoint_now.calls, fortnight.totals.checkpoint_now.sessions], [0, 0, 0, 0])
  assert.deepEqual(fortnight.why, [], "a reason is asked of the days shown only")
  assert.deepEqual(census([], [], [], NOW, undefined), {
    window: { from: "2026-12-22", to: "2026-12-22", days: 1 },
    totals: {
      checkpoint_now: { rows: 0, folded: 0, calls: 0, sessions: 0, classes: classes({}), cuts: { total: 0, main: 0, compactor: 0, native: 0, other: 0, unread: 0 } },
      recall: { rows: 0, folded: 0, calls: 0, classes: tallies({}), p50: null, p90: null, out: 0 },
    },
    days: [{ day: "2026-12-22", checkpoint: { calls: 0, sessions: 0, classes: classes({}), cuts: { total: 0, main: 0, compactor: 0, native: 0, other: 0, unread: 0 } },
      recall: { calls: 0, classes: tallies({}), p50: null, p90: null, out: 0 } }],
    why: [],
  })
})

test("census: a day is the process's own — a call near midnight falls in another day across a zone", () => {
  const zone = process.env.TZ
  const small = (calls) => census(calls, [], [], NOW, 3).days.map((day) => day.checkpoint.calls)
  const nearMidnight = call(MAIN, Date.UTC(2026, 11, 21, 0, 30), REFUSED_CHECKPOINT)
  try {
    process.env.TZ = "UTC"
    assert.deepEqual(small([nearMidnight]), [0, 1, 0])
    process.env.TZ = "America/Los_Angeles"
    assert.deepEqual(small([nearMidnight]), [1, 0, 0], "16:30 on the 20th there")
  } finally {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  }
})

// Three sessions: an old one with rows of the era before the host split the parts out, a fork of
// it, and another of its own. session_v2 carries the fork and parent columns `census` reads; the
// other tables mirror the host's. Every moment is UTC, and the CLI runs under TZ=UTC.
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "nextdcp-census-test-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(join(root, "test.db"))
  db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT, slug TEXT, title TEXT, directory TEXT, cost REAL,
    tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_created INTEGER, time_updated INTEGER)`)
  db.exec(`CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
    seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  db.exec(`CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
    type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (message_id, ordinal))`)
  const session = db.prepare(`INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  for (const [id, forked] of [[MAIN, null], [FORK, MAIN], [OTHER, null]]) session.run(id, null, forked, id, id, "/w", 0, 0, 0, 0, 0, 0, 1, 1)
  const message = db.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)`)
  const part = db.prepare(`INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  /** A tool call as the host stores it: its state, and the record beside it — created, ran, completed. */
  const tool = (id, name, state, time) => JSON.stringify({ type: "tool", id, name, state, time })
  const done = (id, name, text) => ({ status: "completed", input: {}, content: [{ type: "text", text }] })
  const compaction = (id, sessionID, seq, created, nextdcp) => message.run(id, sessionID, "compaction", seq, created, created, JSON.stringify({
    status: "completed", summary: "summary", model: { id: "m", providerID: "p" }, time: { created }, ...(nextdcp ? { metadata: { nextdcp } } : {}),
  }))
  const assistant = (id, sessionID, seq, created, content) =>
    message.run(id, sessionID, "assistant", seq, created, created, JSON.stringify({ agent: "build", model: { id: "m", providerID: "p" }, time: { created }, content }))

  // The old session: a staged call a cut of the build answers, a refusal, a staged call nothing followed,
  // a recall fetch and two searches — all rows of the current era.
  const at = (day, hour) => DEC + (day - 1) * DAY + hour * HOUR // a day of December
  assistant("msg_a1", MAIN, 1, at(20, 1), [])
  part.run("msg_a1", MAIN, 0, "tool", "call_a", at(20, 1), at(20, 1), tool("call_a", "checkpoint_now", done("call_a", "checkpoint_now", STAGED), { created: at(20, 1), ran: at(20, 1) + 5, completed: at(20, 1) + 800 }))
  compaction("msg_a2", MAIN, 2, at(20, 2), { version: 2, build: "0.49.0", author: "main" })
  assistant("msg_a3", MAIN, 3, at(20, 3), [])
  part.run("msg_a3", MAIN, 0, "tool", "call_r1", at(20, 3), at(20, 3), tool("call_r1", "recall", done("call_r1", "recall", FETCH), { created: at(20, 3), ran: at(20, 3) + 900, completed: at(20, 3) + 1000 }))
  part.run("msg_a3", MAIN, 1, "tool", "call_r2", at(20, 4), at(20, 4), tool("call_r2", "recall", done("call_r2", "recall", SEARCH), { created: at(20, 4), ran: at(20, 4) + 500, completed: at(20, 4) + 1000 }))
  part.run("msg_a3", MAIN, 2, "tool", "call_r3", at(20, 4), at(20, 4), tool("call_r3", "recall", done("call_r3", "recall", SEARCH), { created: at(20, 4), ran: at(20, 4) + 700, completed: at(20, 4) + 1000 }))
  assistant("msg_a4", MAIN, 4, at(21, 1), [])
  part.run("msg_a4", MAIN, 0, "tool", "call_b", at(21, 1), at(21, 1), tool("call_b", "checkpoint_now", done("call_b", "checkpoint_now", REFUSED_CHECKPOINT), { created: at(21, 1), ran: at(21, 1) + 5, completed: at(21, 1) + 800 }))
  assistant("msg_a5", MAIN, 5, at(21, 2), [])
  part.run("msg_a5", MAIN, 0, "tool", "call_c", at(21, 2), at(21, 2), tool("call_c", "checkpoint_now", done("call_c", "checkpoint_now", STAGED), { created: at(21, 2), ran: at(21, 2) + 5, completed: at(21, 2) + 800 }))
  // The host's own compaction, which nobody read on from.
  compaction("msg_a6", MAIN, 6, at(21, 3))
  // A call before the fortnight, inline in a row of the older era: a part of the message JSON.
  assistant("msg_a0", MAIN, 0, NOV + 29 * DAY, [JSON.parse(tool("call_p", "checkpoint_now", done("call_p", "checkpoint_now", PENDING)))])
  // A fork repeats the answered call and the fetch — the fetch as an inline row.
  assistant("msg_f1", FORK, 1, at(20, 1), [])
  part.run("msg_f1", FORK, 0, "tool", "call_a", at(20, 1), at(20, 1), tool("call_a", "checkpoint_now", done("call_a", "checkpoint_now", STAGED), { created: at(20, 1), ran: at(20, 1) + 5, completed: at(20, 1) + 800 }))
  compaction("msg_f2", FORK, 2, at(20, 2), { version: 2, build: "0.49.0", author: "main" })
  assistant("msg_f3", FORK, 3, at(20, 3), [JSON.parse(tool("call_r1", "recall", done("call_r1", "recall", FETCH), { created: at(20, 3), ran: at(20, 3) + 900, completed: at(20, 3) + 1000 }))])
  // Today, in a session of its own: a refusal, a call aborted, a miss and a search cut for size.
  assistant("msg_o1", OTHER, 1, NOW - 3 * 60_000, [])
  part.run("msg_o1", OTHER, 0, "tool", "call_x1", NOW - 3 * 60_000, NOW - 3 * 60_000, tool("call_x1", "recall", done("call_x1", "recall", REFUSED), { created: NOW - 180_000, ran: NOW - 179_000, completed: NOW - 178_000 }))
  part.run("msg_o1", OTHER, 1, "tool", "call_x2", NOW - 2 * 60_000, NOW - 2 * 60_000, JSON.stringify({ type: "tool", id: "call_x2", name: "recall", executed: false,
    state: { status: "error", input: {}, error: { type: "aborted", message: "Tool execution interrupted: recall" } }, time: { created: NOW - 120_000, ran: NOW - 119_000 } }))
  part.run("msg_o1", OTHER, 2, "tool", "call_x3", NOW - 60_000, NOW - 60_000, tool("call_x3", "recall", done("call_x3", "recall", "No matching snippets."), { created: NOW - 60_000, ran: NOW - 59_000, completed: NOW - 58_000 }))
  part.run("msg_o1", OTHER, 3, "tool", "call_x4", NOW - 30_000, NOW - 30_000, tool("call_x4", "recall", done("call_x4", "recall", CUT_SEARCH), { created: NOW - 30_000, ran: NOW - 29_000, completed: NOW - 20_000 }))
  // A recall still going: no result yet, and the record no end — counted by nothing until it ends.
  assistant("msg_o2", OTHER, 2, NOW - 10_000, [])
  part.run("msg_o2", OTHER, 0, "tool", "call_x5", NOW - 10_000, NOW - 10_000, tool("call_x5", "recall", { status: "running", input: {} }, { created: NOW - 10_000, ran: NOW - 9_000 }))
  return { root, db: join(root, "test.db") }
}

/** Runs ocq under a clock stopped at NOW, in UTC: the CLI as a shell runs it, without the host's session variable;
 *  stderr carries ocq's own words only. */
const run = (db, ...args) => {
  const env = { ...process.env, TZ: "UTC" }
  delete env.OPENCODE_SESSION_ID
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(`Date.now = () => ${NOW}`)}`, CLI, "--db", db, ...args], { encoding: "utf8", env })
  assert.doesNotMatch(result.stderr, /\(node:\d+\) \w+Warning/)
  return { status: result.status, out: result.stdout, err: result.stderr }
}
/** A section's lines, each by its cells: the tables separate columns by two spaces and pad with more. */
const cells = (section) => section.split("\n").filter((line) => line.trim()).map((line) => line.trim().split(/\s{2,}/).map((cell) => cell.trim()))
const classes = (counts) => Object.fromEntries(CLASSES.map((class_) => [class_, counts[class_] ?? 0]))
const tallies = (counts) => Object.fromEntries(RECALL_CLASSES.map((class_) => [class_, counts[class_] ?? 0]))
const noCuts = { total: 0, main: 0, compactor: 0, native: 0, other: 0, unread: 0 }

test("ocq census: the plugin's calls of every session by day, both tools", async (t) => {
  const { db } = await fixture(t)
  const report = JSON.parse(run(db, "census", "--json").out)
  assert.deepEqual(report.window, { from: "2026-12-09", to: "2026-12-22", days: 14 })
  assert.deepEqual(report.totals, {
    checkpoint_now: { rows: 4, folded: 1, calls: 3, sessions: 1, classes: classes({ cut: 1, native: 1, refused: 1 }), cuts: { ...noCuts, total: 2, main: 1, native: 1, unread: 1 } },
    recall: { rows: 8, folded: 1, calls: 7, classes: tallies({ fetch: 1, search: 2, trunc: 1, miss: 1, refused: 1, error: 1 }), p50: 500, p90: 9000, out: FETCH.length + SEARCH.length * 2 + REFUSED.length + "No matching snippets.".length + CUT_SEARCH.length },
  }, "the fork's two repeats folded; the aborted call, never run to its end, is among no search's times; the call still going is not counted")
  assert.equal(report.days.length, 14)
  assert.deepEqual(report.days.filter((day) => day.checkpoint.calls || day.recall.calls), [
    { day: "2026-12-20", checkpoint: { calls: 1, sessions: 1, classes: classes({ cut: 1 }), cuts: { ...noCuts, total: 1, main: 1 } },
      recall: { calls: 3, classes: tallies({ fetch: 1, search: 2 }), p50: 300, p90: 500, out: FETCH.length + SEARCH.length * 2 } },
    { day: "2026-12-21", checkpoint: { calls: 2, sessions: 1, classes: classes({ native: 1, refused: 1 }), cuts: { ...noCuts, total: 1, native: 1, unread: 1 } }, recall: { calls: 0, classes: tallies({}), p50: null, p90: null, out: 0 } },
    { day: "2026-12-22", checkpoint: { calls: 0, sessions: 0, classes: classes({}), cuts: noCuts },
      recall: { calls: 4, classes: tallies({ trunc: 1, miss: 1, refused: 1, error: 1 }), p50: 9000, p90: 9000, out: REFUSED.length + "No matching snippets.".length + CUT_SEARCH.length } },
  ])
  assert.deepEqual(report.why, [
    { tool: "checkpoint_now", why: "refused: checkpointing needs an active round without a staged revert", calls: 1 },
    { tool: "recall", why: "error: aborted: Tool execution interrupted", calls: 1 },
    { tool: "recall", why: "refused: Provide either id or query", calls: 1 },
  ])

  const everything = JSON.parse(run(db, "census", "--all", "--json").out)
  assert.deepEqual(everything.window, { from: "2026-11-30", to: "2026-12-22", days: 23 }, "from the first day with a call")
  assert.deepEqual([everything.totals.checkpoint_now.rows, everything.totals.checkpoint_now.calls, everything.totals.checkpoint_now.classes.pending], [5, 4, 1])

  const [counted, byDay, recalled, why] = run(db, "census").out.split("\n\n")
  assert.equal(counted, "2026-12-09 to 2026-12-22, 14 days;  checkpoint_now 3 calls (4 rows), 1 sessions;  recall 7 calls (8 rows)")
  assert.deepEqual(cells(byDay).slice(0, 2), [
    ["checkpoint_now by day: sessions are the root sessions with a call; a staged call by how it ended (cut, native, superseded, open), one that staged nothing by its class; cuts are the completed compactions by author, unread those no later row read"],
    ["DAY", "SESSIONS", "CALLS", "CUT", "NATIVE", "SUPERSEDED", "OPEN", "SIZE", "REFUSED", "PENDING", "FAILED", "UNKNOWN", "CUTS", "MAIN", "COMPACTOR", "NATIVE", "OTHER", "UNREAD"],
  ])
  const days = new Map(cells(byDay).slice(2).map((line) => [line[0], line.slice(1)]))
  assert.equal(days.size, 14, "a silent day prints a zero row")
  assert.deepEqual(days.get("2026-12-20"), ["1", "1", "1", "0", "0", "0", "0", "0", "0", "0", "0", "1", "1", "0", "0", "0", "0"])
  assert.deepEqual(days.get("2026-12-21"), ["1", "2", "0", "1", "0", "0", "0", "1", "0", "0", "0", "1", "0", "0", "1", "0", "1"])
  assert.deepEqual(days.get("2026-12-09"), ["0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0"])
  assert.deepEqual(cells(recalled).slice(0, 2), [
    ["recall by day: fetch and search are what fit; overview, an episode too long for one call answered by its archive note and a page map; trunc, a read or a search cut for size; miss, an answer that nothing matched; refused, an answer about the input; error, a failure; exec is the tool's own time over the day's searches, a cut one too; out, the result characters"],
    ["DAY", "CALLS", "FETCH", "SEARCH", "OVERVIEW", "TRUNC", "MISS", "REFUSED", "ERROR", "P50 MS", "P90 MS", "OUT"],
  ])
  const searched = new Map(cells(recalled).slice(2).map((line) => [line[0], line.slice(1)]))
  assert.deepEqual(searched.get("2026-12-20"), ["3", "1", "2", "0", "0", "0", "0", "0", "300", "500", String(FETCH.length + SEARCH.length * 2)])
  assert.deepEqual(searched.get("2026-12-21"), ["0", "0", "0", "0", "0", "0", "0", "0", "-", "-", "0"], "no search, no time")
  assert.deepEqual(searched.get("2026-12-22"), ["4", "0", "0", "0", "1", "1", "1", "1", "9000", "9000", String(REFUSED.length + "No matching snippets.".length + CUT_SEARCH.length)])
  assert.deepEqual(cells(why), [
    ["why: calls of the days shown naming each reason — a checkpoint call counts once per reason it reports, a recall call by the head of what it answered when it refused or failed"],
    ["TOOL", "CALLS", "WHY"],
    ["checkpoint_now", "1", "refused: checkpointing needs an active round without a staged revert"],
    ["recall", "1", "error: aborted: Tool execution interrupted"],
    ["recall", "1", "refused: Provide either id or query"],
  ])
})

test("ocq census: refused what it does not count, and only ever reads", async (t) => {
  const { root, db } = await fixture(t)
  const before = createHash("sha256").update(await readFile(db)).digest("hex")
  for (const args of [["census"], ["census", "--json"], ["census", "--all"], ["census", "--limit", "1"], ["census", "--limit=23", "--json"]]) {
    assert.equal(run(db, ...args).status, 0, args.join(" "))
  }
  assert.equal(JSON.parse(run(db, "census", "--limit", "23", "--json").out).window.days, 23)
  assert.equal(createHash("sha256").update(await readFile(db)).digest("hex"), before, "byte-identical after reads")
  assert.deepEqual(await readdir(root), ["test.db"], "no journal or wal side files appear")
  for (const [args, message] of [
    [["census", MAIN], /census takes no arguments/],
    [["census", "--limit", "0"], /--limit expects a positive number of days/],
    [["census", "--limit", "five"], /--limit expects a non-negative integer, got "five"/],
    [["census", "--all", "--limit", "5"], /--all and --limit are mutually exclusive/],
    [["census", "--author", "main"], /--author is not valid for census/],
    [["census", "--days", "5"], /unknown option --days/],
  ]) {
    const refused = run(db, ...args)
    assert.deepEqual([refused.status, refused.out], [1, ""], args.join(" "))
    assert.match(refused.err, message)
  }
})
