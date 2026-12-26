import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { installMethodToggle } from "../src/method-toggle.ts"
import { methodRpc } from "../src/method-rpc.ts"
import { rpcRejection } from "../src/rpc-rejection.ts"

/** The TUI's session route, toasts, its view of the session `s` (a worktree's) and the RPC call
 *  `/method` makes; `toggle` replaces the call and records the options it was given. */
function harness(toggle) {
  const state = { route: { type: "session", sessionID: "s" }, toasts: [], calls: [], options: [], enabled: false }
  const ctx = {
    keymap: { layer: (factory) => { state.commands = factory } },
    client: { rpc: (definition) => {
      assert.equal(definition, methodRpc)
      return { toggle: toggle ?? (async (input, options) => { state.calls.push(input); state.options.push(options); return { enabled: state.enabled } }) }
    } },
    location: { directory: "/screen" },
    data: { session: { get: (sessionID) => sessionID === "s" ? { location: { directory: "/worktree" } } : undefined },
      location: { default: () => ({ directory: "/default" }) } },
    ui: { router: { current: () => state.route }, toast: { show: (input) => state.toasts.push(input) } },
  }
  const installed = installMethodToggle(ctx)
  const command = state.commands().commands[0]
  return { ctx, state, command, installed }
}

const unavailable = () => ({ type: "rpc.unavailable", message: "RPC is unavailable: nextdcp.method" })
const generic = "Could not change the work method. Check that nextdcp is active and try again."
const settle = () => setImmediate()

test("/method is a session-route command that flips the session on screen through the method RPC and toasts the new state", async () => {
  const { state, command, installed } = harness()
  assert.equal(installed, undefined, "the entry is the state: nothing is read or kept, so nothing is returned to dispose")
  assert.equal(state.commands().mode, "global")
  assert.equal(command.id, "nextdcp.method")
  assert.equal(command.group, "Session")
  assert.equal(command.palette, true)
  assert.equal(command.slash.name, "method")
  assert.equal(command.enabled(), true)
  state.enabled = true
  await command.run()
  assert.deepEqual(state.calls, [{ sessionID: "s" }])
  assert.deepEqual(state.options, [{ location: { directory: "/worktree" }, signal: undefined }],
    "the call names the session's Location — the host would otherwise route it to its working directory")
  assert.deepEqual(state.toasts, [{ title: "Work method", variant: "success",
    message: "On for this session from its next step. Your explicit instructions override it." }])
  state.enabled = false
  await command.run()
  assert.equal(state.options[1].location.directory, "/worktree")
  assert.equal(state.toasts[1].message, "Off for this session from its next step.")
  state.route = { type: "home" }
  assert.equal(command.enabled(), false)
  await command.run()
  assert.equal(state.calls.length, 2, "off a session route the command does nothing")
  assert.equal(state.toasts.length, 2)
})

test("a second /method while one runs is ignored, and the guard lifts when the run ends", async () => {
  let calls = 0, release
  const { state, command } = harness(() => { calls++; return new Promise((resolve) => { release = resolve }) })
  const first = command.run()
  await command.run()
  assert.equal(calls, 1)
  release({ enabled: true })
  await first
  assert.equal(state.toasts.length, 1)
  const second = command.run()
  assert.equal(calls, 2, "the guard lifts when the run ends")
  release({ enabled: false })
  await second
  assert.deepEqual(state.toasts.map((toast) => toast.message), [
    "On for this session from its next step. Your explicit instructions override it.", "Off for this session from its next step."])
})

test("a refusal's host-authored reason reaches the toast; system errors and transport failures stay generic", async () => {
  for (const [failure, expected] of [
    [{ type: "subagent", message: "The work method guides a conversation with a user; a subagent session has none.", data: null },
      "The work method guides a conversation with a user; a subagent session has none."],
    [new Error("SECRET transport details"), generic],
    [{ type: "rpc.internal", message: "RPC call failed" }, generic],
    [{ type: "rpc.internal", message: " \n " }, generic],
    [{ type: "rpc.internal" }, generic],
    ["SECRET string", generic],
    [undefined, generic],
  ]) {
    const { state, command } = harness(async () => { throw failure })
    await command.run()
    assert.deepEqual(state.toasts, [{ title: "Work method", variant: "error", message: expected }])
    assert.doesNotMatch(JSON.stringify(state.toasts), /SECRET/)
  }
})

test("an unavailable answer — a cold Location still booting nextdcp — waits and retries, then toasts once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let calls = 0
  const { state, command } = harness(async (_input, options) => {
    assert.equal(options.location.directory, "/worktree", "every attempt names the session's Location")
    if (++calls === 1) throw unavailable(); return { enabled: true }
  })
  const run = command.run()
  await settle()
  assert.equal(calls, 1)
  t.mock.timers.tick(99)
  await settle()
  assert.equal(calls, 1, "not before the backoff has passed")
  assert.deepEqual(state.toasts, [])
  t.mock.timers.tick(1)
  await run
  assert.equal(calls, 2)
  assert.deepEqual(state.toasts, [{ title: "Work method", variant: "success",
    message: "On for this session from its next step. Your explicit instructions override it." }])
})

test("unavailable throughout the bounded retries ends in the generic error toast", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let calls = 0
  const { state, command } = harness(async () => { calls++; throw unavailable() })
  const run = command.run()
  await settle()
  for (let attempt = 0; attempt < 4; attempt++) { t.mock.timers.tick(100 * 2 ** attempt); await settle() }
  assert.equal(calls, 5)
  assert.deepEqual(state.toasts, [], "still waiting")
  t.mock.timers.tick(1600)
  await run
  assert.equal(calls, 6)
  assert.deepEqual(state.toasts, [{ title: "Work method", variant: "error", message: generic }])
})

test("a run that outlives its session route ends silently — in the call or in the wait, whatever the answer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  for (const [answer, leaving, route, calls] of [
    [{ enabled: true }, "call", { type: "home" }, 1],
    [new Error("SECRET transport details"), "call", { type: "home" }, 1],
    [{ enabled: true }, "wait", { type: "session", sessionID: "other" }, 2],
  ]) {
    let count = 0, release
    const { state, command } = harness(() => {
      count++
      if (leaving === "call") return new Promise((resolve, reject) => { release = () => answer instanceof Error ? reject(answer) : resolve(answer) })
      return count === 1 ? Promise.reject(unavailable()) : Promise.resolve({ enabled: true })
    })
    const run = command.run()
    await settle()
    state.route = route
    if (leaving === "call") release()
    else t.mock.timers.tick(100)
    await run
    assert.equal(count, calls, "in the " + leaving)
    assert.deepEqual(state.toasts, [], "in the " + leaving)
  }
})

test("rpcRejection keeps a declared failure's message and hides Errors, system errors, blank messages and anything else", () => {
  assert.equal(rpcRejection({ type: "subagent", message: "  said once  ", data: null }), "said once")
  for (const other of [new Error("SECRET"), { type: "rpc.unavailable", message: "RPC is unavailable: nextdcp.method" },
    { type: "rpc.internal", message: "RPC call failed" }, { type: "rpc.method_not_found", message: "Unknown RPC method" },
    { type: "subagent" }, { type: "subagent", message: " \n " }, { type: 1, message: "x" }, { type: "x" }, "SECRET", null, undefined, 42]) {
    assert.equal(rpcRejection(other), undefined)
  }
})
