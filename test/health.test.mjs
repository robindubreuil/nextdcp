import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { Builds, endings, health, PRE } from "../src/health.ts"
import { CLASSES, read } from "../src/outcome.ts"

const CLI = fileURLToPath(new URL("../bin/ocq.mjs", import.meta.url))

// Results as the runtime writes them, and one as a build before 0.35.0 did.
const STAGED = "Prepared: the compact state is staged at this step boundary. Validated working-state edit staged — Merged state: 1 state, 0 next, 0 kept rules, ~100 tokens. Continue with your next tool call: the cut lands there and newer work stays live."
const REQUESTED = "Requested: the cut lands at your next step."
const SIZE = "Not admitted: the merged state is ~4100 tokens, above the 4000 ceiling by ~100: cut at least ~200, more rather than less; heaviest: state ~3000 (3 items). Nothing was truncated or requested."
const REFUSED = "Not admitted: checkpointing needs an active round without a staged revert. Nothing was truncated or requested."
const PENDING = "Already pending: a compaction is running. No additional checkpoint was requested."
const FAILED = "Failed: the conversation could not be read, so no checkpoint was requested."
const OTHER = "Something else entirely"

let clock = 0
/** A checkpoint call in a session that is its own root, made after every row built before it. */
const call = (session, seq, result, extra = {}) =>
  ({ session, root: session, seq, created: (clock += 1000), id: `call_${clock}`, reading: read(result, "completed"), ...extra })
/** A compaction row the current build wrote. */
const cut = (session, seq, extra = {}) =>
  ({ session, root: session, seq, created: (clock += 1000), author: "main", build: "0.40.0", sub: false, unread: false, ...extra })
/** Each build shown: its calls, then its calls by class. */
const tally = (report) =>
  report.builds.map((build) => [build.build, build.calls, Object.entries(build.classes).filter(([, calls]) => calls).map(([class_, calls]) => `${class_} ${calls}`).join(" ")])

test("health: a fork's repeats fold away and the original's copy stands", () => {
  const original = call("ses_zzz", 1, REFUSED)
  const repeat = (session, root, created) => ({ ...original, session, root, created })
  // The session that was not forked stands, over forks with lower ids — a fork of a fork's included.
  let report = health([repeat("ses_aaa", "ses_zzz", 1000), repeat("ses_bbb", "ses_zzz", 2000), original], [], false)
  assert.deepEqual([report.calls.rows, report.calls.folded, report.calls.sessions, report.calls.first, report.calls.latest],
    [3, 2, 1, original.created, original.created])
  // With the original not among the rows, the copy in the lowest session id stands, so a read does not depend on the order of the rows.
  report = health([repeat("ses_c", "ses_a", 9000), repeat("ses_b", "ses_a", 5000)], [], false)
  assert.deepEqual([report.calls.folded, report.calls.first, report.calls.latest], [1, 5000, 5000])
  // A row without an id is never folded, whatever it repeats.
  const unnamed = call("ses_a", 1, PENDING, { id: null })
  report = health([unnamed, { ...unnamed, session: "ses_b", root: "ses_a" }], [], false)
  assert.deepEqual([report.calls.rows, report.calls.folded], [2, 0])
  // A compaction row repeats the same way: by the session it was first written in, its place and its time.
  const written = cut("ses_zzz", 3)
  report = health([], [written, { ...written, session: "ses_aaa" }, { ...written, session: "ses_bbb" }], false)
  assert.deepEqual(report.cuts, { rows: 3, folded: 2 })
  assert.deepEqual(report.authors, [{ author: "main", cuts: 1, sub: 0, unread: 0 }])
})

test("health: each class a call falls into, and the build it is laid to", () => {
  const calls = [], cuts = []
  /** A row as the store holds it: the clock moves on with each, and a call takes the build of the latest labelled cut anywhere at or before it. */
  const said = (session, seq, result) => { const row = call(session, seq, result); calls.push(row); return row }
  const wrote = (session, seq, extra) => { const row = cut(session, seq, extra); cuts.push(row); return row }
  // A session the plugin never cut: the host's own compaction anchors no call.
  wrote("ses_c", 1, { author: "native", build: null, unread: true })
  said("ses_c", 2, PENDING); said("ses_c", 3, FAILED)
  const other = said("ses_c", 4, OTHER)
  // An old session: a cut a build before 0.35.0 left, and what followed it there.
  const old = wrote("ses_b", 1, { author: "legacy", build: null })
  said("ses_b", 2, REFUSED)
  const requested = said("ses_b", 3, REQUESTED)
  // A subagent's session, cut by a build older than the main session's.
  const sub = wrote("ses_d", 1, { author: "compactor", build: "0.39.0", sub: true })
  const pending = said("ses_d", 2, PENDING)
  // A session of two builds and the host's own compaction: the first compaction after a staged call ends it.
  const first40 = wrote("ses_a", 1, { build: "0.40.0" })
  said("ses_a", 2, STAGED)
  const last40 = wrote("ses_a", 3, { build: "0.40.0" })
  said("ses_a", 4, STAGED)
  wrote("ses_a", 5, { author: "native", build: null })
  said("ses_a", 6, SIZE)
  const superseded = said("ses_a", 7, STAGED)
  said("ses_a", 8, STAGED)
  const first41 = wrote("ses_a", 9, { build: "0.41.0" })
  const refused = said("ses_a", 10, REFUSED)
  const report = health(calls, cuts, false)
  // A staged call answered by the host's own compaction is native, and laid to the build its time names like any other call.
  assert.deepEqual(tally(report), [
    ["0.41.0", 2, "cut 1 refused 1"],
    ["0.40.0", 4, "cut 1 native 1 superseded 1 size 1"],
    ["0.39.0", 1, "pending 1"],
    [PRE, 2, "open 1 refused 1"],
    ["none", 3, "pending 1 failed 1 unknown 1"],
  ], "newest build first, pre-0.35 before the first versioned one, then the calls made before any labelled cut")
  for (const build of report.builds) {
    assert.equal(Object.values(build.classes).reduce((sum, calls) => sum + calls, 0), build.calls, `${build.build}: its classes partition its calls`)
  }
  assert.deepEqual(report.windows, [
    { from: PRE, to: "0.39.0", lastCut: old.created, firstCut: sub.created, calls: 2 },
    { from: "0.39.0", to: "0.40.0", lastCut: sub.created, firstCut: first40.created, calls: 1 },
    { from: "0.40.0", to: "0.41.0", lastCut: last40.created, firstCut: first41.created, calls: 3 },
  ], "oldest first; a staged call that the newer build's cut answered is not among a window's calls, that cut naming its build")
  assert.deepEqual(report.builds.map((build) => build.latest), [refused.created, superseded.created, pending.created, requested.created, other.created])
  assert.deepEqual([report.calls.rows, report.calls.folded, report.calls.sessions, report.calls.first, report.calls.latest], [12, 0, 4, calls[0].created, refused.created])
  assert.deepEqual(report.reasons, [
    { why: "pending: a compaction is running", total: 2, byBuild: [0, 0, 1, 0, 1] },
    { why: "refused: checkpointing needs an active round without a staged revert", total: 2, byBuild: [1, 0, 0, 1, 0] },
    { why: "failed: the conversation could not be read", total: 1, byBuild: [0, 0, 0, 0, 1] },
    { why: `unknown: ${OTHER}`, total: 1, byBuild: [0, 0, 0, 0, 1] },
  ], "by total, the greatest first, then by their words")
  assert.deepEqual(report.refusals, [
    { class: "guard", total: 2, byBuild: [1, 0, 0, 1, 0] },
    { class: "other: the conversation could not be read", total: 1, byBuild: [0, 0, 0, 0, 1] },
  ], "each class by its place in the order they are read, then what no class names")
  assert.deepEqual(report.authors, [
    { author: "main", cuts: 3, sub: 0, unread: 0 },
    { author: "native", cuts: 2, sub: 0, unread: 1 },
    { author: "compactor", cuts: 1, sub: 1, unread: 0 },
    { author: "legacy", cuts: 1, sub: 0, unread: 0 },
  ], "by cuts, the greatest first, then by name")
})

test("health: the six newest builds are shown, the rest as older, calls made before the first cut as none", () => {
  // Versions as strings sort by their numbers: 0.10.0 is newer than 0.9.0.
  const versions = ["0.9.0", "0.10.0", "0.35.0", "0.36.0", "0.37.0", "0.38.0", "0.39.0"]
  const calls = [], cuts = []
  // Before any cut: laid to none. Every cut after it anchors the calls that follow, whatever session made them.
  calls.push(call("ses_bare", 1, PENDING))
  for (const [index, version] of versions.entries()) {
    cuts.push(cut(`ses_${index}`, 1, { build: version }))
    calls.push(call(`ses_${index}`, 2, PENDING))
  }
  cuts.push(cut("ses_old", 1, { author: "legacy", build: null }))
  calls.push(call("ses_old", 2, PENDING))
  const report = health(calls, cuts, false)
  assert.deepEqual(report.builds.map((build) => [build.build, build.calls]), [
    ["0.39.0", 1], ["0.38.0", 1], ["0.37.0", 1], ["0.36.0", 1], ["0.35.0", 1], ["0.10.0", 1], ["older", 2], ["none", 1],
  ])
  assert.deepEqual(report.reasons, [{ why: "pending: a compaction is running", total: 9, byBuild: [1, 1, 1, 1, 1, 1, 2, 1] }], "a reason is counted by the builds shown")
  const every = health(calls, cuts, true)
  assert.deepEqual(every.builds.map((build) => build.build), ["0.39.0", "0.38.0", "0.37.0", "0.36.0", "0.35.0", "0.10.0", "0.9.0", PRE, "none"], "--all shows every build, none folded into older")
  assert.ok(every.builds.every((build) => build.calls === 1))
})

test("health: the notes a staged call carries are its reasons, each once, to the build that made it", () => {
  const noted = call("ses_a", 1, `${STAGED.slice(0, STAGED.indexOf(" Continue with"))} Dropped from the edit: constraint "Make sure" (not a quote from a user message); constraint "Again" (not a quote from a user message). Archive note: 410 words, at least twice the 150-word target.${STAGED.slice(STAGED.indexOf(" Continue with"))}`)
  const report = health([noted], [cut("ses_a", 2, { build: "0.42.0" })], false)
  assert.deepEqual(tally(report), [["0.42.0", 1, "cut 1"]])
  assert.deepEqual(report.reasons, [
    { why: "dropped: constraint: not a quote from a user message", total: 1, byBuild: [1] },
    { why: "note: archive note long, twice its target", total: 1, byBuild: [1] },
  ], "two entries dropped for one reason count once")
})

test("health: refusals by class and build — a call that refused, failed or staged no edit counts once", () => {
  const cuts = [cut("ses_a", 1, { build: "0.40.0" })]
  const beside = call("ses_a", 2, `${STAGED.slice(0, STAGED.indexOf(" Continue with"))} Edit not staged: the shell beside it is not a file edit or write. The compactor will generate from the staged boundary.${STAGED.slice(STAGED.indexOf(" Continue with"))}`)
  cuts.push(cut("ses_a", 3, { build: "0.40.0" }))
  const calls = [beside,
    call("ses_a", 4, "", { reading: read("", "error", "tool.input-json", "The tool input could not be parsed as JSON") }),
    call("ses_a", 5, REFUSED)]
  cuts.push(cut("ses_a", 6, { build: "0.41.0" }))
  calls.push(call("ses_a", 7, PENDING), call("ses_a", 8, SIZE))
  const report = health(calls, cuts, false)
  assert.deepEqual(report.refusals, [
    { class: "host input", total: 1, byBuild: [0, 1] },
    { class: "beside", total: 1, byBuild: [0, 1] },
    { class: "guard", total: 1, byBuild: [0, 1] },
  ], "each class by its place in the order they are read, over the window newest first; a staged call whose edit staged nothing, by the build of the cut answering it")
  assert.deepEqual(report.builds.map((build) => [build.build, build.calls, build.classes.refused, build.classes.failed, build.classes.pending, build.classes.size]),
    [["0.41.0", 2, 0, 0, 1, 1], ["0.40.0", 3, 1, 1, 0, 0]],
    "0.40.0's column of 3 is its refusal, its failure and its staged call that staged no edit; the pending and the size call count nowhere")
})

test("health: nothing to read", () => {
  assert.deepEqual(health([], [], false), {
    calls: { rows: 0, folded: 0, sessions: 0, first: null, latest: null }, cuts: { rows: 0, folded: 0 }, builds: [], windows: [], refusals: [], reasons: [], authors: [],
  })
})

test("Builds: a call is laid to the build of the store's latest labelled cut at or before it; a staged one, to the cut answering it", () => {
  // Two builds cut at one moment: seq, then session, breaks the tie, so a read does not depend on the order the rows came in.
  const cuts = [
    cut("ses_b", 1, { build: "0.40.0", created: 9000 }),
    cut("ses_a", 1, { build: "0.41.0", created: 9000 }),
    cut("ses_c", 1, { author: "native", build: null, created: 10_000 }),
    cut("ses_old", 1, { author: "legacy", build: null, created: 1000 }),
  ]
  const store = new Builds(cuts, new Map())
  assert.deepEqual(store.labels, ["0.41.0", "0.40.0", PRE, "none"], "newest first, pre-0.35 after the versions, then none")
  assert.deepEqual([0, 1000, 8999, 9000, 10_000].map((time) => store.at(time)), ["none", PRE, PRE, "0.40.0", "0.40.0"], "none before the first labelled cut; the host's own cut anchors nothing")
  assert.equal(new Builds([...cuts].reverse(), new Map()).at(9000), "0.40.0")
  // A staged call is the work of the cut that answers it, whatever build cut last before it.
  const staged = call("ses_a", 2, STAGED, { created: 9500 }), answer = cut("ses_a", 3, { build: "0.42.0", created: 9600 })
  const { ended } = endings([staged], [...cuts, answer])
  assert.equal(new Builds([...cuts, answer], ended).of(staged), "0.42.0")
  // One that a later call replaced before any cut landed is laid by its time, like every other call.
  const replaced = call("ses_a", 4, STAGED, { created: 9700 }), later = call("ses_a", 5, STAGED, { created: 9750 }), last = cut("ses_a", 6, { build: "0.43.0", created: 9800 })
  const store_ = new Builds([...cuts, answer, last], endings([replaced, later], [...cuts, answer, last]).ended)
  assert.deepEqual([store_.of(replaced), store_.of(later)], ["0.42.0", "0.43.0"])
})

// --- the command ---------------------------------------------------------------------

const HOUR = 3_600_000, DAY = 86_400_000, NOV = Date.UTC(2026, 10, 1), DEC = Date.UTC(2026, 11, 1)
const MAIN = "ses_main0001", FORK = "ses_fork0002", FORK_OF_FORK = "ses_fork0003", SUB = "ses_sub0004"

/** Tool parts as the host stores them: a completed call by its text, a failed one by its error. */
const done = (id, text) => ({ type: "tool", id, name: "checkpoint_now", state: { status: "completed", input: {}, content: [{ type: "text", text }] } })
const errored = (id, type, message) => ({ type: "tool", id, name: "checkpoint_now", executed: false, state: { status: "error", input: {}, error: { type, message } } })

/** The report the fixture below adds up to. */
const classes = (counts) => Object.fromEntries(CLASSES.map((class_) => [class_, counts[class_] ?? 0]))
const REPORT = {
  calls: { rows: 8, folded: 2, sessions: 3, first: NOV + HOUR, latest: DEC + 9 * DAY },
  cuts: { rows: 7, folded: 2 },
  builds: [
    { build: "0.40.0", calls: 2, classes: classes({ cut: 1, size: 1 }), latest: DEC + 9 * DAY },
    { build: "0.39.0", calls: 1, classes: classes({ pending: 1 }), latest: NOV + 20 * DAY + HOUR },
    { build: PRE, calls: 3, classes: classes({ open: 1, refused: 1, failed: 1 }), latest: NOV + 3 * HOUR },
  ],
  windows: [
    { from: PRE, to: "0.39.0", lastCut: NOV, firstCut: NOV + 20 * DAY, calls: 3 },
    { from: "0.39.0", to: "0.40.0", lastCut: NOV + 20 * DAY, firstCut: DEC + HOUR, calls: 1 },
  ],
  refusals: [
    { class: "host schema", total: 1, byBuild: [0, 0, 1] },
    { class: "guard", total: 1, byBuild: [0, 0, 1] },
  ],
  reasons: [
    { why: "failed: invalid arguments: state[]: Expected string", total: 1, byBuild: [0, 0, 1] },
    { why: "pending: a compaction is running", total: 1, byBuild: [0, 1, 0] },
    { why: "refused: checkpointing needs an active round without a staged revert", total: 1, byBuild: [0, 0, 1] },
  ],
  authors: [
    { author: "compactor", cuts: 2, sub: 1, unread: 0 },
    { author: "legacy", cuts: 1, sub: 0, unread: 0 },
    { author: "main", cuts: 1, sub: 0, unread: 0 },
    { author: "native", cuts: 1, sub: 0, unread: 1 },
  ],
}

// Four sessions: an old one with rows of the era before the host split the parts out, a fork of it,
// a fork of that fork made when it held the repeated rows only, and a subagent's. session_v2
// carries the fork and parent columns `health` reads; the other tables mirror the host's.
async function fixture(t, { rows = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "nextdcp-health-test-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(join(root, "test.db"))
  db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT, slug TEXT, title TEXT, directory TEXT, cost REAL,
    tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER,
    tokens_cache_write INTEGER, time_created INTEGER, time_updated INTEGER)`)
  db.exec(`CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
    seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  db.exec(`CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
    type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (message_id, ordinal))`)
  const session = db.prepare(`INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  for (const [id, parent, forked] of [[MAIN, null, null], [FORK, null, MAIN], [FORK_OF_FORK, null, FORK], [SUB, MAIN, null]]) {
    session.run(id, parent, forked, id, id, "/w", 0, 0, 0, 0, 0, 0, 1, 1)
  }
  const message = db.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)`)
  const part = db.prepare(`INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  /** A completed compaction as the host writes it, marked as a build left it — or unmarked, for the host's own. */
  const compaction = (id, sessionID, seq, created, nextdcp) => message.run(id, sessionID, "compaction", seq, created, created, JSON.stringify({
    status: "completed", summary: "summary", model: { id: "m", providerID: "p" }, time: { created }, ...(nextdcp ? { metadata: { nextdcp } } : {}),
  }))
  const assistant = (id, sessionID, seq, created, content) =>
    message.run(id, sessionID, "assistant", seq, created, created, JSON.stringify({ agent: "build", model: { id: "m", providerID: "p" }, time: { created }, content }))
  if (rows) {
    // The old session: a cut a build before 0.35.0 left without its version, then a refusal, a staged
    // cut nothing followed, and a call that failed by its arguments.
    compaction("msg_m1", MAIN, 1, NOV, { version: 2 })
    assistant("msg_m2", MAIN, 2, NOV + HOUR, [done("call_e", REFUSED)])
    assistant("msg_m3", MAIN, 3, NOV + 2 * HOUR, [done("call_f", REQUESTED)])
    assistant("msg_m4", MAIN, 4, NOV + 3 * HOUR, [errored("call_g", "tool.execution", "- state[0]: Expected string\n- state[1]: Expected string")])
    // A fork made after the second row repeats both; its own rows follow.
    compaction("msg_f1", FORK, 1, NOV, { version: 2 })
    assistant("msg_f2", FORK, 2, NOV + HOUR, [])
    part.run("msg_f2", FORK, 0, "tool", "call_e", NOV + HOUR, NOV + HOUR, JSON.stringify(done("call_e", REFUSED)))
    compaction("msg_f3", FORK, 3, NOV + 20 * DAY, { version: 2, build: "0.39.0", author: "compactor" })
    assistant("msg_f4", FORK, 4, NOV + 20 * DAY + HOUR, [])
    part.run("msg_f4", FORK, 0, "tool", "call_c", NOV + 20 * DAY + HOUR, NOV + 20 * DAY + HOUR, JSON.stringify(done("call_c", PENDING)))
    // The fork of the fork, made when the fork held the two repeated rows only.
    compaction("msg_g1", FORK_OF_FORK, 1, NOV, { version: 2 })
    assistant("msg_g2", FORK_OF_FORK, 2, NOV + HOUR, [])
    part.run("msg_g2", FORK_OF_FORK, 0, "tool", "call_e", NOV + HOUR, NOV + HOUR, JSON.stringify(done("call_e", REFUSED)))
    const later = [[3, DEC, "call_a", STAGED], [5, DEC + 9 * DAY, "call_b", SIZE]]
    for (const [seq, created, id, text] of later) {
      assistant(`msg_g${seq}`, FORK_OF_FORK, seq, created, [])
      part.run(`msg_g${seq}`, FORK_OF_FORK, 0, "tool", id, created, created, JSON.stringify(done(id, text)))
    }
    compaction("msg_g4", FORK_OF_FORK, 4, DEC + HOUR, { version: 2, build: "0.40.0", author: "main" })
    // The host's own compaction, which nobody read on from.
    compaction("msg_g6", FORK_OF_FORK, 6, DEC + 9 * DAY + HOUR)
    // The subagent's session: a cut its user message reads.
    compaction("msg_s1", SUB, 1, DEC + 2 * DAY, { version: 2, build: "0.40.0", author: "compactor" })
    message.run("msg_s2", SUB, "user", 2, DEC + 2 * DAY + HOUR, DEC + 2 * DAY + HOUR, JSON.stringify({ text: "go on", time: { created: DEC + 2 * DAY + HOUR } }))
  }
  return { root, db: join(root, "test.db") }
}

/** The CLI as a shell runs it, without the host's session variable; stderr carries ocq's own words only. */
const run = (db, ...args) => {
  const env = { ...process.env }
  delete env.OPENCODE_SESSION_ID
  const result = spawnSync(process.execPath, [CLI, "--db", db, ...args], { encoding: "utf8", env })
  assert.doesNotMatch(result.stderr, /\(node:\d+\) \w+Warning/)
  return { status: result.status, out: result.stdout, err: result.stderr }
}
/** A section's lines, each by its cells: the tables separate columns by two spaces and pad with more. */
const cells = (section) => section.split("\n").filter((line) => line.trim()).map((line) => line.trim().split(/\s{2,}/).map((cell) => cell.trim()))

test("ocq health: the calls of every session, by build, reason and author", async (t) => {
  const { db } = await fixture(t)
  assert.deepEqual(JSON.parse(run(db, "health", "--json").out), REPORT, "eight call rows, two repeated, in three sessions; five compactions stand")
  assert.deepEqual(JSON.parse(run(db, "health", "--all", "--json").out), REPORT, "fewer builds than the window: --all shows the same")
  const [counted, byBuild, upgrades, refusals, why, authors] = run(db, "health").out.split("\n\n")
  assert.equal(counted, "calls 8 rows, 2 repeats folded, 3 sessions, 2026-11-01 to 2026-12-10;  cuts 7 rows, 2 repeats folded")
  assert.deepEqual(cells(byBuild), [
    ["by build:"],
    ["BUILD", "CALLS", "CUT", "NATIVE", "SUPERSEDED", "OPEN", "SIZE", "REFUSED", "PENDING", "FAILED", "UNKNOWN", "LAST CALL"],
    ["0.40.0", "2", "50.0", "0", "0", "0", "50.0", "0", "0", "0", "0", "2026-12-10"],
    ["0.39.0", "1", "0", "0", "0", "0", "0", "0", "100.0", "0", "0", "2026-11-21"],
    [PRE, "3", "0", "0", "0", "33.3", "0", "33.3", "0", "33.3", "0", "2026-11-01"],
  ], "a class's share of a build's calls")
  assert.deepEqual(cells(upgrades), [
    ["upgrades: from each build's last cut to its successor's first — the calls made there are laid to the older build above, though the newer may have made them"],
    ["FROM", "TO", "LAST CUT", "FIRST CUT", "CALLS"],
    ["pre-0.35", "0.39.0", "2026-11-01 00:00", "2026-11-21 00:00", "3"],
    ["0.39.0", "0.40.0", "2026-11-21 00:00", "2026-12-01 01:00", "1"],
  ], "oldest first, to the minute")
  assert.deepEqual(cells(refusals), [
    ["refusals by class and build — a call that refused, failed or staged no edit counts once"],
    ["CLASS", "0.40.0", "0.39.0", "PRE-0.35", "TOTAL"],
    ["host schema", "0", "0", "1", "1"],
    ["guard", "0", "0", "1", "1"],
  ], "a class by its place in the order they are read")
  assert.deepEqual(cells(why), [
    ["why: calls naming each reason, by build — a call counts once per reason it reports"],
    ["WHY", "0.40.0", "0.39.0", "PRE-0.35", "TOTAL"],
    ["failed: invalid arguments: state[]: Expected string", "0", "0", "1", "1"],
    ["pending: a compaction is running", "0", "1", "0", "1"],
    ["refused: checkpointing needs an active round without a staged revert", "0", "0", "1", "1"],
  ])
  assert.deepEqual(cells(authors), [
    ["cuts by author:"],
    ["AUTHOR", "CUTS", "SUB", "UNREAD"],
    ["compactor", "2", "1", "0"],
    ["legacy", "1", "0", "0"],
    ["main", "1", "0", "0"],
    ["native", "1", "0", "1"],
  ])
})

test("ocq health: a database without a checkpoint call", async (t) => {
  const { db } = await fixture(t, { rows: false })
  const failed = run(db, "health")
  assert.equal(failed.status, 1)
  assert.match(failed.err, /no checkpoint calls in any session/)
  const json = run(db, "health", "--json")
  assert.equal(json.status, 0, "a report of nothing is still a report")
  assert.deepEqual(JSON.parse(json.out), {
    calls: { rows: 0, folded: 0, sessions: 0, first: null, latest: null }, cuts: { rows: 0, folded: 0 }, builds: [], windows: [], refusals: [], reasons: [], authors: [],
  })
})

test("ocq health: refused what it does not count, and only ever reads", async (t) => {
  const { root, db } = await fixture(t)
  const before = createHash("sha256").update(await readFile(db)).digest("hex")
  for (const args of [["health"], ["health", "--json"], ["health", "--all"]]) assert.equal(run(db, ...args).status, 0, args.join(" "))
  assert.equal(createHash("sha256").update(await readFile(db)).digest("hex"), before, "byte-identical after reads")
  assert.deepEqual(await readdir(root), ["test.db"], "no journal or wal side files appear")
  for (const [args, message] of [
    [["health", MAIN], /health takes no arguments/],
    [["health", "--limit", "5"], /--limit is refused here — health counts every call/],
    [["health", "--author", "main"], /--author is not valid for health/],
  ]) {
    const refused = run(db, ...args)
    assert.deepEqual([refused.status, refused.out], [1, ""], args.join(" "))
    assert.match(refused.err, message)
  }
})
