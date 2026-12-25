import assert from "node:assert/strict"
import { spawn as spawnAsync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

const CLI = fileURLToPath(new URL("../bin/ocq.mjs", import.meta.url))
/** The build ocq names: the package version, as the manifest beside its sources holds it. */
const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version
/** Runs a program under a Node that reports 22.17.0: one release under the package's floor. */
const OLDER_NODE = `data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "versions", { value: { ...process.versions, node: "22.17.0" } })')}`
/** Runs ocq under a Node that read process.stdout before it: the pipe it
 *  writes to is non-blocking from then on, as any code ahead of a write leaves it. */
const TOUCHED = `data:text/javascript,${encodeURIComponent("process.stdout")}`
/** Runs ocq under a clock stopped at ten seconds past the epoch, just after the
 *  fixture's last row: a call still going ends at the present, which must read
 *  the same on every run. */
const FROZEN = `data:text/javascript,${encodeURIComponent("Date.now = () => 10000")}`

// Tool parts as the host stores them. The fixture inserts these strings
// verbatim and the assertions parse them back, so no test restates a part.
// `time` is the record the host keeps beside a part's state: created when the
// model began the call, ran when the tool started, completed when it ended.
const tool = (id, name, state, time) => JSON.stringify({ type: "tool", id, name, state, ...(time ? { time } : {}) })
const READ_A = tool("call_r1", "read", { status: "completed", input: { path: "src/a.ts" }, metadata: {}, content: [{ type: "text", text: "export const a = 1" }] },
  { created: 2600, ran: 2680, completed: 2750 })
const READ_B = tool("call_r2", "read", { status: "completed", input: { path: "src/b.ts", offset: 10 }, metadata: {}, content: [{ type: "text", text: "line ten" }] },
  { created: 2760, ran: 2765, completed: 2800 })
// Failed before the tool ran: no `ran`.
const SHELL_ERR = tool("call_s1", "shell", { status: "error", input: { command: "ls" }, error: "boom" }, { created: 2810, completed: 2900 })
const SHELL_RUNNING = tool("call_s2", "shell", { status: "running", input: { command: "npm test" }, metadata: {} }, { created: 7000, ran: 7010 })
const READ_B1 = tool("call_r3", "read", { status: "completed", input: { path: "b.ts" }, metadata: {}, content: [{ type: "text", text: "file body" }] })
const EDIT_B1 = tool("call_e1", "edit", { status: "completed", input: { path: "b.ts", oldString: "x", newString: "y" }, metadata: {}, content: [] })
const READ_B2 = tool("call_r4", "read", { status: "completed", input: { path: "c.ts" }, metadata: {}, content: [{ type: "text", text: "c body" }] })
/** A staged checkpoint call's result, as the runtime writes it. */
const STAGED = "Prepared: the compact state is staged at this step boundary. Validated working-state edit staged — Merged state: 1 state, 0 next, 0 kept rules, ~100 tokens. Continue with your next tool call: the cut lands there and newer work stays live."
/** What was in flight at a checkpoint, as the host stores it on the row under its
 *  compaction_jobs flag: the lines ocq show prints follow it one entry to one line. */
const INFLIGHT = {
  subagents: [
    { id: "ses_child01", agent: "general", title: "Review: a  b", status: "idle" },
    { id: "ses_child02", status: "running" },
    "not a session",
  ],
  background: [
    { kind: "shell", sessionID: "ses_alpha0001", shellID: "sh_1", command: "sleep 900; echo \"done\"" },
    { kind: "codemode", sessionID: "ses_alpha0001", jobID: "job_1" },
    { kind: "image", sessionID: "ses_alpha0001", path: "/tmp/a.png", model: "m" },
    { kind: "video", sessionID: "ses_alpha0001", path: "/tmp/a.mp4" },
    { kind: "subagent", sessionID: "ses_alpha0001", childSessionID: "ses_child02", agent: "general", description: "Look  into\nit" },
    { kind: "linter", id: "l_1" },
  ],
}

// Two sessions share an id prefix (ses_alpha0…) so ambiguity is reachable; one
// session has no messages; token and cost orders intentionally disagree.
// Assistant parts live in session_part for rows written since 2026-11-25 and
// inline in the message JSON before that: ses_alpha0001 and ses_alpha0002 are
// current-era, ses_beta0002 spans the split with one legacy row and one current
// row. session_message and session_part mirror the host's tables and indexes;
// session_v2 keeps its columns loosely typed so null columns stay reachable.
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "nextdcp-ocq-test-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(join(root, "test.db"))
  db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT, slug TEXT, title TEXT, directory TEXT, cost REAL,
    tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER,
    tokens_cache_write INTEGER, time_created INTEGER, time_updated INTEGER)`)
  db.exec(`CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
    seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  db.exec("CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq)")
  db.exec(`CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
    type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (message_id, ordinal))`)
  db.exec("CREATE INDEX session_part_session_message_idx ON session_part (session_id, message_id, ordinal)")
  const session = db.prepare(`INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  session.run("ses_alpha0001", null, null, "alpha-one", "Alpha first", "/w", 2.0, 100, 50, 0, 0, 0, 1000, 5000)
  session.run("ses_beta0002", null, null, "beta-two", "Beta second", "/w", 0.5, 500, 0, 0, 0, 0, 1000, 4000)
  session.run("ses_alpha0002", null, null, "alpha-two", "Alpha sibling", "/w", 0, 10, 10, 0, 0, 0, 1000, 3000)
  session.run("ses_empty0003", null, null, "empty", "Empty", null, null, null, null, null, null, null, 1000, 2000)
  const message = db.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)`)
  const part = db.prepare(`INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  // A session_part row for a part; type and call_id follow the part's JSON as the host writes them.
  const attach = (messageID, sessionID, ordinal, data, created, updated) => {
    const parsed = JSON.parse(data)
    part.run(messageID, sessionID, ordinal, parsed.type, parsed.id ?? null, created, updated, data)
  }
  // A compaction row as the host writes it: completed, with the session model, and
  // the metadata nextdcp marks its own rows with (author and, for a stateless
  // compaction model, the model that generated the handoff).
  const compaction = (id, sessionID, seq, created, summary, metadata) => message.run(id, sessionID, "compaction", seq, created, created, JSON.stringify({
    status: "completed", summary, model: { id: "m", providerID: "p", variant: "v" }, time: { created }, ...(metadata ? { metadata } : {}),
  }))

  message.run("msg_a0", "ses_alpha0001", "user", 0, 1000, 1000, JSON.stringify({ text: "hello world", time: { created: 1000 } }))
  // Current-era assistant rows keep an empty `content` array; their parts are rows.
  message.run("msg_a1", "ses_alpha0001", "assistant", 1, 2000, 3100, JSON.stringify({
    agent: "build", model: { id: "m", providerID: "p" },
    time: { created: 2000, firstToken: 2500, streamed: 3000, completed: 3100 }, content: [],
  }))
  attach("msg_a1", "ses_alpha0001", 0, JSON.stringify({ type: "text", text: "answer body" }), 2100, 2100)
  attach("msg_a1", "ses_alpha0001", 1, JSON.stringify({ type: "reasoning", text: "think" }), 2200, 2250)
  attach("msg_a1", "ses_alpha0001", 2, READ_A, 2600, 2750)
  // This row was written once more after the call completed: its span is 50 ms, the record's 40.
  attach("msg_a1", "ses_alpha0001", 3, READ_B, 2760, 2810)
  attach("msg_a1", "ses_alpha0001", 4, SHELL_ERR, 2810, 2900)
  message.run("msg_a2", "ses_alpha0001", "compaction", 2, 4000, 4000, JSON.stringify({
    summary: "sum", time: { created: 4000 }, metadata: { recent: "rec", ...INFLIGHT },
  }))

  message.run("msg_b0", "ses_beta0002", "user", 0, 1000, 1000, JSON.stringify({ text: "legacy question", time: { created: 1000 } }))
  // A row written before the split: its parts are inline and it has no session_part rows.
  message.run("msg_b1", "ses_beta0002", "assistant", 1, 2100, 2900, JSON.stringify({
    agent: "plan", model: { id: "m2", providerID: "p" }, time: { created: 2100, firstToken: 2200, streamed: 2900 },
    content: [{ type: "text", text: "legacy body" }, JSON.parse(READ_B1), JSON.parse(EDIT_B1)],
  }))
  message.run("msg_b2", "ses_beta0002", "assistant", 2, 3000, 3300, JSON.stringify({
    agent: "plan", model: { id: "m2", providerID: "p" }, time: { created: 3000 }, content: [],
  }))
  attach("msg_b2", "ses_beta0002", 0, JSON.stringify({ type: "text", text: "done" }), 3100, 3100)
  attach("msg_b2", "ses_beta0002", 1, READ_B2, 3200, 3300)

  // A call still running: no result yet.
  message.run("msg_c0", "ses_alpha0002", "assistant", 0, 7000, 7000, JSON.stringify({
    agent: "build", model: { id: "m", providerID: "p" }, time: { created: 7000 }, content: [],
  }))
  attach("msg_c0", "ses_alpha0002", 0, SHELL_RUNNING, 7000, 7000)
  // A compaction the host ran on its own: no nextdcp marker, and no record. A
  // user message after it reads it.
  compaction("msg_c1", "ses_alpha0002", 1, 8000, "fallback summary")
  message.run("msg_c2", "ses_alpha0002", "user", 2, 9000, 9000, JSON.stringify({ text: "and then?", time: { created: 9000 } }))

  // Compaction rows of every author, and nextdcp's records for them. The host
  // wraps every kv value it stores, so a record is JSON inside a JSON string.
  session.run("ses_cut0004", null, null, "cut-four", "Cut four", "/w", 0, 0, 0, 0, 0, 0, 1000, 1500)
  compaction("msg_k1", "ses_cut0004", 10, 10_000, "标题: 旧摘要和搜索线索", { nextdcp: { version: 2 } })
  compaction("msg_k4", "ses_cut0004", 15, 15_000, "native summary")
  compaction("msg_k2", "ses_cut0004", 20, 20_000, "compactor summary", { nextdcp: { version: 2, author: "compactor", model: "gen#1" } })
  compaction("msg_k3", "ses_cut0004", 30, 30_000, "main summary", { nextdcp: { version: 2, author: "main" } })
  db.exec(`CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)`)
  const kv = db.prepare(`INSERT INTO kv VALUES (?, ?, ?, ?)`)
  const STORE = "plugin:006e006500780074006400630070:sessions/"
  const put = (key, value, at) => kv.run(`${STORE}${key}`, JSON.stringify(JSON.stringify(value)), at, at)
  put("ses_cut0004/checkpoints/msg_k1", { id: "msg_k1", parent: null, episode: { id: "E1", summary: "Title: First", rowIDs: [] }, constraints: ["keep it simple"] }, 10_000)
  put("ses_cut0004/checkpoints/msg_k2", { id: "msg_k2", parent: "msg_k1", episode: { id: "E2", summary: "Title: Second", rowIDs: [] }, author: "compactor", generator: "gen#1",
    working: { objective: "Write the defect specs", constraints: [], state: [], next: [], references: [] } }, 20_000)
  put("ses_cut0004/checkpoints/msg_k3", { id: "msg_k3", parent: "msg_k2", episode: { id: "E3", summary: "Title: Third", rowIDs: [] }, author: "main", note: "dropped at the cut: constraint \"Make sure\" (not a quote from a user message)",
    working: { objective: "Ship 0.24.0", replyLanguage: "Français", constraints: ["Make it perfect, KISS.",
      // A formulated rule with the user's words that prove it; a merge of standing rules, its own proof.
      { rule: "Keep the change small and simple.", quote: "Keep the diff minimal, KISS.", messageID: "msg_u9" },
      { rule: "Ship 0.24.0 with every test green.", quote: "Ship 0.24.0 with every test green.", messageID: "" }],
      state: ["src/cli.ts: cuts and state done"],
      next: ["Implement the language anchor in src/working.ts"], references: [{ id: "E1", why: "design decisions" }] } }, 30_000)
  put("ses_cut0004/model/warnings", [{ time: 20_000, message: "Cannot produce a handoff with gen#1; using the main model." },
    { time: 50_000, message: "Working state exceeded its budget (2500 > 2000 estimated tokens); accepted the shortest valid handoff." }], 50_000)
  put("ses_alpha0002/model/warnings", [{ time: 8000, message: "Working-state compaction failed; using native OpenCode compaction." }], 8000)
  put("ses_beta0002/model/warnings", [{ time: 4000, message: "only warnings, no checkpoint ever committed" }], 4000)

  // A subagent's session, its parent ses_alpha0001. Cuts a later row read (2, by
  // a tool-calling turn; 16, by a user message; 19), cuts no later row read
  // before a later cut replaced them (4, 18) or ever (6, 22), and the rows
  // around them in both storage eras. Its tools are named so that the --tool
  // lists above stay as they are.
  session.run("ses_sub0005", "ses_alpha0001", null, "sub-five", "Sub five", "/w", 0, 0, 0, 0, 0, 0, 1000, 3300)
  const sub = (seq, type, data) => {
    const created = 1000 + seq * 100
    message.run(`msg_u${seq}`, "ses_sub0005", type, seq, created, created, JSON.stringify(data))
  }
  const turns = (seq, content) => sub(seq, "assistant", { agent: "build", model: { id: "m", providerID: "p" }, time: { created: 1000 + seq * 100 }, content })
  const calls = (seq, ...names) => names.forEach((name, at) =>
    attach(`msg_u${seq}`, "ses_sub0005", at, tool(`call_u${seq}_${at}`, name, { status: "completed" }), 1000 + seq * 100, 1000 + seq * 100))
  sub(0, "user", { text: "sub question" })
  turns(1, [])
  calls(1, "grep", "glob", "write", "glob")
  compaction("msg_u2", "ses_sub0005", 2, 1200, "sub sum two")
  turns(3, [])
  calls(3, "write", "write", "write")
  compaction("msg_u4", "ses_sub0005", 4, 1400, "sub sum four", { nextdcp: { version: 2, author: "main" } })
  turns(5, [{ type: "text", text: "a reply that called no tool" }])
  compaction("msg_u6", "ses_sub0005", 6, 1600, "sub sum six")
  for (let seq = 7; seq < 16; seq++) sub(seq, ["idle", "synthetic", "system"][(seq - 7) % 3], {})
  compaction("msg_u16", "ses_sub0005", 16, 2600, "sub sum sixteen")
  sub(17, "user", { text: "go on" })
  compaction("msg_u18", "ses_sub0005", 18, 2800, "sub sum eighteen")
  compaction("msg_u19", "ses_sub0005", 19, 2900, "sub sum nineteen")
  turns(20, [JSON.parse(tool("call_u20", "bash", { status: "completed" }))])
  turns(21, [])
  calls(21, "a_very_long_tool_name_for_the_clip_path")
  compaction("msg_u22", "ses_sub0005", 22, 3200, "sub sum twenty-two")
  db.close()
  return { root, db: join(root, "test.db") }
}

/** The CLI as a shell runs it, without the host's session variable: an outcome
 *  must not depend on the shell npm test was started from. `own` is the same
 *  for a shell the host spawned for a session. */
const spawn = (db, env, args, maxBuffer, nodeArgs = []) => {
  const base = { ...process.env }
  delete base.OPENCODE_SESSION_ID
  const result = spawnSync(process.execPath, [...nodeArgs, CLI, "--db", db, ...args], { encoding: "utf8", env: { ...base, ...env }, maxBuffer })
  assert.doesNotMatch(result.stderr, /\(node:\d+\) \w+Warning/, "stderr carries ocq's own words only, never a notice from Node")
  return { status: result.status, out: result.stdout, err: result.stderr }
}
const run = (db, ...args) => spawn(db, {}, args)
/** `run` for an output past spawnSync's own limit of 1 MiB. */
const big = (db, ...args) => spawn(db, {}, args, 64 << 20)
/** `run` and `big` under the stopped clock. */
const frozen = (db, ...args) => spawn(db, {}, args, undefined, ["--import", FROZEN])
const frozenBig = (db, ...args) => spawn(db, {}, args, 64 << 20, ["--import", FROZEN])
const own = (db, session, ...args) => spawn(db, { OPENCODE_SESSION_ID: session }, args)

/** ocq under the Node options given, its stdout on a pipe read slowly — a
 *  pause after every chunk, less than a pipe's buffer — until it ends: what it
 *  wrote, its exit code and its stderr. */
const dribbled = (db, nodeArgs, args, read = (stdout, chunks) => {
  stdout.on("data", (chunk) => { chunks.push(chunk); stdout.pause(); setTimeout(() => stdout.resume(), 2) })
}) => new Promise((resolve) => {
  const base = { ...process.env }
  delete base.OPENCODE_SESSION_ID
  const child = spawnAsync(process.execPath, [...nodeArgs, CLI, "--db", db, ...args], { stdio: ["ignore", "pipe", "pipe"], env: base })
  let err = "", chunks = []
  child.stderr.setEncoding("utf8").on("data", (chunk) => { err += chunk })
  read(child.stdout, chunks)
  // `close` waits for both pipes, so every chunk is in by then.
  child.on("close", (status) => resolve({ status, err, out: Buffer.concat(chunks).toString("utf8") }))
})

/** Terminal columns a line occupies: the CJK characters of the fixture render two wide. */
const width = (line) => [...line].reduce((n, char) => n + (/[\u3000-\u9fff\uff00-\uffef]/.test(char) ? 2 : 1), 0)

/** Table output as lines without trailing column padding, header first. Every
 *  line is padded to the table's display width, so a mis-sized column fails here. */
const lines = (out) => {
  const raw = out.split("\n")
  assert.equal(raw.at(-1), "", "output ends with a newline")
  raw.pop()
  assert.equal(new Set(raw.map(width)).size, 1, "every line padded to one display width")
  return raw.map((line) => line.trimEnd())
}
/** A table row as its cells: the header and right-aligned cells open with padding. */
const cells = (line) => line.trim().split(/\s{2,}/)
const json = (db, ...args) => JSON.parse(run(db, ...args, "--json", "--all").out)
/** `json` under the stopped clock. */
const frozenJson = (db, ...args) => JSON.parse(frozen(db, ...args, "--json", "--all").out)

test("sessions lists, sorts, greps and truncates", async (t) => {
  const { db } = await fixture(t)
  const byDate = run(db, "sessions", "--all")
  assert.equal(byDate.status, 0)
  assert.match(byDate.out, /ID\s+TITLE\s+MSGS\s+IN\s+OUT\s+RSN\s+RD\s+COST\s+UPDATED/)
  for (const id of ["ses_alpha0001", "ses_beta0002", "ses_alpha0002", "ses_empty0003"]) assert.ok(byDate.out.includes(id))
  assert.ok(byDate.out.indexOf("ses_alpha0001") < byDate.out.indexOf("ses_beta0002"), "date order")
  assert.ok(run(db, "sessions", "--sort", "tokens", "--all").out.indexOf("ses_beta0002")
    < run(db, "sessions", "--sort", "tokens", "--all").out.indexOf("ses_alpha0001"), "token order")
  assert.ok(run(db, "sessions", "--sort", "cost", "--all").out.indexOf("ses_alpha0001")
    < run(db, "sessions", "--sort", "cost", "--all").out.indexOf("ses_beta0002"), "cost order")
  const grep = run(db, "sessions", "--grep", "Beta", "--all")
  assert.ok(grep.out.includes("ses_beta0002") && !grep.out.includes("ses_alpha0001"))
  const truncated = run(db, "sessions", "--limit", "2")
  assert.match(truncated.err, /showing 2 of 6/)
  assert.equal(truncated.out.trim().split("\n").length, 3, "header plus two rows")
})

test("sessions --json exposes raw column values", async (t) => {
  const { db } = await fixture(t)
  const rows = JSON.parse(run(db, "sessions", "--json", "--all").out)
  assert.equal(rows.length, 6)
  const alpha = rows.find((row) => row.id === "ses_alpha0001")
  assert.equal(alpha.slug, "alpha-one")
  assert.equal(alpha.messages, 3)
  assert.equal(alpha.cost, 2.0)
  assert.equal(alpha.tokens.total, 150)
  assert.equal(alpha.timeUpdated, 5000)
  const empty = rows.find((row) => row.id === "ses_empty0003")
  assert.equal(empty.cost, null)
  assert.equal(empty.tokens.total, 0)
})

test("sessions --tool lists the sessions that called a tool, counted across both storage eras", async (t) => {
  const { db } = await fixture(t)
  const table = lines(run(db, "sessions", "--tool", "read", "--all").out)
  assert.match(table[0], /^ID\s+TITLE\s+MSGS\s+CALLS\s+IN\s+OUT\s+RSN\s+RD\s+COST\s+UPDATED$/)
  assert.deepEqual(table.slice(1).map((line) => line.split(/\s{2,}/)), [
    ["ses_alpha0001", "Alpha first", "3", "2", "100", "50", "0", "0", "2.00", "1970-01-01"],
    ["ses_beta0002", "Beta second", "3", "2", "500", "0", "0", "0", "0.50", "1970-01-01"],
  ], "only the sessions that called read, each with a CALLS column")
  assert.deepEqual(json(db, "sessions", "--tool", "read").map((row) => [row.id, row.calls]), [
    ["ses_alpha0001", 2], ["ses_beta0002", 2],
  ], "ses_beta0002 counts its legacy inline call and its session_part call alike")
  assert.deepEqual(json(db, "sessions", "--tool", "edit").map((row) => [row.id, row.calls]), [["ses_beta0002", 1]], "a call that only exists inline still selects the session")
  assert.deepEqual(json(db, "sessions", "--tool", "shell").map((row) => [row.id, row.calls]), [["ses_alpha0001", 1], ["ses_alpha0002", 1]])
  assert.deepEqual(json(db, "sessions", "--tool", "no-such-tool"), [], "sessions that never called the tool are left out")
  assert.ok(json(db, "sessions").every((row) => !("calls" in row)), "no calls field without --tool")
})

test("a tool name a JSON writer escapes is found by --name and --tool alike, in both storage eras", async (t) => {
  const { db: file } = await fixture(t)
  // Stored escaped, such a name is not a substring of the row as it was typed:
  // the exact test alone may find it.
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(file)
  db.prepare(`INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run("ses_quote001", null, null, null, "Quoted", "/w", 0, 0, 0, 0, 0, 0, 1000, 9000)
  const message = db.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)`)
  const quoted = tool("call_q1", 'qu"oted', { status: "completed" }), slashed = tool("call_q2", "back\\slash", { status: "completed" })
  message.run("msg_q0", "ses_quote001", "assistant", 0, 8000, 8000, JSON.stringify({ model: { id: "m", providerID: "p" }, content: [] }))
  db.prepare(`INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run("msg_q0", "ses_quote001", 0, "tool", "call_q1", 8000, 8000, quoted)
  message.run("msg_q1", "ses_quote001", "assistant", 1, 8500, 8500, JSON.stringify({ model: { id: "m", providerID: "p" }, content: [JSON.parse(slashed)] }))
  db.close()
  const calls = (...names) => json(file, "calls", "all", "--name", ...names).map((call) => [call.session, call.seq, call.ordinal])
  assert.deepEqual(calls('qu"oted'), [["ses_quote001", 0, 0]], "a session_part call")
  assert.deepEqual(calls("back\\slash"), [["ses_quote001", 1, 0]], "an inline call")
  assert.deepEqual(calls('qu"oted,back\\slash'), [["ses_quote001", 1, 0], ["ses_quote001", 0, 0]], "a list of escaped names, newest first")
  assert.deepEqual(json(file, "calls", "ses_quote001", "--name", 'qu"oted').map((call) => [call.seq, call.ordinal]), [[0, 0]], "named in one session")
  assert.deepEqual(json(file, "sessions", "--tool", 'qu"oted').map((row) => [row.id, row.calls]), [["ses_quote001", 1]])
  assert.deepEqual(json(file, "sessions", "--tool", "back\\slash").map((row) => [row.id, row.calls]), [["ses_quote001", 1]])
})

test("sessions breaks ties on the id, so a listing does not depend on the order rows are found in", async (t) => {
  const { db: file } = await fixture(t)
  // Inserted after ses_alpha0002 and its equal on every sort, it sorts first.
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(file)
  db.prepare(`INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run("ses_alpha0000", null, null, null, "Alpha elder", "/w", 0, 10, 10, 0, 0, 0, 1000, 3000)
  db.close()
  for (const sort of ["date", "tokens", "cost"]) {
    const order = json(file, "sessions", "--sort", sort).map((row) => row.id)
    assert.ok(order.indexOf("ses_alpha0000") < order.indexOf("ses_alpha0002"), `${sort} order breaks ties on the id`)
  }
})

test("messages filter, meter and time exactly as the plugin would", async (t) => {
  const { db } = await fixture(t)
  const all = run(db, "messages", "alpha-one", "--all")
  assert.equal(all.status, 0)
  const table = lines(all.out)
  assert.equal(table.length, 4, "header plus three rows")
  assert.match(table[0], /^SEQ\s+TYPE\s+AGENT\s+MODEL\s+PARTS\s+EST\s+TTFT\s+STREAM\s+PREVIEW$/)
  // SEQ and the meters are right-aligned, so rows open with padding.
  assert.match(table[1], /^\s*0\s+user\s+-\s+-\s+-\s+3\s+-\s+-\s+hello world$/, "text meter, no timing, text preview")
  assert.match(table[2], /^\s*1\s+assistant\s+build\s+m\s+5\s+38\s+500ms\s+600ms\s+answer body \[read,read,shell\]$/,
    "parts re-attached from session_part: model, parts, est, ttft, stream, preview")
  assert.match(table[3], /^\s*2\s+compaction\s+-\s+-\s+-\s+2\s+-\s+-\s+sum$/)
  const typed = run(db, "messages", "alpha-one", "--type", "user,compaction", "--all")
  assert.ok(typed.out.includes("user") && typed.out.includes("compaction") && !typed.out.includes("assistant"))
  assert.ok(run(db, "messages", "alpha-one", "--seq", "1", "--all").out.includes("assistant"))
  assert.ok(!run(db, "messages", "alpha-one", "--seq", "2:", "--all").out.includes("user"))
  assert.deepEqual(json(db, "messages", "alpha-one").map((row) => row.estTokens), [3, 38, 2],
    "chars/4 estimates: text and reasoning, both sides of every call, compaction summary+recent")
  assert.deepEqual(json(db, "messages", "alpha-one").map((row) => row.preview), ["hello world", "answer body [read,read,shell]", "sum"])
  assert.deepEqual(json(db, "messages", "alpha-one").map((row) => row.ttftMs), [null, 500, null])
  assert.deepEqual(json(db, "messages", "alpha-one").map((row) => row.streamMs), [null, 600, null])
  assert.deepEqual(json(db, "messages", "alpha-one").map((row) => row.parts), [null, 5, null])
  assert.deepEqual(json(db, "messages", "alpha-one").map((row) => row.model), [null, { id: "m", providerID: "p" }, null])
  assert.deepEqual(json(db, "messages", "alpha-one").map((row) => row.created), [1000, 2000, 4000])
  // A session spanning the split meters its legacy row and its current rows the same way.
  const beta = json(db, "messages", "beta-two")
  assert.deepEqual(beta.map((row) => row.estTokens), [4, 23, 8])
  assert.deepEqual(beta.map((row) => row.parts), [null, 3, 2])
  assert.deepEqual(beta.map((row) => row.preview), ["legacy question", "legacy body [read,edit]", "done [read]"])
})

test("--limit keeps the rows nearest the present, or the first N from a start --seq names without an end", async (t) => {
  const { db } = await fixture(t)
  // ses_sub0005 holds seq 0..22, read oldest first: the limit keeps the latest rows, oldest first still.
  const seqs = (out) => lines(out).slice(1).map((line) => Number(cells(line)[0]))
  const latest = run(db, "messages", "sub-five", "--limit", "3")
  assert.deepEqual(seqs(latest.out), [20, 21, 22])
  assert.match(latest.err, /showing the latest 3 of 23 — 20 earlier hidden/)
  // A start without an end is the one selection whose latest rows would be the listing's own: it anchors there.
  const forward = run(db, "messages", "sub-five", "--seq", "5:", "--limit", "3")
  assert.deepEqual(seqs(forward.out), [5, 6, 7])
  assert.match(forward.err, /showing the first 3 of 18 — 15 later hidden/)
  assert.deepEqual(seqs(run(db, "messages", "sub-five", "--seq", "5", "--limit", "3").out), [5, 6, 7], "a bare start anchors the same")
  // A range with both bounds has an end of its own: like journalctl -n, the limit keeps the rows ending at B.
  const closed = run(db, "messages", "sub-five", "--seq", "5:10", "--limit", "2")
  assert.deepEqual(seqs(closed.out), [9, 10], "inside a closed range")
  assert.match(closed.err, /showing the latest 2 of 6 — 4 earlier hidden/)
  const ending = run(db, "messages", "sub-five", "--seq", ":10", "--limit", "3")
  assert.deepEqual(seqs(ending.out), [8, 9, 10], "an end without a start keeps the latest rows: those ending at B")
  assert.match(ending.err, /showing the latest 3 of 11 — 8 earlier hidden/)
  // The calls and cuts of a session follow the same rule.
  const calls = (...args) => JSON.parse(run(db, "calls", "sub-five", "--json", ...args).out).map((call) => `${call.seq}.${call.ordinal}`)
  assert.deepEqual(calls("--limit", "2"), ["20.0", "21.0"])
  assert.deepEqual(calls("--seq", "3:", "--limit", "2"), ["3.0", "3.1"])
  assert.deepEqual(calls("--seq", ":3", "--limit", "2"), ["3.1", "3.2"])
  const cuts = run(db, "cuts", "sub-five", "--json", "--limit", "2")
  assert.deepEqual(JSON.parse(cuts.out).map((cut) => cut.seq), [19, 22])
  assert.match(cuts.err, /showing the latest 2 of 7 — 5 earlier hidden/)
  assert.deepEqual(JSON.parse(run(db, "cuts", "sub-five", "--json", "--seq", "4:", "--limit", "2").out).map((cut) => cut.seq), [4, 6])
  // A listing ranked newest first keeps its first rows; --seq adds no anchor to cuts all.
  assert.deepEqual(JSON.parse(run(db, "cuts", "all", "--json", "--limit", "3").out).map((cut) => cut.seq), [30, 20, 15])
})

test("show renders re-attached parts, clips, and prints raw JSON on demand", async (t) => {
  const { db } = await fixture(t)
  const last = run(db, "show", "alpha-one")
  assert.equal(last.status, 0)
  assert.match(last.out.split("\n")[0], /ses_alpha0001\s+#2\s+compaction.*est 2/)
  assert.ok(last.out.includes("summary") && last.out.includes("recent"), "compaction blocks")
  // What was in flight prints in the host's own line formats, between summary and recent.
  assert.ok(last.out.includes([
    "summary", "  sum",
    "subagents (3)",
    "  - ses_child01 (general, idle): Review: a  b",
    "  - ses_child02 (running)",
    '  "not a session"',
    "background (6)",
    '  - shell (sh_1): sleep 900; echo "done"',
    "  - Code Mode script (job_1)",
    "  - image (m): /tmp/a.png",
    "  - video (/tmp/a.mp4)",
    "  - subagent (general, sessionID: ses_child02): Look into it",
    '  {"kind":"linter","id":"l_1"}',
    "recent", "  rec",
  ].join("\n")), "in-flight lists, line for line")
  // With nothing in flight the host leaves each list empty or out: no block prints.
  const { DatabaseSync } = await import("node:sqlite")
  const writer = new DatabaseSync(db)
  writer.prepare(`INSERT INTO session_message VALUES ('msg_x1', 'ses_alpha0002', 'compaction', 3, 9500, 9500, ?)`).run(JSON.stringify({
    summary: "quiet", metadata: { subagents: [], background: [] }, time: { created: 9500 },
  }))
  writer.close()
  const quiet = run(db, "show", "alpha-two", "3")
  assert.ok(quiet.out.includes("summary\n  quiet\n") && !/subagents|background/.test(quiet.out), "no list, no block")
  const picked = run(db, "show", "alpha-one", "1")
  assert.match(picked.out.split("\n")[0], /#1\s+assistant\s+build\s+m\s/)
  assert.match(picked.out, /#0 text\n {2}answer body/)
  assert.match(picked.out, /#1 reasoning\n {2}think/)
  assert.match(picked.out, /#2 tool read \(completed\)\n {2}in:  \{"path":"src\/a\.ts"\}\n {2}out: export const a = 1/)
  assert.match(picked.out, /#4 tool shell \(error\)\n {2}in:  \{"command":"ls"\}\n {2}err: "boom"/)
  const clipped = run(db, "show", "alpha-one", "1", "--max-chars", "4")
  assert.match(clipped.out, /… \+7 more chars/)
  const part = run(db, "show", "alpha-one", "1", "--part", "4")
  assert.ok(part.out.includes("#4 tool shell (error)") && !part.out.includes("#0 text"))
  assert.match(run(db, "show", "alpha-one", "1", "--part", "5").err, /--part 5: this message has 5 parts/)
  // The stored JSON with the session_part rows back in place of the empty content array.
  assert.deepEqual(JSON.parse(run(db, "show", "alpha-one", "1", "--json").out), {
    agent: "build", model: { id: "m", providerID: "p" },
    time: { created: 2000, firstToken: 2500, streamed: 3000, completed: 3100 },
    content: [{ type: "text", text: "answer body" }, { type: "reasoning", text: "think" }, JSON.parse(READ_A), JSON.parse(READ_B), JSON.parse(SHELL_ERR)],
  })
  assert.deepEqual(JSON.parse(run(db, "show", "alpha-one", "1", "--json", "--part", "4").out), JSON.parse(SHELL_ERR))
  assert.match(run(db, "show", "alpha-one", "99").err, /no message 99 in ses_alpha0001/)
  assert.match(run(db, "show", "empty").err, /no messages in ses_empty0003/)
  // The legacy row prints as stored, and the current row after it looks the same.
  assert.deepEqual(JSON.parse(run(db, "show", "beta", "1", "--json").out), {
    agent: "plan", model: { id: "m2", providerID: "p" }, time: { created: 2100, firstToken: 2200, streamed: 2900 },
    content: [{ type: "text", text: "legacy body" }, JSON.parse(READ_B1), JSON.parse(EDIT_B1)],
  })
  assert.deepEqual(JSON.parse(run(db, "show", "beta", "2", "--json").out), {
    agent: "plan", model: { id: "m2", providerID: "p" }, time: { created: 3000 },
    content: [{ type: "text", text: "done" }, JSON.parse(READ_B2)],
  })
  assert.match(run(db, "show", "beta").out, /#1 tool read \(completed\)\n {2}in:  \{"path":"c\.ts"\}\n {2}out: c body/, "latest message")
})

test("session references resolve by id, prefix and slug, or name the ambiguity", async (t) => {
  const { db } = await fixture(t)
  assert.equal(run(db, "messages", "ses_alpha0001", "--all").status, 0)
  assert.equal(run(db, "messages", "alpha-one", "--all").out.trim().split("\n").length, 4, "exact slug")
  assert.match(run(db, "show", "beta").out.split("\n")[0], /ses_beta0002\s+#2\s+assistant/, "unique id prefix")
  const ambiguous = run(db, "messages", "alpha0", "--all")
  assert.match(ambiguous.err, /ambiguous across 2 sessions/)
  assert.ok(ambiguous.err.includes("ses_alpha0001") && ambiguous.err.includes("ses_alpha0002"))
  assert.match(run(db, "messages", "nope").err, /no session matches "nope"/)
  // Omitted, the reference is the session ocq runs in — the host exports its id
  // to every shell a session spawns — and a lone number is a seq of that session.
  assert.deepEqual(JSON.parse(own(db, "ses_alpha0001", "messages", "--json", "--all").out).map((row) => row.seq), [0, 1, 2])
  assert.match(own(db, "alpha-one", "show").out.split("\n")[0], /ses_alpha0001\s+#2\s+compaction/, "a slug in the variable, the latest message")
  assert.match(own(db, "ses_alpha0001", "show", "1").out.split("\n")[0], /ses_alpha0001\s+#1\s+assistant/, "a lone seq")
  assert.match(own(db, "ses_alpha0001", "show", "beta", "1").out.split("\n")[0], /ses_beta0002\s+#1\s+assistant/, "an explicit reference still wins")
  assert.deepEqual(JSON.parse(own(db, "ses_alpha0001", "calls", "--json").out).map((call) => call.name), ["read", "read", "shell"])
  assert.match(own(db, "ses_empty0003", "show").err, /no messages in ses_empty0003/)
  assert.match(own(db, "nope", "calls").err, /no session matches "nope"/)
  for (const command of ["messages", "calls", "show", "cuts", "state"]) {
    assert.match(run(db, command).err, new RegExp(`${command} needs a session reference: none was given and OPENCODE_SESSION_ID is not set`))
  }
})

test("calls list a session's tool calls across both storage eras, filtered in SQL", async (t) => {
  const { db } = await fixture(t)
  // ses_beta0002 spans the split: an inline call and an edit, then a session_part call.
  const table = lines(run(db, "calls", "beta-two", "--all").out)
  assert.match(table[0], /^SEQ\s+ORD\s+NAME\s+STATUS\s+MS\s+GEN\s+EXEC\s+IN\s+OUT\s+INPUT$/)
  // The legacy rows keep no record of a tool's start, so none of their calls is timed.
  assert.deepEqual(table.slice(1), [
    '  1    1  read  completed   -    -     -   5    2  {"path":"b.ts"}',
    '  1    2  edit  completed   -    -     -  13    0  {"path":"b.ts","oldString":"x","newString":"y"}',
    '  2    1  read  completed   -    -     -   5    2  {"path":"c.ts"}'
  ])
  // A call carries the model of the message that made it: the inline era's from the legacy row as well.
  assert.deepEqual(json(db, "calls", "beta-two"), [
    { seq: 1, ordinal: 1, id: "call_r3", name: "read", status: "completed", model: "m2", ms: null, gen: null, exec: null, input: { path: "b.ts" }, output: [{ type: "text", text: "file body" }], error: null, inTokens: 5, outTokens: 2, created: 2100 },
    { seq: 1, ordinal: 2, id: "call_e1", name: "edit", status: "completed", model: "m2", ms: null, gen: null, exec: null, input: { path: "b.ts", oldString: "x", newString: "y" }, output: [], error: null, inTokens: 13, outTokens: 0, created: 2100 },
    { seq: 2, ordinal: 1, id: "call_r4", name: "read", status: "completed", model: "m2", ms: null, gen: null, exec: null, input: { path: "c.ts" }, output: [{ type: "text", text: "c body" }], error: null, inTokens: 5, outTokens: 2, created: 3200 },
  ])
  // A failed call meters its error payload as the plugin does; a running call has no result yet.
  assert.deepEqual(json(db, "calls", "alpha-one", "--status", "error"), [
    { seq: 1, ordinal: 4, id: "call_s1", name: "shell", status: "error", model: "m", ms: null, gen: null, exec: null, input: { command: "ls" }, output: null, error: "boom", inTokens: 5, outTokens: 7, created: 2810 },
  ])
  assert.deepEqual(frozenJson(db, "calls", "alpha-two"), [
    { seq: 0, ordinal: 0, id: "call_s2", name: "shell", status: "running", model: "m", ms: 3000, gen: 10, exec: 2990, input: { command: "npm test" }, output: null, error: null, inTokens: 7, outTokens: 0, created: 7000 },
  ])
  assert.match(lines(run(db, "calls", "alpha-one", "--all").out)[3], /^\s*1\s+4\s+shell\s+error\s+-\s+-\s+-\s+5\s+7\s+\{"command":"ls"\}$/)
  const names = (...args) => json(db, "calls", "alpha-one", ...args).map((call) => `${call.name}@${call.seq}.${call.ordinal}`)
  assert.deepEqual(names(), ["read@1.2", "read@1.3", "shell@1.4"])
  assert.deepEqual(names("--name", "read"), ["read@1.2", "read@1.3"])
  assert.deepEqual(names("--name", "read , shell "), ["read@1.2", "read@1.3", "shell@1.4"], "lists tolerate spaces")
  assert.deepEqual(names("--status", "completed,error"), ["read@1.2", "read@1.3", "shell@1.4"])
  assert.deepEqual(names("--status", "running"), [])
  assert.deepEqual(names("--name", "read", "--status", "error"), [], "filters combine")
  assert.deepEqual(names("--grep", "src/b.ts"), ["read@1.3"])
  assert.deepEqual(names("--grep", "%"), [], "LIKE metacharacters are literal")
  assert.deepEqual(names("--seq", "1"), ["read@1.2", "read@1.3", "shell@1.4"])
  assert.deepEqual(names("--seq", ":0"), [])
  const truncated = run(db, "calls", "alpha-one", "--limit", "1")
  assert.match(truncated.err, /showing the latest 1 of 3 — 2 earlier hidden/)
  assert.equal(lines(truncated.out).length, 2, "header plus one row")
  assert.equal(cells(lines(truncated.out)[1])[2], "shell", "the call nearest the present, not the first one")
  assert.deepEqual(json(db, "calls", "empty"), [])
})

test("calls time a call from the record the host keeps beside it, apart into generation and execution and until the present while it still runs — and time none of a call whose tool never started", async (t) => {
  const { db } = await fixture(t)
  const timing = (call) => `${call.name} ${call.status} ${call.ms} ${call.gen} ${call.exec}`
  // The record, not the row: the second read's row was written once more after the call completed.
  assert.deepEqual(frozenJson(db, "calls", "ses_alpha0001").map(timing), ["read completed 150 80 70", "read completed 40 5 35", "shell error null null null"],
    "MS is birth to end; GEN birth to the tool's start, EXEC the tool's start to the end; a call that failed before its tool ran is not timed, its wait being no tool's measure")
  // A call still going ends at the present, so its MS, and the execution's share, grow as long as it runs.
  assert.deepEqual(frozenJson(db, "calls", "ses_alpha0002").map(timing), ["shell running 3000 10 2990"])
  // An inline-era call has no record, and no start to time from.
  assert.deepEqual(json(db, "calls", "ses_beta0002").map(timing), ["read completed null null null", "edit completed null null null", "read completed null null null"])
  assert.deepEqual(lines(frozen(db, "calls", "ses_alpha0001", "--all").out), [
    "SEQ  ORD  NAME   STATUS        MS   GEN  EXEC  IN  OUT  INPUT",
    "  1    2  read   completed  150ms  80ms  70ms   6    5  {\"path\":\"src/a.ts\"}",
    "  1    3  read   completed   40ms   5ms  35ms   9    2  {\"path\":\"src/b.ts\",\"offset\":10}",
    "  1    4  shell  error          -     -     -   5    7  {\"command\":\"ls\"}",
  ], "the table carries both spans; what the record does not time prints as a dash")
  assert.deepEqual(lines(frozen(db, "calls", "ses_alpha0002", "--all").out), [
    "SEQ  ORD  NAME   STATUS   MS   GEN  EXEC  IN  OUT  INPUT",
    "  0    0  shell  running  3s  10ms    3s   7    0  {\"command\":\"npm test\"}"
  ])
  // Records a later host may leave: born and not yet started, so generation is all there is so far;
  // and a final status whose record never noted the end, which must not run on with the clock.
  const { DatabaseSync } = await import("node:sqlite")
  const unstarted = tool("call_s3", "shell", { status: "pending", input: { command: "sleep 9" }, metadata: {} }, { created: 9500 })
  const unended = tool("call_r5", "read", { status: "completed", input: { path: "src/c.ts" } }, { created: 9600, ran: 9700 })
  const writer = new DatabaseSync(db)
  const part = writer.prepare(`INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  part.run("msg_c0", "ses_alpha0002", 1, "tool", "call_s3", 9500, 9500, unstarted)
  part.run("msg_c0", "ses_alpha0002", 2, "tool", "call_r5", 9600, 9850, unended)
  writer.close()
  assert.deepEqual(frozenJson(db, "calls", "ses_alpha0002").map(timing), ["shell running 3000 10 2990", "shell pending null null null", "read completed 250 100 null"],
    "born and not yet started is not timed; where the record notes a start but no end, the row's span stands in for the end")
})

test("calls all sweeps every session's calls, newest first, and reads each row's payload under its key", async (t) => {
  const { db } = await fixture(t)
  // A call in the subagent's session timed like ses_alpha0001's first read: the
  // session id then orders two sessions' rows.
  const { DatabaseSync } = await import("node:sqlite")
  const writer = new DatabaseSync(db)
  writer.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)`).run("msg_t9", "ses_sub0005", "assistant", 23, 2600, 2600, JSON.stringify({ time: { created: 2600 }, content: [] }))
  writer.prepare(`INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run("msg_t9", "ses_sub0005", 0, "tool", "call_t9", 2600, 2600, tool("call_t9", "tied", { status: "completed" }))
  writer.close()
  assert.equal(json(db, "calls", "ses_sub0005", "--name", "tied")[0].model, null, "a message that names no model gives null")
  // Both storage eras, every session, newest first; one message's calls by seq then ordinal, descending.
  const sweep = (...args) => json(db, "calls", "all", ...args).map((call) => `${call.session.slice(4, 9)}:${call.seq}.${call.ordinal}`)
  assert.deepEqual(sweep(), [
    "alpha:0.0", "beta0:2.1", "sub00:21.0", "sub00:20.0", "alpha:1.4", "alpha:1.3", "alpha:1.2", "sub00:23.0", "beta0:1.2", "beta0:1.1",
    "sub00:3.2", "sub00:3.1", "sub00:3.0", "sub00:1.3", "sub00:1.2", "sub00:1.1", "sub00:1.0",
  ])
  assert.deepEqual(sweep("--name", "read,shell", "--status", "error"), ["alpha:1.4"], "the list filters combine over a sweep")
  assert.deepEqual(sweep("--grep", "b.ts"), ["alpha:1.3", "beta0:1.2", "beta0:1.1"], "a text is searched across sessions and both eras")
  const truncated = run(db, "calls", "all", "--name", "read", "--limit", "2", "--json")
  assert.equal(truncated.status, 0)
  assert.match(truncated.err, /^ocq: showing 2 of 4 — pass --all or --limit N\n$/, "the filters narrow before the cut, and the newest rows are kept")
  assert.deepEqual(JSON.parse(truncated.out).map((call) => [call.session, call.seq, call.ordinal]), [["ses_beta0002", 2, 1], ["ses_alpha0001", 1, 3]])
  // A sweep's row is the session's row with its session first: the inline and the part era both read their payload back.
  for (const [slug, seq, ordinal] of [["beta-two", 1, 1], ["beta-two", 2, 1]]) {
    const row = json(db, "calls", slug).find((call) => call.seq === seq && call.ordinal === ordinal)
    const swept = json(db, "calls", "all").find((call) => call.session === "ses_beta0002" && call.seq === seq && call.ordinal === ordinal)
    assert.deepEqual(swept, { session: "ses_beta0002", ...row })
  }
  assert.equal(Object.keys(json(db, "calls", "all")[0])[0], "session")
  const table = lines(frozen(db, "calls", "all", "--all").out)
  assert.match(table[0], /^SESSION\s+SEQ\s+ORD\s+NAME\s+STATUS\s+MS\s+GEN\s+EXEC\s+IN\s+OUT\s+INPUT\s+TIME$/)
  assert.equal(table.length, 18, "header plus every call")
  assert.deepEqual(cells(table[1]).slice(0, 6), ["ses_alpha0002", "0", "0", "shell", "running", "3s"])
  assert.match(run(db, "calls", "all", "--seq", "5").err, /--seq numbers one session's rows and cannot narrow calls all — name the session instead/)
  assert.match(run(db, "calls", "all", "all").err, /calls takes at most one session reference, or "all"/)
  assert.deepEqual(JSON.parse(own(db, "ses_alpha0002", "calls", "all", "--json", "--all").out).map((call) => call.session).slice(0, 2),
    ["ses_alpha0002", "ses_beta0002"], "the own session is a reference only: all still sweeps every session")
  // A message both eras wrote is read by both: a key carries its era, so a row never shows another era's payload at its ordinal.
  const again = new DatabaseSync(db)
  again.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)`).run("msg_t8", "ses_sub0005", "assistant", 24, 2500, 2500, JSON.stringify({
    time: { created: 2500 }, content: [{ type: "tool", id: "call_i8", name: "both", state: { status: "completed", input: { era: "inline" }, content: [] } }],
  }))
  again.prepare(`INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run("msg_t8", "ses_sub0005", 0, "tool", "call_p8", 2500, 2500, tool("call_p8", "both", { status: "completed", input: { era: "part" } }))
  again.close()
  for (const reference of ["all", "ses_sub0005"]) {
    assert.deepEqual(json(db, "calls", reference, "--name", "both").map((call) => `${call.id} ${JSON.stringify(call.input)}`).sort(),
      ["call_i8 {\"era\":\"inline\"}", "call_p8 {\"era\":\"part\"}"], `${reference}: each row reads the payload of its own era`)
  }
})

test("calls --build keeps the calls one nextdcp build made, by health's rule: narrowed before --limit, BUILD after NAME, a build field in JSON and --lines under --build alone — and names the builds the store never wrote", async (t) => {
  const { db } = await fixture(t)
  const { DatabaseSync } = await import("node:sqlite")
  const writer = new DatabaseSync(db)
  const message = writer.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)`)
  const part = writer.prepare(`INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  const cut = (id, sessionID, seq, created, build) => message.run(id, sessionID, "compaction", seq, created, created, JSON.stringify({
    status: "completed", summary: `${build} summary`, model: { id: "m", providerID: "p" }, time: { created }, metadata: { nextdcp: { version: 2, author: "main", build } },
  }))
  const turn = (seq, created, ...calls) => {
    message.run(`msg_v${seq}`, "ses_alpha0002", "assistant", seq, created, created, JSON.stringify({ agent: "build", model: { id: "m", providerID: "p" }, time: { created }, content: [] }))
    calls.forEach((call, ordinal) => part.run(`msg_v${seq}`, "ses_alpha0002", ordinal, "tool", JSON.parse(call).id, created, created, call))
  }
  // Cuts of two builds after the fixture's own — which an earlier build or the host wrote — and
  // calls made under each.
  cut("msg_v1", "ses_cut0004", 35, 35_000, "0.40.0")
  cut("msg_v2", "ses_cut0004", 36, 40_000, "0.41.0")
  turn(3, 36_000,
    tool("call_v1", "read", { status: "completed", input: { path: "d.ts" }, metadata: {}, content: [{ type: "text", text: "d body" }] }),
    tool("call_v2", "shell", { status: "completed", input: { command: "ls" }, metadata: {}, content: [{ type: "text", text: "a" }] }))
  turn(4, 41_000, tool("call_v3", "read", { status: "completed", input: { path: "e.ts" }, metadata: {}, content: [{ type: "text", text: "e body" }] }))
  // A staged checkpoint call answered by a cut of a third build, which cut nowhere before it.
  turn(5, 42_000, tool("call_v4", "checkpoint_now", { status: "completed", input: {}, content: [{ type: "text", text: STAGED }] }))
  cut("msg_v6", "ses_alpha0002", 6, 42_500, "0.42.0")
  writer.close()
  const laid = (...args) => json(db, "calls", "all", ...args).map((call) => `${call.id} ${call.build}`)
  // Newest first; a row carries the build the rule lays it to.
  assert.deepEqual(laid("--build", "0.40.0,0.41.0"), ["call_v3 0.41.0", "call_v2 0.40.0", "call_v1 0.40.0"])
  assert.deepEqual(laid("--build", "0.42.0"), ["call_v4 0.42.0"], "a staged call is the work of the cut answering it, not of the build that cut last before it")
  assert.deepEqual(laid("--build", "0.41.0", "--name", "checkpoint_now"), [], "so the build that cut last before it does not own it")
  assert.deepEqual(laid("--name", "read", "--build", "0.40.0"), ["call_v1 0.40.0"], "a --name that admits no checkpoint call narrows with --build")
  // The store's rule over the fixture: its one main-authored cut — older than the first build to
  // record its version — lays every call from it to the 0.40.0 cut to pre-0.35, and a call before it to none.
  const place = (call) => `${call.session.slice(4, 9)}:${call.seq}.${call.ordinal}`
  assert.deepEqual(json(db, "calls", "all", "--build", "pre-0.35").map(place), [
    "alpha:0.0", "beta0:2.1", "sub00:21.0", "sub00:20.0", "alpha:1.4", "alpha:1.3", "alpha:1.2", "beta0:1.2", "beta0:1.1",
  ])
  assert.deepEqual(json(db, "calls", "all", "--build", "none").map(place), ["sub00:3.2", "sub00:3.1", "sub00:3.0", "sub00:1.3", "sub00:1.2", "sub00:1.1", "sub00:1.0"])
  // The build narrows before the limit cuts, and the count reported is the build's — the store holds twenty calls.
  const truncated = run(db, "calls", "all", "--build", "0.40.0", "--limit", "1", "--json")
  assert.match(truncated.err, /^ocq: showing 1 of 2 — pass --all or --limit N\n$/)
  assert.deepEqual(JSON.parse(truncated.out).map((call) => call.id), ["call_v2"])
  // A build the store's cuts never name is refused, by the names that exist.
  const unknown = run(db, "calls", "all", "--build", "0.39.0")
  assert.equal(unknown.status, 1)
  assert.match(unknown.err, /^ocq: --build expects 0\.42\.0, 0\.41\.0, 0\.40\.0, pre-0\.35, none; not known: 0\.39\.0\n$/)
  // BUILD follows NAME in the table; a row in JSON or --lines carries `build` under --build and not otherwise.
  const table = lines(frozen(db, "calls", "alpha-two", "--build", "0.40.0,0.41.0,0.42.0", "--all").out)
  assert.match(table[0], /^SEQ\s+ORD\s+NAME\s+BUILD\s+STATUS\s+MS\s+GEN\s+EXEC\s+IN\s+OUT\s+INPUT$/)
  assert.deepEqual(table.slice(1).map((line) => cells(line).slice(0, 5)), [
    ["3", "0", "read", "0.40.0", "completed"], ["3", "1", "shell", "0.40.0", "completed"], ["4", "0", "read", "0.41.0", "completed"], ["5", "0", "checkpoint_now", "0.42.0", "completed"],
  ])
  assert.deepEqual(run(db, "calls", "alpha-two", "--build", "0.42.0", "--lines").out.trim(), JSON.stringify(json(db, "calls", "alpha-two", "--build", "0.42.0")[0]))
  assert.ok(json(db, "calls", "alpha-two").every((call) => !("build" in call)), "no build field without --build")
  assert.deepEqual(json(db, "calls", "alpha-two", "--build", "0.40.0,0.42.0", "--seq", "3:5").map((call) => call.id), ["call_v1", "call_v2", "call_v4"], "--seq narrows with --build")
})

/** An input with every character a JSON writer escapes, on several lines. */
const ESCAPED = {
  command: "git commit -m 'line one\nline two' \\\n  --flag", note: "tab\there \"quoted\" back\\slash 中文 \u0000 nul \ud83d\ude00",
  lines: ["a\nb", "c\r\nd"], nested: { deep: [1, { a: null }] },
}
/** The fixture with a session of many calls: one message per seq, three calls
 *  each, written by the part era on an odd seq and inline on an even one. */
async function bulk(t, { messages = 400, input = ESCAPED } = {}) {
  const { db } = await fixture(t)
  const { DatabaseSync } = await import("node:sqlite")
  const writer = new DatabaseSync(db)
  writer.exec("BEGIN")
  writer.prepare(`INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run("ses_bulk0006", null, null, "bulk", "Bulk", "/w", 0, 0, 0, 0, 0, 0, 1000, 500_000)
  const message = writer.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)`)
  const part = writer.prepare(`INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  const names = ["read", "write", "shell"]
  for (let seq = 0; seq < messages; seq++) {
    const id = `msg_z${seq}`, created = 100_000 + seq
    const call = (n) => tool(`call_z${seq}_${n}`, names[n], {
      status: "completed", input: { ...input, seq, n }, content: [{ type: "text", text: "out line 1\nout line 2" }],
    })
    if (seq % 2) {
      message.run(id, "ses_bulk0006", "assistant", seq, created, created + 5, JSON.stringify({ agent: "build", model: { id: "m", providerID: "p" }, time: { created }, content: [] }))
      for (let n = 0; n < 3; n++) part.run(id, "ses_bulk0006", n, "tool", `call_z${seq}_${n}`, created, created + 5, call(n))
    } else {
      message.run(id, "ses_bulk0006", "assistant", seq, created, created + 5, JSON.stringify({
        agent: "build", model: { id: "m2", providerID: "p" }, time: { created }, content: [0, 1, 2].map((n) => JSON.parse(call(n))),
      }))
    }
  }
  writer.exec("COMMIT")
  writer.close()
  return db
}

test("a table of more rows than a call takes arguments prints to its last row", async (t) => {
  // 132,000 rows, past the reach of a spread such as Math.max(...widths).
  const table = big(await bulk(t, { messages: 44_000, input: { path: "a.ts" } }), "calls", "ses_bulk0006", "--all")
  assert.deepEqual([table.status, table.err], [0, ""])
  const table_ = table.out.trimEnd().split("\n")
  assert.equal(table_.length, 132_000 + 1, "the head and every row")
  assert.match(table_[1], /^\s*0\s+0\s+read\s+completed/, "the first row, oldest first")
  assert.match(table_.at(-1), /^\s*43999\s+2\s+shell\s+completed/, "the last row")
})

/** The fixture's sweep as ocq prints it under the stopped clock: the rows of every session but the bulk one. */
const BASE = JSON.parse(readFileSync(new URL("fixtures/ocq-calls-all.json", import.meta.url), "utf8"))
/** What ocq printed for the fixture before its export streamed, byte for
 *  byte. A row that lost a field or reordered its keys fails here, where
 *  printing back what was parsed would pass it. UPDATE_GOLDEN=1 writes them
 *  again — for a change to the rows that is meant. */
const golden = (name, out) => {
  const file = new URL(`fixtures/${name}`, import.meta.url)
  if (process.env.UPDATE_GOLDEN) writeFileSync(file, out)
  else assert.equal(out, readFileSync(file, "utf8"), name)
}

test("calls --json prints what it printed before the export streamed, byte for byte", async (t) => {
  const { db } = await fixture(t)
  golden("ocq-calls-alpha0001.json", frozenBig(db, "calls", "ses_alpha0001", "--json", "--all").out)
  golden("ocq-calls-all.json", frozenBig(db, "calls", "all", "--json", "--all").out)
})

test("calls --json writes one pretty array byte for byte as JSON.stringify prints it, whatever a string holds and however many rows", async (t) => {
  const db = await bulk(t)
  for (const reference of ["ses_bulk0006", "all"]) {
    const { status, out } = frozenBig(db, "calls", reference, "--json", "--all")
    assert.equal(status, 0)
    const rows = JSON.parse(out)
    assert.equal(out, `${JSON.stringify(rows, null, 2)}\n`, `${reference}: the array as one JSON.stringify prints it, its rows indented alike`)
    if (reference === "all") {
      // The sweep is newest first, so the session added last comes first; the store as it was follows, unchanged.
      assert.deepEqual(rows.slice(0, 1200).map((row) => row.session), Array(1200).fill("ses_bulk0006"), "every call of the new session")
      assert.deepEqual(rows.slice(1200), BASE, "the rest of the store")
    } else assert.equal(rows.length, 1200, "every call")
  }
  const one = big(db, "calls", "ses_bulk0006", "--json", "--all").out
  assert.match(one, /"note": "tab\\there \\"quoted\\" back\\\\slash 中文 \\u0000 nul /, "an escaped character stays escaped, a newline never breaks a row")
  assert.equal(big(db, "calls", "ses_bulk0006", "--json", "--all", "--name", "nope").out, "[]\n", "nothing selected is an empty array")
})

test("calls --lines writes each row compact on its own line — the rows --json prints — and wins over --json and the table", async (t) => {
  const db = await bulk(t)
  const rows = JSON.parse(big(db, "calls", "ses_bulk0006", "--json", "--all").out)
  const lined = big(db, "calls", "ses_bulk0006", "--lines", "--all")
  assert.equal(lined.err, "")
  const each = lined.out.split("\n")
  assert.equal(each.pop(), "", "a newline ends every line, the last too")
  assert.deepEqual(each, rows.map((row) => JSON.stringify(row)), "the same rows, compact")
  assert.equal(big(db, "calls", "ses_bulk0006", "--lines", "--json", "--all").out, lined.out, "--lines takes precedence over --json")
  const sweptJson = frozenBig(db, "calls", "all", "--json", "--all").out
  const swept = frozenBig(db, "calls", "all", "--lines", "--all").out.split("\n")
  assert.equal(swept.length, 1200 + BASE.length + 1)
  assert.deepEqual(swept.slice(0, -1).map((line) => JSON.parse(line)), JSON.parse(sweptJson), "a sweep's lines are its array's rows")
  assert.equal(Object.keys(JSON.parse(swept[0]))[0], "session", "a sweep's row carries its session first")
  const latest = big(db, "calls", "ses_bulk0006", "--lines", "--limit", "2")
  assert.equal(latest.out, `${each.slice(-2).join("\n")}\n`, "--limit keeps the rows nearest the present")
  assert.match(latest.err, /^ocq: showing the latest 2 of 1200 — 1198 earlier hidden; pass --all or --limit N\n$/, "the notice stays on stderr, off the lines")
  assert.equal(big(db, "calls", "ses_bulk0006", "--lines", "--all", "--name", "nope").out, "", "nothing selected prints no line")
  assert.match(big(db, "calls", "ses_bulk0006", "--limit", "1").out, /^SEQ\s+ORD\s+NAME\s+STATUS/, "without --lines the table stands")
})

test("an export crosses a pipe whole and in order to a reader that takes its time, on a blocking stdout and on one made non-blocking; a reader that went away ends it quietly", async (t) => {
  const db = await bulk(t)
  const args = ["calls", "ses_bulk0006", "--json", "--all"]
  const reference = big(db, ...args).out
  assert.ok(reference.length > 4 * 64 * 1024, "past a pipe's buffer many times over")
  for (const nodeArgs of [[], ["--import", TOUCHED]]) {
    const got = await dribbled(db, nodeArgs, args)
    const pipe = nodeArgs.length ? "a non-blocking pipe" : "a blocking pipe"
    assert.deepEqual([got.status, got.err], [0, ""], `${pipe}: it ends well and says nothing`)
    assert.equal(got.out, reference, `${pipe}: whole and in order`)
  }
  const linesArgs = ["calls", "ses_bulk0006", "--lines", "--all"]
  const lined = await dribbled(db, ["--import", TOUCHED], linesArgs)
  assert.deepEqual([lined.status, lined.err], [0, ""])
  assert.equal(lined.out, big(db, ...linesArgs).out, "--lines over a non-blocking pipe")
  // The reader goes away once it has a chunk, as `| head` does.
  const cut = await dribbled(db, [], args, (stdout, chunks) => { stdout.once("data", (chunk) => { chunks.push(chunk); stdout.destroy() }) })
  assert.deepEqual([cut.status, cut.err], [0, ""], "a broken pipe ends the export without a word")
})

/** A session for `hits` on a fresh fixture, a fork of it and a fork of that fork. The root holds every
 *  kind of text in both storage eras; each fork copies the rows before it — the same time and data,
 *  another id — and adds a row of its own, which the deeper fork copies in turn. A fourth session,
 *  nothing forked from, holds the root's first message word for word at the same instant. */
async function hitStore(t) {
  const { db: path } = await fixture(t)
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(path)
  const session = db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
  const message = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)")
  const part = db.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
  session.run("ses_hit0006", null, null, "hit-six", "Hit six", "/w", 0, 0, 0, 0, 0, 0, 1000, 6000)
  session.run("ses_hitf0007", null, "ses_hit0006", "hit-fork", "Hit fork", "/w", 0, 0, 0, 0, 0, 0, 5000, 5000)
  session.run("ses_hitg0008", null, "ses_hitf0007", "hit-fork-fork", "Hit fork of fork", "/w", 0, 0, 0, 0, 0, 0, 6000, 6000)
  session.run("ses_hitx0009", null, null, "hit-nine", "Hit nine", "/w", 0, 0, 0, 0, 0, 0, 1000, 1000)
  const row = (id, sessionID, type, seq, created, data) => message.run(id, sessionID, type, seq, created, created, JSON.stringify(data))
  const user = (id, sessionID, seq, text, created) => row(id, sessionID, "user", seq, created, { text, time: { created } })
  const inline = (id, sessionID, seq, created, content) => row(id, sessionID, "assistant", seq, created, { agent: "build", time: { created }, content })
  const current = (id, sessionID, seq, created, ...parts) => {
    row(`${id}m`, sessionID, "assistant", seq, created, { agent: "build", time: { created }, content: [] })
    parts.forEach((data, ordinal) => part.run(`${id}m`, sessionID, ordinal, data.type, data.id ?? null, created, created, JSON.stringify(data)))
  }
  // A phrase in every kind of text, in both eras and both cases, across a line break, beside emoji
  // that straddle the edges of an excerpt.
  user("msg_h0", "ses_hit0006", 0, "Did I make a mistake here?", 1000)
  inline("msg_h1", "ses_hit0006", 1, 2000, [
    { type: "text", text: "A MISTAKE,\nindeed it was my\n   mistake here." },
    { type: "reasoning", text: "Let me think about the mistake." },
  ])
  current("msg_h2", "ses_hit0006", 2, 3000,
    { type: "text", text: "No mistake at all. 😀 A big surprise! 😀" },
    { type: "reasoning", text: "The user fears a mistake; so be it." },
    JSON.parse(tool("call_h1", "grep", { status: "completed", content: [{ type: "text", text: "a mistake in a tool's output is no hit" }] })))
  user("msg_h3", "ses_hit0006", 3, "ok (a.b) not axb", 4000)
  user("msg_h4", "ses_hit0006", 4, { note: "a mistake in an object" }, 4100)
  current("msg_h5", "ses_hit0006", 5, 4200, { type: "text", text: 12 }, { type: "text", synthetic: "a mistake with no text" })
  user("msg_hx0", "ses_hitx0009", 0, "Did I make a mistake here?", 1000)
  const copy = (from, to, upto) => {
    db.prepare("INSERT INTO session_message SELECT ? || id, ?, type, seq, time_created, time_updated, data FROM session_message WHERE session_id = ? AND seq <= ?")
      .run(`${to}-`, to, from, upto)
    db.prepare(`INSERT INTO session_part SELECT ? || message_id, ?, ordinal, type, call_id, time_created, time_updated, data FROM session_part
      WHERE session_id = ? AND message_id IN (SELECT id FROM session_message WHERE session_id = ? AND seq <= ?)`).run(`${to}-`, to, from, from, upto)
  }
  copy("ses_hit0006", "ses_hitf0007", 2)
  user("msg_hf3", "ses_hitf0007", 3, "another mistake, mine alone", 5000)
  copy("ses_hitf0007", "ses_hitg0008", 3)
  user("msg_hg4", "ses_hitg0008", 4, "one more mistake, from the fork of the fork", 6000)
  db.close()
  return path
}

test("hits find phrases in every kind of text across both eras, one row per phrase and part: without regard to case, across a line break, literally, each occurrence in the excerpt marked", async (t) => {
  const db = await hitStore(t)
  assert.deepEqual(json(db, "hits", "ses_hit0006", "--find", "mistake", "--find", "surprise"), [
    { seq: 0, ordinal: null, kind: "user", word: "mistake", matches: 1, context: "Did I make a »mistake« here?", created: 1000 },
    { seq: 1, ordinal: 0, kind: "text", word: "mistake", matches: 2, context: "A »MISTAKE«, indeed it was my »mistake« here.", created: 2000 },
    { seq: 1, ordinal: 1, kind: "reasoning", word: "mistake", matches: 1, context: "Let me think about the »mistake«.", created: 2000 },
    { seq: 2, ordinal: 0, kind: "text", word: "mistake", matches: 1, context: "No »mistake« at all. 😀 A big surprise! 😀", created: 3000 },
    { seq: 2, ordinal: 0, kind: "text", word: "surprise", matches: 1, context: "No mistake at all. 😀 A big »surprise«! 😀", created: 3000 },
    { seq: 2, ordinal: 1, kind: "reasoning", word: "mistake", matches: 1, context: "The user fears a »mistake«; so be it.", created: 3000 },
  ], "a tool's output, an object and a number are no text")
  // Two spellings that differ in case alone are one phrase, by its first spelling.
  const same = json(db, "hits", "ses_hit0006", "--find", "MISTAKE", "--find", "mistake")
  assert.deepEqual([...new Set(same.map((hit) => hit.word))], ["MISTAKE"])
  assert.equal(same.length, 5)
  // A run of whitespace in a phrase matches any run of whitespace; its characters are read literally.
  assert.deepEqual(json(db, "hits", "ses_hit0006", "--find", "mistake,   indeed"), [
    { seq: 1, ordinal: 0, kind: "text", word: "mistake,   indeed", matches: 1, context: "A »MISTAKE, indeed« it was my mistake here.", created: 2000 },
  ])
  assert.deepEqual(json(db, "hits", "ses_hit0006", "--find", "(a.b)").map((hit) => [hit.seq, hit.matches]), [[3, 1]], "axb is no (a.b)")
  assert.deepEqual(json(db, "hits", "ses_hit0006", "--find", "nothing here"), [])
  assert.deepEqual(json(db, "hits", "ses_hit0006", "--find=surprise").map((hit) => hit.seq), [2], "--find=TEXT reads as --find TEXT")
  assert.deepEqual(own(db, "ses_hit0006", "hits", "--find", "surprise", "--json").out, run(db, "hits", "ses_hit0006", "--find", "surprise", "--json").out)
})

test("hits cut the text around a match at --around characters, never inside a surrogate pair", async (t) => {
  const db = await hitStore(t)
  const context = (around) => json(db, "hits", "ses_hit0006", "--find", "surprise", "--around", String(around))[0].context
  assert.equal(context(8), "…😀 A big »surprise«! 😀", "an edge inside the emoji before the match moves out of it")
  assert.equal(context(3), "…ig »surprise«! 😀", "so does an edge inside the emoji after it")
  assert.equal(context(2), "…g »surprise«!…")
  assert.equal(context(0), "…»surprise«…")
  const table = lines(run(db, "hits", "ses_hit0006", "--find", "surprise", "--around", "0").out)
  assert.deepEqual(table.map(cells), [["SEQ", "ORD", "IN", "WORD", "MATCHES", "CONTEXT"], ["2", "0", "text", "surprise", "1", "…»surprise«…"]])
  assert.deepEqual(lines(run(db, "hits", "ses_hit0006", "--find", "nothing here").out).map(cells), [["SEQ", "ORD", "IN", "WORD", "MATCHES", "CONTEXT"]], "a table of no rows is its head")
})

test("hits --in keeps the kinds named, reading only the statements they need", async (t) => {
  const db = await hitStore(t)
  const places = (...args) => json(db, "hits", "ses_hit0006", ...args).map((hit) => [hit.seq, hit.ordinal, hit.kind])
  assert.deepEqual(places("--find", "mistake", "--in", "user,text"), [[0, null, "user"], [1, 0, "text"], [2, 0, "text"]])
  assert.deepEqual(places("--find", "mistake", "--in", "reasoning"), [[1, 1, "reasoning"], [2, 1, "reasoning"]])
  assert.deepEqual(places("--find", "surprise", "--in", "user"), [])
})

test("hits --count gives, per phrase, the rows holding it by kind, the rows and the occurrences; --seq and --limit narrow one session's rows", async (t) => {
  const db = await hitStore(t)
  const counted = (...args) => json(db, "hits", "ses_hit0006", "--find", "mistake", "--find", "surprise", "--count", ...args)
  assert.deepEqual(counted(), [
    { word: "mistake", user: 1, text: 2, reasoning: 2, rows: 5, matches: 6 },
    { word: "surprise", user: 0, text: 1, reasoning: 0, rows: 1, matches: 1 },
  ], "a part holding a phrase twice is one row and two occurrences")
  assert.deepEqual(counted("--in", "user,text"), [
    { word: "mistake", user: 1, text: 2, reasoning: 0, rows: 3, matches: 4 },
    { word: "surprise", user: 0, text: 1, reasoning: 0, rows: 1, matches: 1 },
  ])
  assert.deepEqual(lines(run(db, "hits", "ses_hit0006", "--find", "mistake", "--find", "surprise", "--count").out).map(cells), [
    ["WORD", "USER", "TEXT", "REASONING", "ROWS", "MATCHES"], ["mistake", "1", "2", "2", "5", "6"], ["surprise", "0", "1", "0", "1", "1"],
  ])
  assert.deepEqual(run(db, "hits", "ses_hit0006", "--find", "mistake", "--count", "--lines").out.trim().split("\n").map((line) => JSON.parse(line)),
    [{ word: "mistake", user: 1, text: 2, reasoning: 2, rows: 5, matches: 6 }])
  const seqs = (...args) => json(db, "hits", "ses_hit0006", "--find", "mistake", ...args).map((hit) => hit.seq)
  assert.deepEqual(seqs("--seq", ":1"), [0, 1, 1])
  assert.deepEqual(seqs("--seq", "2:"), [2, 2])
  assert.deepEqual(JSON.parse(run(db, "hits", "ses_hit0006", "--find", "mistake", "--seq", "1:2", "--limit", "1", "--json").out).map((hit) => [hit.seq, hit.ordinal]), [[2, 1]], "a window keeps the latest row inside it")
  const latest = run(db, "hits", "ses_hit0006", "--find", "mistake", "--limit", "2", "--json")
  assert.match(latest.err, /showing the latest 2 of 5 — 3 earlier hidden/)
  assert.deepEqual(JSON.parse(latest.out).map((hit) => [hit.seq, hit.ordinal]), [[2, 0], [2, 1]])
})

test("hits all sweeps every session newest first and lists a row a fork repeats once; --lines wins over --json", async (t) => {
  const db = await hitStore(t)
  assert.deepEqual(json(db, "hits", "all", "--find", "mistake").map((hit) => [hit.session, hit.seq, hit.ordinal]), [
    ["ses_hitg0008", 4, null], ["ses_hitf0007", 3, null],
    ["ses_hit0006", 2, 1], ["ses_hit0006", 2, 0], ["ses_hit0006", 1, 1], ["ses_hit0006", 1, 0],
    ["ses_hit0006", 0, null], ["ses_hitx0009", 0, null],
  ], "each fork's own row stands, the copies it made of earlier sessions are dropped, and a session nothing forked from keeps its like")
  assert.equal(json(db, "hits", "ses_hitg0008", "--find", "mistake").length, 7, "one session's rows are listed as they are, copies included")
  assert.equal(json(db, "hits", "ses_hitf0007", "--find", "mistake").length, 6)
  assert.deepEqual(json(db, "hits", "all", "--find", "mistake", "--count"), [{ word: "mistake", user: 4, text: 2, reasoning: 2, rows: 8, matches: 9 }])
  const listing = frozen(db, "hits", "all", "--find", "mistake", "--limit", "2")
  assert.match(listing.err, /showing 2 of 8 — pass --all or --limit N/)
  assert.deepEqual(lines(listing.out).map(cells), [
    ["SESSION", "SEQ", "ORD", "IN", "WORD", "MATCHES", "CONTEXT", "TIME"],
    ["ses_hitg0008", "4", "-", "user", "mistake", "1", "one more »mistake«, from the fork of the fork", "4s"],
    ["ses_hitf0007", "3", "-", "user", "mistake", "1", "another »mistake«, mine alone", "5s"],
  ])
  const out = run(db, "hits", "ses_hit0006", "--find", "surprise", "--lines", "--json").out
  assert.deepEqual(out.trim().split("\n").map((line) => JSON.parse(line)), [
    { seq: 2, ordinal: 0, kind: "text", word: "surprise", matches: 1, context: "No mistake at all. 😀 A big »surprise«! 😀", created: 3000 },
  ])
  const first = run(db, "hits", "all", "--find", "surprise", "--lines", "--limit", "1")
  assert.deepEqual([first.status, first.err], [0, ""], "a sweep with one row to show")
  assert.equal(Object.keys(JSON.parse(first.out)).at(0), "session")
  assert.equal(Object.keys(JSON.parse(run(db, "hits", "all", "--find", "surprise", "--json", "--limit", "1").out)[0]).at(0), "session")
  // A store without a fork is read in one statement.
  const { db: plain } = await fixture(t)
  assert.deepEqual(json(plain, "hits", "all", "--find", "hello"), [
    { session: "ses_alpha0001", seq: 0, ordinal: null, kind: "user", word: "hello", matches: 1, context: "»hello« world", created: 1000 },
  ])
})

test("hits refuses what it cannot read, naming what it needs", async (t) => {
  const db = await hitStore(t)
  for (const [args, message] of [
    [["hits", "ses_hit0006"], /needs a phrase/],
    [["hits", "ses_hit0006", "--find", ""], /--find expects a phrase that is not blank/],
    [["hits", "ses_hit0006", "--find", " \t "], /not blank/],
    [["hits", "ses_hit0006", "--find"], /--find needs a value/],
    [["hits", "all", "--find", "x", "--seq", "1"], /--seq numbers one session's rows/],
    [["hits", "ses_hit0006", "--find", "x", "--in", "user,bogus"], /--in expects user, text or reasoning, got "bogus"/],
    [["hits", "ses_hit0006", "--find", "x", "--in", ","], /--in expects a comma-separated list/],
    [["hits", "ses_hit0006", "--find", "x", "--count", "--limit", "5"], /--limit is refused here/],
    [["hits", "ses_hit0006", "ses_hitf0007", "--find", "x"], /hits takes at most one session reference/],
    [["hits", "ses_hit0006", "--find", "x", "--around", "-1"], /--around expects a non-negative integer/],
    [["hits", "ses_hit0006", "--find", "x", "--count=1"], /--count takes no value/],
    [["hits", "ses_hit0006", "--grep", "x"], /--grep is not valid for hits/],
    [["calls", "ses_hit0006", "--find", "x"], /--find is not valid for calls/],
    [["messages", "ses_hit0006", "--around", "3"], /--around is not valid for messages/],
    [["census", "--count"], /--count is not valid for census/],
    [["hits", "ses_hit0006", "--find", "x", "--around", ""], /--around expects a non-negative integer, got ""/],
    [["hits", "ses_hit0006", "--find", "x", "--seq", ""], /--seq expects A, A:B, :B or A:, got ""/],
  ]) {
    const outcome = run(db, ...args)
    assert.equal(outcome.status, 1, args.join(" "))
    assert.match(outcome.err, message, args.join(" "))
    assert.equal(outcome.out, "", "nothing is printed of a refused read")
  }
})

test("hits keeps the first of two phrases that differ in whitespace alone, as of two that differ in case", async (t) => {
  const db = await hitStore(t)
  assert.deepEqual(json(db, "hits", "ses_hit0006", "--find", "mistake  here", "--find", "MISTAKE\there").map((hit) => [hit.word, hit.seq]), [["mistake  here", 0], ["mistake  here", 1]], "one phrase, its rows once")
  assert.deepEqual(json(db, "hits", "ses_hit0006", "--find", "mistake  here", "--find", "MISTAKE\there", "--count"), [{ word: "mistake  here", user: 1, text: 1, reasoning: 0, rows: 2, matches: 2 }])
})

test("a table cell carries no control character as itself; the JSON view keeps it", async (t) => {
  const db = await hitStore(t)
  const { DatabaseSync } = await import("node:sqlite")
  const store = new DatabaseSync(db)
  store.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("ses_hitc000a", null, null, "hit-controls", "Hit controls", "/w", 0, 0, 0, 0, 0, 0, 1000, 1000)
  const text = "an\x1b[31m alarm\x07here, then\x9ban alarm again"
  store.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run("msg_hc0", "ses_hitc000a", "user", 0, 1000, 1000, JSON.stringify({ text, time: { created: 1000 } }))
  store.close()
  const table = run(db, "hits", "ses_hitc000a", "--find", "alarm").out
  // Every control character but the line's own end.
  assert.doesNotMatch(table, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/, "no escape sequence, BEL or C1 byte reaches the terminal")
  assert.deepEqual(lines(table).map(cells), [
    ["SEQ", "ORD", "IN", "WORD", "MATCHES", "CONTEXT"],
    ["0", "-", "user", "alarm", "2", "an [31m »alarm« here, then an »alarm« again"],
  ], "each run of them is one space")
  assert.equal(json(db, "hits", "ses_hitc000a", "--find", "alarm")[0].context, "an\x1b[31m »alarm«\x07here, then\x9ban »alarm« again")
})

test("hits all reads a store whose only forks form a cycle", async (t) => {
  const { db } = await fixture(t)
  const { DatabaseSync } = await import("node:sqlite")
  const store = new DatabaseSync(db)
  const session = store.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
  // Each forked from the other: a malformed relation, which reads as two forks of one level.
  session.run("ses_cyc00001", null, "ses_cyc00002", "cycle-one", "Cycle one", "/w", 0, 0, 0, 0, 0, 0, 1000, 1000)
  session.run("ses_cyc00002", null, "ses_cyc00001", "cycle-two", "Cycle two", "/w", 0, 0, 0, 0, 0, 0, 1000, 1000)
  for (const id of ["ses_cyc00001", "ses_cyc00002"]) {
    store.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run(`msg_${id}`, id, "user", 0, 1000, 1000, JSON.stringify({ text: "a cycleword", time: { created: 1000 } }))
  }
  store.close()
  const found = run(db, "hits", "all", "--find", "cycleword", "--json", "--all")
  assert.equal(found.status, 0, found.err)
  assert.deepEqual(JSON.parse(found.out).map((hit) => [hit.session, hit.seq]), [["ses_cyc00001", 0]], "the row stands once, by the session read first")
})

test("cuts name who authored every compaction row", async (t) => {
  const { db } = await fixture(t)
  const table = lines(run(db, "cuts", "cut-four", "--all").out)
  assert.match(table[0], /^SEQ\s+AUTHOR\s+STATUS\s+MODEL\s+EST\s+FLAGS\s+SUMMARY\s+BEFORE\s+TIME$/)
  // The CJK summary sets its column's width; the rows around it line up by display width.
  assert.deepEqual(table.slice(1).map((line) => cells(line).slice(0, 4)), [
    ["10", "legacy", "completed", "m#v"], ["15", "native", "completed", "m#v"], ["20", "compactor", "completed", "gen#1"], ["30", "main", "completed", "m#v"],
  ])
  // Nothing but cuts in the session: unread, as no user message and no
  // tool-calling turn follows any, and each window holds only other cuts.
  assert.deepEqual(table.slice(1).map((line) => cells(line).slice(5, 6)), [["unread"], ["unread"], ["unread"], ["unread"]])
  assert.deepEqual(table.slice(1).map((line) => cells(line).slice(6)), [
    ["标题: 旧摘要和搜索线索", "-", "1970-01-01"], ["native summary", "compaction", "1970-01-01"],
    ["compactor summary", "compaction compaction", "1970-01-01"], ["main summary", "compaction compaction compaction", "1970-01-01"],
  ])
  const cuts = (...args) => json(db, "cuts", "cut-four", ...args)
  assert.deepEqual(cuts().map((cut) => [cut.session, cut.seq, cut.author, cut.model, cut.generator, cut.preview, cut.status]), [
    ["ses_cut0004", 10, "legacy", "m#v", null, "标题: 旧摘要和搜索线索", "completed"],
    ["ses_cut0004", 15, "native", "m#v", null, "native summary", "completed"],
    ["ses_cut0004", 20, "compactor", "gen#1", "gen#1", "compactor summary", "completed"],
    ["ses_cut0004", 30, "main", "m#v", null, "main summary", "completed"],
  ], "a row without the author marker is an older build's; the generator names the stateless model")
  assert.deepEqual(cuts().map((cut) => [cut.sub, cut.unread, cut.before, cut.after]), [
    [false, true, "", "compaction"], [false, true, "compaction", "compaction"],
    [false, true, "compaction compaction", "compaction"], [false, true, "compaction compaction compaction", ""],
  ], "a main session's cuts: no subagent flag; the windows are the cuts around each, after ending at the one that replaced it")
  assert.deepEqual(cuts().map((cut) => [cut.seq, cut.estTokens > 0, cut.created]), [[10, true, 10_000], [15, true, 15_000], [20, true, 20_000], [30, true, 30_000]])
  assert.deepEqual(cuts("--author", "main,legacy").map((cut) => cut.author), ["legacy", "main"])
  assert.deepEqual(cuts("--seq", "15:20").map((cut) => cut.seq), [15, 20])
  assert.deepEqual(JSON.parse(run(db, "cuts", "cut-four", "--json", "--limit", "1").out).map((cut) => cut.seq), [30], "a session's cuts read oldest first, so the limit keeps the latest")
  assert.match(run(db, "cuts", "cut-four", "--author", "model").err, /--author expects main, compactor, legacy, native or unknown/)
  assert.match(run(db, "cuts", "cut-four", "--type", "user").err, /--type is not valid for cuts/)
  assert.deepEqual(json(db, "cuts", "empty"), [])
  // Every session, newest first; a row from before the plugin is native too.
  assert.deepEqual(json(db, "cuts", "all").map((cut) => [cut.session, cut.seq, cut.author, cut.status]), [
    ["ses_cut0004", 30, "main", "completed"], ["ses_cut0004", 20, "compactor", "completed"], ["ses_cut0004", 15, "native", "completed"],
    ["ses_cut0004", 10, "legacy", "completed"], ["ses_alpha0002", 1, "native", "completed"], ["ses_alpha0001", 2, "native", "?"],
    ...[22, 19, 18, 16, 6, 4, 2].map((seq) => ["ses_sub0005", seq, seq === 4 ? "main" : "native", "completed"]),
  ])
  assert.match(lines(run(db, "cuts", "all", "--all").out)[0], /^SESSION\s+SEQ\s+AUTHOR\s+STATUS\s+MODEL\s+EST\s+FLAGS\s+SUMMARY\s+BEFORE\s+TIME$/)
  assert.deepEqual(JSON.parse(own(db, "ses_alpha0002", "cuts", "--json", "--all").out).map((cut) => cut.seq), [1], "the own session, when no reference is given")
})

test("cuts name an author this ocq does not know unknown, never an older build's, and carry the build that wrote a row", async (t) => {
  const { db } = await fixture(t)
  // No build before this one recorded an author beyond main and compactor, and an older one recorded none:
  // an author beyond both is a newer nextdcp build's.
  const { DatabaseSync } = await import("node:sqlite")
  const writer = new DatabaseSync(db)
  writer.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)`).run("msg_n8", "ses_cut0004", "compaction", 40, 40_000, 40_000,
    JSON.stringify({ status: "completed", summary: "newer summary", model: { id: "m", providerID: "p" }, time: { created: 40_000 },
      metadata: { nextdcp: { version: 2, author: "planner", build: "9.9.0" } } }))
  // A build this ocq does not know that left no author is unknown too: no build before 0.35.0 wrote one.
  writer.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)`).run("msg_n9", "ses_cut0004", "compaction", 45, 45_000, 45_000,
    JSON.stringify({ status: "completed", summary: "newer still", model: { id: "m", providerID: "p" }, time: { created: 45_000 },
      metadata: { nextdcp: { version: 2, build: "9.9.9" } } }))
  writer.close()
  const authors = (...args) => json(db, "cuts", "cut-four", ...args).map((cut) => [cut.seq, cut.author])
  assert.deepEqual(authors(), [[10, "legacy"], [15, "native"], [20, "compactor"], [30, "main"], [40, "unknown"], [45, "unknown"]])
  assert.deepEqual(authors("--author", "unknown"), [[40, "unknown"], [45, "unknown"]], "listed on their own")
  assert.deepEqual(authors("--author", "legacy"), [[10, "legacy"]], "an older build's row, which recorded neither an author nor a build, alone")
  assert.deepEqual(json(db, "cuts", "cut-four", "--all").map((cut) => [cut.seq, cut.build]),
    [[10, null], [15, null], [20, null], [30, null], [40, "9.9.0"], [45, "9.9.9"]], "the JSON names the build that wrote a row: none before 0.35.0, none for a native cut")
})

test("cuts flag a subagent's cuts and those no later row read, with the rows around them", async (t) => {
  const { db } = await fixture(t)
  // FLAGS: sub for a subagent's session; unread when no user message and no
  // tool-calling turn came after the cut before a later cut replaced it.
  // BEFORE fits 40 characters: whole rows go from the farthest end until they
  // fit; a single row too long by itself is cut.
  assert.deepEqual(lines(run(db, "cuts", "sub-five", "--all").out).slice(1).map((line) => { const row = cells(line); return [row[0], row[5], row[7]] }), [
    ["2", "sub", "user assistant[grep,glob,write+1]"],
    ["4", "sub,unread", "compaction assistant[write,write,write]"],
    ["6", "sub,unread", "compaction assistant"],
    ["16", "sub", "system idle synthetic system"],
    ["18", "sub,unread", "synthetic system compaction user"],
    ["19", "sub", "system compaction user compaction"],
    ["22", "sub,unread", "assistant[a_very_long_tool_name_for_the…"],
  ])
  // The JSON carries the whole window: four rows before; after, the rows up to
  // and including the first that read the cut or replaced it — four shown, the rest counted.
  assert.deepEqual(json(db, "cuts", "sub-five").map((cut) => [cut.seq, cut.sub, cut.unread, cut.before, cut.after]), [
    [2, true, false, "user assistant[grep,glob,write+1]", "assistant[write,write,write]"],
    [4, true, true, "user assistant[grep,glob,write+1] compaction assistant[write,write,write]", "assistant compaction"],
    [6, true, true, "compaction assistant[write,write,write] compaction assistant", "idle synthetic system idle +6"],
    [16, true, false, "system idle synthetic system", "user"],
    [18, true, true, "synthetic system compaction user", "compaction"],
    [19, true, false, "system compaction user compaction", "assistant[bash]"],
    [22, true, true, "compaction compaction assistant[bash] assistant[a_very_long_tool_name_for_the_clip_path]", ""],
  ])
  const seqs = (...args) => json(db, "cuts", ...args).map((cut) => cut.seq)
  assert.deepEqual(seqs("sub-five", "--unread"), [4, 6, 18, 22], "--unread keeps the cuts no later row read")
  assert.deepEqual(seqs("sub-five", "--unread", "--seq", "16:19"), [18], "with a seq range")
  assert.deepEqual(seqs("sub-five", "--unread", "--author", "main"), [4], "with an author")
  assert.deepEqual(seqs("cut-four", "--unread"), [10, 15, 20, 30], "each cut of a session of cuts alone was superseded or is the last")
  assert.equal(seqs("all", "--unread").length, 9, "across every session")
  // A main session's cut that a later row read carries neither flag.
  assert.deepEqual(cells(lines(run(db, "cuts", "alpha-two", "--all").out)[1]).slice(5, 8), ["-", "fallback summary", "assistant[shell]"])
  assert.deepEqual(json(db, "cuts", "alpha-two").map((cut) => [cut.sub, cut.unread, cut.after]), [[false, false, "user"]])
})

test("state reads the checkpoint chain, the latest working state and every warning", async (t) => {
  const { db } = await fixture(t)
  const state = run(db, "state", "cut-four")
  assert.equal(state.status, 0)
  assert.deepEqual(state.out.trimEnd().split("\n"), [
    "ses_cut0004  checkpoint msg_k3 (#30)  episode E3 main  chain 3",
    "objective: Ship 0.24.0",
    "reply language: Français",
    "constraints (3):", "  - Make it perfect, KISS.", "  - Keep the change small and simple.", "      user: Keep the diff minimal, KISS.", "  - Ship 0.24.0 with every test green.",
    "state (1):", "  - src/cli.ts: cuts and state done",
    "next (1):", "  - Implement the language anchor in src/working.ts",
    "references (1): E1: design decisions",
    "note: dropped at the cut: constraint \"Make sure\" (not a quote from a user message)",
    "warnings (2, latest 1970-01-01T00:00:50Z):",
    "  - Cannot produce a handoff with gen#1; using the main model.",
    "  - Working state exceeded its budget (2500 > 2000 estimated tokens); accepted the shortest valid handoff.",
  ])
  // A cut that fell back to native leaves a row but no record; warnings outlive it.
  assert.equal(run(db, "state", "alpha-two").out,
    "ses_alpha0002  checkpoint msg_c1 (#1) without a nextdcp record\nwarnings (1, latest 1970-01-01T00:00:08Z):\n  - Working-state compaction failed; using native OpenCode compaction.\n")
  assert.equal(run(db, "state", "beta").out,
    "ses_beta0002  no completed compaction\nwarnings (1, latest 1970-01-01T00:00:04Z):\n  - only warnings, no checkpoint ever committed\n")
  assert.match(run(db, "state", "empty").err, /no nextdcp records for ses_empty0003/)
  assert.deepEqual(JSON.parse(run(db, "state", "cut-four", "--json").out).map((entry) => [entry.session, entry.head, entry.chain, entry.checkpoints.map((at) => [at.id, at.seq]), entry.warnings.length]), [
    ["ses_cut0004", { id: "msg_k3", seq: 30 }, 3, [["msg_k3", 30]], 2],
  ])
  // Every session with records or warnings, most recently updated first; --limit bounds it.
  assert.deepEqual(json(db, "state", "all").map((entry) => [entry.session, entry.chain, entry.warnings.length]), [
    ["ses_cut0004", 3, 2], ["ses_alpha0002", 0, 1], ["ses_beta0002", 0, 1],
  ])
  const limited = run(db, "state", "all", "--limit", "2")
  assert.match(limited.err, /showing 2 of 3/)
  assert.deepEqual(limited.out.split("\n").filter((line) => /^ses_/.test(line)), ["ses_cut0004  checkpoint msg_k3 (#30)  episode E3 main  chain 3", "ses_alpha0002  checkpoint msg_c1 (#1) without a nextdcp record"])
  // One session's chain, once --limit N or --all opens it: the latest N records, oldest first, each numbered by
  // its place — past the native cut between k1 and k2, which left no record to inherit from — and the warnings once.
  const history = run(db, "state", "cut-four", "--all")
  assert.deepEqual(history.out.split("\n").filter((line) => /^ses_|^warnings/.test(line)), [
    "ses_cut0004  checkpoint msg_k1 (#10)  episode E1  chain 1 of 3",
    "ses_cut0004  checkpoint msg_k2 (#20)  episode E2 compactor  chain 2 of 3",
    "ses_cut0004  checkpoint msg_k3 (#30)  episode E3 main  chain 3 of 3",
    "warnings (2, latest 1970-01-01T00:00:50Z):",
  ])
  assert.match(history.out, /^constraints \(1\):\n  - keep it simple\nsummary: Title: First\n/m, "an older record without a working state shows its rules and summary")
  const latestTwo = run(db, "state", "cut-four", "--limit", "2")
  assert.match(latestTwo.err, /showing the latest 2 of 3 — 1 earlier hidden/)
  assert.deepEqual(latestTwo.out.split("\n").filter((line) => /^ses_/.test(line)), [
    "ses_cut0004  checkpoint msg_k2 (#20)  episode E2 compactor  chain 2 of 3",
    "ses_cut0004  checkpoint msg_k3 (#30)  episode E3 main  chain 3 of 3",
  ])
  assert.deepEqual(JSON.parse(run(db, "state", "cut-four", "--all", "--json").out)[0].checkpoints.map((at) => [at.id, at.seq, at.record.working?.objective]), [
    ["msg_k1", 10, undefined], ["msg_k2", 20, "Write the defect specs"], ["msg_k3", 30, "Ship 0.24.0"],
  ], "the JSON carries every checkpoint's stored record")
  assert.match(run(db, "state", "cut-four", "--seq", "1").err, /--seq is not valid for state/)
  assert.deepEqual(JSON.parse(own(db, "ses_beta0002", "state", "--json").out).map((entry) => entry.head), [null], "the own session, when no reference is given")
})

test("state names what its own build cannot show — a stored field it does not know, an entry of a shape it does not read — instead of printing a state that silently lacks it", async (t) => {
  const { db } = await fixture(t)
  // A record as another nextdcp version stored it: a top-level key this build
  // dropped long ago, a working field it has never known, and entries reshaped.
  const { DatabaseSync } = await import("node:sqlite")
  const writer = new DatabaseSync(db)
  writer.prepare(`INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run("ses_new0006", null, null, "new-six", "New six", "/w", 0, 0, 0, 0, 0, 0, 1000, 7000)
  writer.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)`).run("msg_n7", "ses_new0006", "compaction", 7, 7000, 7000,
    JSON.stringify({ status: "completed", summary: "new summary", time: { created: 7000 }, metadata: { nextdcp: { version: 2, author: "main" } } }))
  writer.prepare(`INSERT INTO kv VALUES (?, ?, ?, ?)`).run("plugin:006e006500780074006400630070:sessions/ses_new0006/checkpoints/msg_n7", JSON.stringify(JSON.stringify({
    id: "msg_n7", parent: null, episode: { id: "E9", summary: "Title: New", rowIDs: [] }, author: "main", merges: [],
    working: { objective: "Ship", replyLanguage: 7, risks: ["a field this build has never known"],
      lanes: [{ lane: "Ship", status: "done", evidence: "tagged" }, { title: "a lane without a name this build reads" }],
      state: ["src/a.ts: done", { step: "an entry of a shape this build does not read" }], next: [], references: [] },
  })), 7000, 7000)
  // A chain whose first record outlived its compaction row: still shown, without a place in the transcript.
  writer.prepare(`INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run("ses_gone0007", null, null, "gone-seven", "Gone seven", "/w", 0, 0, 0, 0, 0, 0, 1000, 8000)
  writer.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)`).run("msg_g8", "ses_gone0007", "compaction", 8, 8000, 8000,
    JSON.stringify({ status: "completed", summary: "summary", time: { created: 8000 }, metadata: { nextdcp: { version: 2, author: "main" } } }))
  for (const [id, parent, episode] of [["msg_g0", null, "E1"], ["msg_g8", "msg_g0", "E2"]]) {
    writer.prepare(`INSERT INTO kv VALUES (?, ?, ?, ?)`).run(`plugin:006e006500780074006400630070:sessions/ses_gone0007/checkpoints/${id}`,
      JSON.stringify(JSON.stringify({ id, parent, episode: { id: episode, summary: `Title: ${episode}`, rowIDs: [] }, author: "main" })), 8000, 8000)
  }
  // A working state stored as something else than an object: nothing of it can be shown.
  writer.prepare(`INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run("ses_bad00008", null, null, "bad-eight", "Bad eight", "/w", 0, 0, 0, 0, 0, 0, 1000, 9000)
  writer.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)`).run("msg_b9", "ses_bad00008", "compaction", 9, 9000, 9000,
    JSON.stringify({ status: "completed", summary: "bad summary", time: { created: 9000 }, metadata: { nextdcp: { version: 2, author: "main", build: "0.35.0" } } }))
  writer.prepare(`INSERT INTO kv VALUES (?, ?, ?, ?)`).run("plugin:006e006500780074006400630070:sessions/ses_bad00008/checkpoints/msg_b9", JSON.stringify(JSON.stringify({
    id: "msg_b9", parent: null, episode: { id: "E10", summary: "Title: Bad", rowIDs: [] }, author: "main", build: "0.35.0", working: "a string where an object belongs",
  })), 9000, 9000)
  writer.close()
  assert.deepEqual(run(db, "state", "gone-seven", "--all").out.split("\n").filter((line) => /^ses_/.test(line)), [
    "ses_gone0007  checkpoint msg_g0  episode E1 main  chain 1 of 2",
    "ses_gone0007  checkpoint msg_g8 (#8)  episode E2 main  chain 2 of 2",
  ], "a record whose compaction row is gone keeps its place on the chain")
  const state = run(db, "state", "new-six")
  assert.equal(state.status, 0, "a record from another version is a fact to report, not a failure")
  assert.deepEqual(state.out.trimEnd().split("\n"), [
    "ses_new0006  checkpoint msg_n7 (#7)  episode E9 main  chain 1",
    "objective: Ship",
    "lanes (1):", "  - done: Ship — evidence: tagged",
    "state (1):", "  - src/a.ts: done",
    "unknown fields (2): record.merges, risks — stored by a writer this build does not know (a newer nextdcp or another tool); not shown here",
    "not shown (3), of a shape this build does not read: replyLanguage 1, lanes 1, state 1 — stored by a writer this build does not know (a newer nextdcp or another tool)",
    "warnings: none",
  ], "the notices say what the check shows — the shape, not a writer it cannot name — and no repair that may change nothing")
  assert.deepEqual(JSON.parse(run(db, "state", "new-six", "--json").out).flatMap((entry) => entry.checkpoints).map((at) => [at.record.merges, at.record.working.risks, at.record.working.state]),
    [[[], ["a field this build has never known"], ["src/a.ts: done", { step: "an entry of a shape this build does not read" }]]], "the JSON keeps what was stored")
  assert.deepEqual(run(db, "state", "bad-eight").out.trimEnd().split("\n"), [
    "ses_bad00008  checkpoint msg_b9 (#9)  episode E10 main  chain 1",
    "summary: Title: Bad",
    "not shown (1), of a shape this build does not read: working 1 — stored by a writer this build does not know (a newer nextdcp or another tool)",
    "warnings: none",
  ], "a working state of another shape is counted as not shown, as a mis-shaped entry is, instead of printing the summary alone")
  assert.deepEqual(JSON.parse(run(db, "state", "bad-eight", "--json").out).flatMap((entry) => entry.checkpoints).map((at) => [at.record.build, at.record.working]),
    [["0.35.0", "a string where an object belongs"]], "the JSON names the build that wrote a record, a field diagnosis's first question")
})

test("the database is only ever read, and bad invocations fail loudly", async (t) => {
  const { root, db } = await fixture(t)
  const before = createHash("sha256").update(await readFile(db)).digest("hex")
  for (const args of [
    ["sessions", "--all"], ["sessions", "--tool", "read", "--all"], ["messages", "ses_alpha0001", "--all"],
    ["calls", "ses_alpha0001", "--all"], ["show", "ses_alpha0001", "--json"], ["show", "ses_beta0002", "1", "--json"],
    ["cuts", "all", "--all"], ["cuts", "all", "--unread", "--all"], ["state", "all", "--all"], ["state", "cut-four", "--json"], ["state", "cut-four", "--all"],
    ["calls", "all", "--all", "--json"], ["calls", "ses_alpha0001", "--lines", "--all"],
    ["hits", "all", "--find", "think", "--all"], ["hits", "ses_beta0002", "--find", "legacy", "--count", "--lines"],
  ]) {
    assert.equal(run(db, ...args).status, 0, args.join(" "))
  }
  assert.equal(createHash("sha256").update(await readFile(db)).digest("hex"), before, "byte-identical after reads")
  assert.deepEqual(await readdir(root), ["test.db"], "no journal or wal side files appear")
  assert.match(run(join(root, "missing.db"), "sessions").err, /no database at/)
  const usage = run(db)
  assert.equal(usage.status, 1)
  assert.match(usage.err, /missing a command/)
  assert.match(run(db, "sessions", "--bogus").err, /unknown option/)
  assert.match(run(db, "sessions", "--sort", "constructor").err, /--sort expects/)
  assert.match(run(db, "sessions", "--type", "user").err, /--type is not valid for sessions/)
  assert.match(run(db, "sessions", "--name", "read").err, /--name is not valid for sessions/)
  assert.match(run(db, "sessions", "--author", "main").err, /--author is not valid for sessions/)
  assert.match(run(db, "sessions", "--lines").err, /--lines is not valid for sessions/)
  assert.match(run(db, "messages", "alpha-one", "--lines").err, /--lines is not valid for messages/)
  assert.match(run(db, "messages", "alpha-one", "--grep", "x").err, /--grep is not valid for messages/)
  assert.match(run(db, "messages", "alpha-one", "--unread").err, /--unread is not valid for messages/)
  assert.match(run(db, "cuts", "alpha-one", "--unread=1").err, /--unread takes no value/)
  assert.match(run(db, "calls", "alpha-one", "beta").err, /calls takes at most one session reference/)
  assert.match(run(db, "messages", "alpha-one", "beta").err, /messages takes at most one session reference/)
  assert.match(run(db, "show", "alpha-one", "beta", "1").err, /show takes a session reference and an optional message seq/)
  assert.match(run(db, "cuts", "alpha-one", "beta").err, /cuts takes at most one session reference/)
  assert.match(run(db, "state", "alpha-one", "beta").err, /state takes at most one session reference/)
  assert.match(run(db, "state", "cut-four", "--all", "--limit", "3").err, /--all and --limit are mutually exclusive/)
  assert.match(run(db, "calls", "alpha-one", "--name", ",").err, /--name expects a comma-separated list/)
  assert.match(run(db, "calls", "alpha-one", "--status", " ").err, /--status expects a comma-separated list/)
  assert.match(run(db, "calls", "alpha-one", "--seq", "1:2:3").err, /--seq expects A, A:B, :B or A:/)
  assert.match(run(db, "calls", "nope").err, /no session matches "nope"/)
  assert.match(run(join(root, "missing.db"), "show", "x", "--seq", "1").err, /--seq is not valid for show/, "before any database access")
  assert.match(run(db, "sessions", "--limit", "abc").err, /--limit expects/)
  assert.match(run(db, "sessions", "--all", "--limit", "3").err, /mutually exclusive/)
  assert.match(run(db, "show", "alpha-one", "abc").err, /seq must be a non-negative integer/)
  assert.equal(run(db, "--help").status, 0)
  assert.ok(!existsSync(join(root, "missing.db")), "failures never create the database")
})

test("--version names the build: the package version, answered before any database is opened", async (t) => {
  const { root, db } = await fixture(t)
  assert.match(VERSION, /^\d+\.\d+\.\d+$/, "a release version, from the manifest beside the sources")
  assert.deepEqual(run(join(root, "missing.db"), "--version"), { status: 0, out: `ocq ${VERSION}\n`, err: "" }, "no database is needed, so none is opened")
  assert.ok(!existsSync(join(root, "missing.db")), "and none is created")
  // Answered wherever it stands, as --help is; a malformed command line is still refused first.
  assert.equal(run(db, "sessions", "--version").out, `ocq ${VERSION}\n`)
  assert.match(run(db, "--version=1").err, /--version takes no value/)
  assert.match(run(db, "--bogus", "--version").err, /unknown option/)
})

test("ocq runs from an installed package, where Node itself refuses to strip TypeScript", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nextdcp-ocq-install-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const checkout = fileURLToPath(new URL("../", import.meta.url))
  const installed = join(root, "node_modules", "nextdcp")
  await cp(join(checkout, "src"), join(installed, "src"), { recursive: true })
  await cp(join(checkout, "bin"), join(installed, "bin"), { recursive: true })
  // The manifest npm keeps beside them: the one place a build's version is written.
  await cp(join(checkout, "package.json"), join(installed, "package.json"))
  const bare = spawnSync(process.execPath, [join(installed, "src", "cli.ts"), "--help"], { encoding: "utf8" })
  assert.notEqual(bare.status, 0, "the package's sources alone do not run from under node_modules")
  assert.match(bare.stderr, /ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING/)
  const help = spawnSync(process.execPath, [join(installed, "bin", "ocq.mjs"), "--help"], { encoding: "utf8" })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /usage:/)
  assert.equal(help.stderr, "")
  // An installed package is where "which build is this?" is asked; npm keeps the manifest beside the sources.
  const version = spawnSync(process.execPath, [join(installed, "bin", "ocq.mjs"), "--version"], { encoding: "utf8" })
  assert.deepEqual([version.status, version.stdout, version.stderr], [0, `ocq ${VERSION}\n`, ""])
})

test("ocq turns a Node under 22.18 away before it loads a source", () => {
  const refused = spawnSync(process.execPath, ["--import", OLDER_NODE, CLI, "--help"], { encoding: "utf8" })
  assert.equal(refused.status, 1)
  assert.equal(refused.stderr, "ocq: needs Node >= 22.18; this is Node 22.17.0.\n")
  assert.equal(refused.stdout, "")
})
