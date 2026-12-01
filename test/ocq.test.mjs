import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

const [major, minor] = process.versions.node.split(".").map(Number)
const skip = major > 22 || (major === 22 && minor >= 13) ? false : "node:sqlite needs Node >= 22.13"
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url))

// Tool parts as the host stores them. The fixture inserts these strings
// verbatim and the assertions parse them back, so no test restates a part.
const tool = (id, name, state) => JSON.stringify({ type: "tool", id, name, state })
const READ_A = tool("call_r1", "read", { status: "completed", input: { path: "src/a.ts" }, metadata: {}, content: [{ type: "text", text: "export const a = 1" }] })
const READ_B = tool("call_r2", "read", { status: "completed", input: { path: "src/b.ts", offset: 10 }, metadata: {}, content: [{ type: "text", text: "line ten" }] })
const SHELL_ERR = tool("call_s1", "shell", { status: "error", input: { command: "ls" }, error: "boom" })
const SHELL_RUNNING = tool("call_s2", "shell", { status: "running", input: { command: "npm test" }, metadata: {} })
const READ_B1 = tool("call_r3", "read", { status: "completed", input: { path: "b.ts" }, metadata: {}, content: [{ type: "text", text: "file body" }] })
const EDIT_B1 = tool("call_e1", "edit", { status: "completed", input: { path: "b.ts", oldString: "x", newString: "y" }, metadata: {}, content: [] })
const READ_B2 = tool("call_r4", "read", { status: "completed", input: { path: "c.ts" }, metadata: {}, content: [{ type: "text", text: "c body" }] })

// Two sessions share an id prefix (ses_alpha0…) so ambiguity is reachable; one
// session has no messages; token and cost orders intentionally disagree.
// Assistant parts live in session_part for rows written since 2026-11-25 and
// inline in the message JSON before that: ses_alpha0001 and ses_alpha0002 are
// current-era, ses_beta0002 spans the split with one legacy row and one current
// row. session_message and session_part mirror the host's tables and indexes;
// session_v2 stays loosely typed so null columns stay reachable.
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "nextdcp-ocq-test-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(join(root, "test.db"))
  db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, slug TEXT, title TEXT, directory TEXT, cost REAL,
    tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER,
    tokens_cache_write INTEGER, time_created INTEGER, time_updated INTEGER)`)
  db.exec(`CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
    seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  db.exec("CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq)")
  db.exec(`CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
    type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (message_id, ordinal))`)
  db.exec("CREATE INDEX session_part_session_message_idx ON session_part (session_id, message_id, ordinal)")
  const session = db.prepare(`INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  session.run("ses_alpha0001", "alpha-one", "Alpha first", "/w", 2.0, 100, 50, 0, 0, 0, 1000, 5000)
  session.run("ses_beta0002", "beta-two", "Beta second", "/w", 0.5, 500, 0, 0, 0, 0, 1000, 4000)
  session.run("ses_alpha0002", "alpha-two", "Alpha sibling", "/w", 0, 10, 10, 0, 0, 0, 1000, 3000)
  session.run("ses_empty0003", "empty", "Empty", null, null, null, null, null, null, null, 1000, 2000)
  const message = db.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)`)
  const part = db.prepare(`INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  // A session_part row for a part; type and call_id follow the part's JSON as the host writes them.
  const attach = (messageID, sessionID, ordinal, data, created, updated) => {
    const parsed = JSON.parse(data)
    part.run(messageID, sessionID, ordinal, parsed.type, parsed.id ?? null, created, updated, data)
  }

  message.run("msg_a0", "ses_alpha0001", "user", 0, 1000, 1000, JSON.stringify({ text: "hello world", time: { created: 1000 } }))
  // Current-era assistant rows keep an empty `content` array; their parts are rows.
  message.run("msg_a1", "ses_alpha0001", "assistant", 1, 2000, 3100, JSON.stringify({
    agent: "build", model: { id: "m", providerID: "p" },
    time: { created: 2000, firstToken: 2500, streamed: 3000, completed: 3100 }, content: [],
  }))
  attach("msg_a1", "ses_alpha0001", 0, JSON.stringify({ type: "text", text: "answer body" }), 2100, 2100)
  attach("msg_a1", "ses_alpha0001", 1, JSON.stringify({ type: "reasoning", text: "think" }), 2200, 2250)
  attach("msg_a1", "ses_alpha0001", 2, READ_A, 2600, 2750)
  attach("msg_a1", "ses_alpha0001", 3, READ_B, 2760, 2800)
  attach("msg_a1", "ses_alpha0001", 4, SHELL_ERR, 2810, 2900)
  message.run("msg_a2", "ses_alpha0001", "compaction", 2, 4000, 4000, JSON.stringify({
    summary: "sum", metadata: { recent: "rec" }, time: { created: 4000 },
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
  db.close()
  return { root, db: join(root, "test.db") }
}

const run = (db, ...args) => {
  const result = spawnSync(process.execPath, [CLI, "--db", db, ...args], { encoding: "utf8" })
  return { status: result.status, out: result.stdout, err: result.stderr }
}

/** Table output as lines without trailing column padding, header first. Every
 *  line is padded to the table's width, so a mis-sized column fails here. */
const lines = (out) => {
  const raw = out.split("\n")
  assert.equal(raw.at(-1), "", "output ends with a newline")
  raw.pop()
  assert.equal(new Set(raw.map((line) => line.length)).size, 1, "every line padded to one width")
  return raw.map((line) => line.trimEnd())
}
const json = (db, ...args) => JSON.parse(run(db, ...args, "--json", "--all").out)

test("sessions lists, sorts, greps and truncates", { skip }, async (t) => {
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
  assert.match(truncated.err, /showing 2 of 4/)
  assert.equal(truncated.out.trim().split("\n").length, 3, "header plus two rows")
})

test("sessions --json exposes raw column values", { skip }, async (t) => {
  const { db } = await fixture(t)
  const rows = JSON.parse(run(db, "sessions", "--json", "--all").out)
  assert.equal(rows.length, 4)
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

test("sessions --tool lists the sessions that called a tool, counted across both storage eras", { skip }, async (t) => {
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

test("messages filter, meter and time exactly as the plugin would", { skip }, async (t) => {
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

test("show renders re-attached parts, clips, and prints raw JSON on demand", { skip }, async (t) => {
  const { db } = await fixture(t)
  const last = run(db, "show", "alpha-one")
  assert.equal(last.status, 0)
  assert.match(last.out.split("\n")[0], /ses_alpha0001\s+#2\s+compaction.*est 2/)
  assert.ok(last.out.includes("summary") && last.out.includes("recent"), "compaction blocks")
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

test("session references resolve by id, prefix and slug, or name the ambiguity", { skip }, async (t) => {
  const { db } = await fixture(t)
  assert.equal(run(db, "messages", "ses_alpha0001", "--all").status, 0)
  assert.equal(run(db, "messages", "alpha-one", "--all").out.trim().split("\n").length, 4, "exact slug")
  assert.match(run(db, "show", "beta").out.split("\n")[0], /ses_beta0002\s+#2\s+assistant/, "unique id prefix")
  const ambiguous = run(db, "messages", "alpha0", "--all")
  assert.match(ambiguous.err, /ambiguous across 2 sessions/)
  assert.ok(ambiguous.err.includes("ses_alpha0001") && ambiguous.err.includes("ses_alpha0002"))
  assert.match(run(db, "messages", "nope").err, /no session matches "nope"/)
})

test("calls list a session's tool calls across both storage eras, filtered in SQL", { skip }, async (t) => {
  const { db } = await fixture(t)
  // ses_beta0002 spans the split: an inline call and an edit, then a session_part call.
  const table = lines(run(db, "calls", "beta-two", "--all").out)
  assert.match(table[0], /^SEQ\s+ORD\s+NAME\s+STATUS\s+MS\s+IN\s+OUT\s+INPUT$/)
  // The legacy row's calls take their timing from the message row.
  assert.deepEqual(table.slice(1), [
    '  1    1  read  completed  800ms   5    2  {"path":"b.ts"}',
    '  1    2  edit  completed  800ms  13    0  {"path":"b.ts","oldString":"x","newString":"y"}',
    '  2    1  read  completed  100ms   5    2  {"path":"c.ts"}',
  ])
  assert.deepEqual(json(db, "calls", "beta-two"), [
    { seq: 1, ordinal: 1, id: "call_r3", name: "read", status: "completed", ms: 800, input: { path: "b.ts" }, output: [{ type: "text", text: "file body" }], error: null, inTokens: 5, outTokens: 2, created: 2100 },
    { seq: 1, ordinal: 2, id: "call_e1", name: "edit", status: "completed", ms: 800, input: { path: "b.ts", oldString: "x", newString: "y" }, output: [], error: null, inTokens: 13, outTokens: 0, created: 2100 },
    { seq: 2, ordinal: 1, id: "call_r4", name: "read", status: "completed", ms: 100, input: { path: "c.ts" }, output: [{ type: "text", text: "c body" }], error: null, inTokens: 5, outTokens: 2, created: 3200 },
  ])
  // A failed call meters its error payload as the plugin does; a running call has no result yet.
  assert.deepEqual(json(db, "calls", "alpha-one", "--status", "error"), [
    { seq: 1, ordinal: 4, id: "call_s1", name: "shell", status: "error", ms: 90, input: { command: "ls" }, output: null, error: "boom", inTokens: 5, outTokens: 7, created: 2810 },
  ])
  assert.deepEqual(json(db, "calls", "alpha-two"), [
    { seq: 0, ordinal: 0, id: "call_s2", name: "shell", status: "running", ms: 0, input: { command: "npm test" }, output: null, error: null, inTokens: 7, outTokens: 0, created: 7000 },
  ])
  assert.match(lines(run(db, "calls", "alpha-one", "--all").out)[3], /^\s*1\s+4\s+shell\s+error\s+90ms\s+5\s+7\s+\{"command":"ls"\}$/)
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
  assert.match(truncated.err, /showing 1 of 3/)
  assert.equal(lines(truncated.out).length, 2, "header plus one row")
  assert.deepEqual(json(db, "calls", "empty"), [])
})

test("the database is only ever read, and bad invocations fail loudly", { skip }, async (t) => {
  const { root, db } = await fixture(t)
  const before = createHash("sha256").update(await readFile(db)).digest("hex")
  for (const args of [
    ["sessions", "--all"], ["sessions", "--tool", "read", "--all"], ["messages", "ses_alpha0001", "--all"],
    ["calls", "ses_alpha0001", "--all"], ["show", "ses_alpha0001", "--json"], ["show", "ses_beta0002", "1", "--json"],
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
  assert.match(run(db, "messages", "alpha-one", "--grep", "x").err, /--grep is not valid for messages/)
  assert.match(run(db, "calls").err, /calls takes exactly one session reference/)
  assert.match(run(db, "calls", "alpha-one", "beta").err, /calls takes exactly one session reference/)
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
