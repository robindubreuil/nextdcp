import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { sessionLocation, sessionRpc } from "../src/session-rpc.ts"

const unavailable = () => ({ type: "rpc.unavailable", message: "RPC is unavailable: nextdcp.method" })
const worktree = { directory: "/worktree" }, screen = { directory: "/screen" }, fallback = { directory: "/default" }

/** A TUI context that knows `sessions` (id → info) and shows Location `screen`; `client` is read per call. */
function harness(sessions = {}, shown = screen) {
  const ctx = {
    location: shown,
    data: { session: { get: (id) => sessions[id] }, location: { default: () => fallback } },
    client: { call: async () => "done" },
  }
  return { ctx, sessions }
}
const call = (ctx) => (options) => ctx.client.call(options)
const settle = () => setImmediate()

test("a session's call names its Location; a session the TUI does not know falls back to the screen's, then the default", async () => {
  for (const [known, shown, expected] of [
    [{ s: { location: worktree } }, screen, worktree],
    [{ s: { location: worktree } }, null, worktree],
    [{}, screen, screen],
    [{}, null, fallback],
  ]) {
    const { ctx } = harness(known, shown)
    const options = []
    assert.equal(await sessionRpc(ctx, "s", undefined, async (given) => { options.push(given); return 7 }), 7)
    assert.deepEqual(options, [{ location: expected, signal: undefined }])
    assert.equal(sessionLocation(ctx, "s"), expected)
  }
})

test("the signal the caller gives is the signal the call gets", async () => {
  const { ctx } = harness()
  const controller = new AbortController()
  ctx.client.call = async (options) => { assert.equal(options.signal, controller.signal); return "done" }
  await sessionRpc(ctx, "s", controller.signal, call(ctx))
})

test("an unavailable answer is retried with backoff, each attempt re-resolving the Location the TUI may learn meanwhile", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { ctx, sessions } = harness()
  const named = []
  ctx.client.call = async (options) => { named.push(options.location); if (named.length < 3) throw unavailable(); return "done" }
  const pending = sessionRpc(ctx, "s", undefined, call(ctx))
  await settle()
  assert.deepEqual(named, [screen], "one call, then the wait")
  sessions.s = { location: worktree }
  t.mock.timers.tick(100)
  await settle()
  assert.deepEqual(named, [screen, worktree], "a retry names the Location known by then")
  t.mock.timers.tick(200)
  assert.equal(await pending, "done")
  assert.deepEqual(named, [screen, worktree, worktree])
})

test("the retries stop at five, and an abort ends them in the wait or before the first retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { ctx } = harness()
  for (const abort of ["never", "in the wait", "beforehand"]) {
    const controller = new AbortController()
    if (abort === "beforehand") controller.abort()
    let calls = 0
    ctx.client.call = async () => { calls++; throw unavailable() }
    const pending = sessionRpc(ctx, "s", controller.signal, call(ctx)).catch((error) => error)
    await settle()
    if (abort === "in the wait") controller.abort()
    for (let attempt = 0; attempt < 5; attempt++) { t.mock.timers.tick(100 * 2 ** attempt); await settle() }
    const error = await pending
    assert.equal(calls, abort === "never" ? 6 : 1, abort)
    if (abort === "never") assert.deepEqual(error, unavailable(), "the host's own last answer propagates")
    else assert.ok(error, abort)
  }
})

test("another rejection, a transport failure or a look-alike is not retried", async () => {
  for (const failure of [
    { type: "subagent", message: "The work method guides a conversation with a user; a subagent session has none.", data: null },
    { type: "rpc.internal", message: "RPC call failed" },
    { type: "rpc.method_not_found", message: "Unknown RPC method" },
    { type: "RPC.UNAVAILABLE" }, { type: "unavailable" }, { message: "RPC is unavailable" },
    Object.assign(new Error("transport"), { type: "rpc_unavailable" }),
    new Error("SECRET transport details"), "rpc.unavailable", null, undefined, 0,
  ]) {
    const { ctx } = harness()
    let calls = 0
    await assert.rejects(sessionRpc(ctx, "s", undefined, async () => { calls++; throw failure }), (error) => error === failure)
    assert.equal(calls, 1, String(failure))
  }
})

test("an unavailable answer that is an Error by shape is still the host's answer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { ctx } = harness()
  let calls = 0
  ctx.client.call = async () => { if (++calls === 1) throw Object.assign(new Error("RPC is unavailable"), { type: "rpc.unavailable" }); return "done" }
  const pending = sessionRpc(ctx, "s", undefined, call(ctx))
  await settle()
  t.mock.timers.tick(100)
  assert.equal(await pending, "done")
})
