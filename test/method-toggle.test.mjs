import assert from "node:assert/strict"
import test from "node:test"
import { installMethodToggle } from "../src/method-toggle.ts"
import { methodRpc } from "../src/method-rpc.ts"
import { rpcRejection } from "../src/rpc-rejection.ts"

/** The TUI's session route, toasts and the one RPC call `/method` makes; `toggle` replaces the call. */
function harness(toggle) {
  const state = { route: { type: "session", sessionID: "s" }, toasts: [], calls: [], enabled: false }
  const ctx = {
    keymap: { layer: (factory) => { state.commands = factory } },
    client: { rpc: (definition) => {
      assert.equal(definition, methodRpc)
      return { toggle: toggle ?? (async (input) => { state.calls.push(input); return { enabled: state.enabled } }) }
    } },
    ui: { router: { current: () => state.route }, toast: { show: (input) => state.toasts.push(input) } },
  }
  const installed = installMethodToggle(ctx)
  const command = state.commands().commands[0]
  return { ctx, state, command, installed }
}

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
  assert.deepEqual(state.toasts, [{ title: "Work method", variant: "success",
    message: "On for this session from its next step. Your explicit instructions override it." }])
  state.enabled = false
  await command.run()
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

test("a refusal's host-authored reason reaches the toast; a transport failure stays generic", async () => {
  for (const [failure, expected] of [
    [{ type: "rpc.error", message: "The work method guides a conversation with a user; a subagent session has none." }, "The work method guides a conversation with a user; a subagent session has none."],
    [new Error("SECRET transport details"), "Could not change the work method. Check that nextdcp is active and try again."],
    [{ type: "rpc.internal", message: " \n " }, "Could not change the work method. Check that nextdcp is active and try again."],
    [{ type: "rpc.internal" }, "Could not change the work method. Check that nextdcp is active and try again."],
    ["SECRET string", "Could not change the work method. Check that nextdcp is active and try again."],
    [undefined, "Could not change the work method. Check that nextdcp is active and try again."],
  ]) {
    const { state, command } = harness(async () => { throw failure })
    await command.run()
    assert.deepEqual(state.toasts, [{ title: "Work method", variant: "error", message: expected }])
    assert.doesNotMatch(JSON.stringify(state.toasts), /SECRET/)
  }
})

test("rpcRejection keeps a host-authored message and hides Errors, blank messages and anything else", () => {
  assert.equal(rpcRejection({ type: "rpc.error", message: "  said once  " }), "said once")
  for (const other of [new Error("SECRET"), { type: 1, message: "x" }, { type: "x" }, { type: "x", message: " \n " }, "SECRET", null, undefined, 42]) {
    assert.equal(rpcRejection(other), undefined)
  }
})
