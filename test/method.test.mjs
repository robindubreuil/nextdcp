import assert from "node:assert/strict"
import test from "node:test"
import { armMethod, hasMethod, METHOD_KEY, registerMethod } from "../src/method.ts"
import { methodRpc } from "../src/method-rpc.ts"
import { METHOD_PROMPT } from "../src/prompts.ts"

/** The session facts the arming and the toggle read. `reads` is the order they were read in,
 *  `options` the options each entry call received, `entries` what reached the host. */
function harness({ entries = [], info = {}, rows = [], method, fail = {} } = {}) {
  const state = { entries: entries.map((entry) => ({ sessionID: "s", ...entry })), reads: [], options: [], handlers: undefined }
  const entry = {
    list: async (_input, options) => {
      state.reads.push("list")
      if (options) state.options.push(options)
      if (fail.list) throw new Error("entry unavailable")
      return state.entries.map(({ key, value }) => ({ key, value }))
    },
    put: async (input, options) => {
      state.reads.push("put")
      if (options) state.options.push(options)
      if (fail.put) throw new Error("entry write failed")
      state.entries.push(input)
    },
    remove: async (input) => { state.reads.push("remove"); state.entries = state.entries.filter((other) => other.key !== input.key) },
  }
  const ctx = {
    options: { method },
    session: {
      instructions: { entry },
      get: async () => { state.reads.push("get"); return { parentID: undefined, fork: false, ...info } },
      context: async () => { state.reads.push("context"); return rows },
    },
    rpc: { register: async (definition, handlers) => {
      state.definition = definition
      state.handlers = handlers
      return { dispose: async () => {}, events: { emit: async () => {} } }
    } },
  }
  return { ctx, state }
}
/** The host's refusal channel, as the SDK hands it to a handler. */
const call = { error: (code, message, data) => ({ code, message, data }) }

test("the entry is the state: a session that has it is on already, known after one read", async () => {
  const { ctx, state } = harness({ method: true, entries: [{ key: METHOD_KEY, value: METHOD_PROMPT }] })
  assert.equal(await armMethod(ctx, "s"), false)
  assert.deepEqual(state.reads, ["list"])
  assert.equal(hasMethod([{ key: "other" }, { key: METHOD_KEY }]), true)
  assert.equal(hasMethod([{ key: `${METHOD_KEY}.extra` }]), false, "the key matches whole")
})

test("a subagent session — a parent, no fork — is left alone before the option or the rows are read", async () => {
  const { ctx, state } = harness({ method: true, info: { parentID: "parent" } })
  assert.equal(await armMethod(ctx, "s"), false)
  assert.deepEqual(state.reads, ["list", "get"])
  assert.deepEqual(state.entries, [])
  // A fork has a parent too, and is a conversation of its own.
  const fork = harness({ method: true, info: { parentID: "parent", fork: true } })
  assert.equal(await armMethod(fork.ctx, "s"), true)
})

test("the option off means none without a look at the rows; an existing conversation stays as it is", async () => {
  const off = harness({ method: false })
  assert.equal(await armMethod(off.ctx, "s"), false)
  assert.deepEqual(off.state.reads, ["list", "get"], "the option decides before the rows are read")
  const existing = harness({ method: true, rows: [{ id: "u1", type: "user", text: "work" }] })
  assert.equal(await armMethod(existing.ctx, "s"), false)
  assert.deepEqual(existing.state.reads, ["list", "get", "context"])
  for (const { state } of [off, existing]) assert.deepEqual(state.entries, [], "nothing is written")
})

test("a fresh conversation gets the entry once, every call carrying the session's signal", async () => {
  const { ctx, state } = harness(), { signal } = new AbortController()
  assert.equal(await armMethod(ctx, "s", signal), true, "the option unset means on")
  assert.deepEqual(state.reads, ["list", "get", "context", "put"])
  assert.deepEqual(state.options, [{ signal }, { signal }])
  assert.deepEqual(state.entries, [{ sessionID: "s", key: METHOD_KEY, value: METHOD_PROMPT }])
  assert.equal(await armMethod(ctx, "s"), false, "judged again, the entry ends it: nothing more is written")
  assert.equal(state.entries.length, 1)
})

test("a failed read or write propagates — the caller admits the prompt and says it", async () => {
  await assert.rejects(armMethod(harness({ method: true, fail: { list: true } }).ctx, "s"), /entry unavailable/)
  const { ctx, state } = harness({ method: true, fail: { put: true } })
  await assert.rejects(armMethod(ctx, "s"), /entry write failed/)
  assert.deepEqual(state.entries, [], "a failed write leaves nothing behind")
})

test("the server half of /method flips one session's entry and answers with the new state", async () => {
  const { ctx, state } = harness({ method: false })
  await registerMethod(ctx)
  assert.equal(state.definition, methodRpc)
  const { toggle } = state.handlers
  assert.deepEqual(await toggle({ sessionID: "s" }, call), { enabled: true })
  assert.deepEqual(state.reads, ["get", "list", "put"])
  assert.deepEqual(state.entries, [{ sessionID: "s", key: METHOD_KEY, value: METHOD_PROMPT }])
  assert.deepEqual(await toggle({ sessionID: "s" }, call), { enabled: false })
  assert.deepEqual(state.reads, ["get", "list", "put", "get", "list", "remove"])
  assert.deepEqual(state.entries, [])
})

test("the toggle refuses a subagent session with its reason and writes nothing", async () => {
  const { ctx, state } = harness({ info: { parentID: "parent" } })
  await registerMethod(ctx)
  assert.deepEqual(await state.handlers.toggle({ sessionID: "s" }, call), {
    code: "subagent", data: null, message: "The work method guides a conversation with a user; a subagent session has none." })
  assert.deepEqual(state.reads, ["get"])
})

test("the method RPC is a portable definition: one method, closed shapes, no events", () => {
  assert.deepEqual(methodRpc, JSON.parse(JSON.stringify(methodRpc)), "plain data, as the TUI bundle needs it")
  assert.equal(methodRpc.id, "nextdcp.method")
  assert.deepEqual(Object.keys(methodRpc.methods), ["toggle"])
  const { input, output, errors } = methodRpc.methods.toggle
  assert.deepEqual(input.required, ["sessionID"])
  assert.equal(input.additionalProperties, false)
  assert.deepEqual(output.required, ["enabled"])
  assert.equal(output.additionalProperties, false)
  assert.deepEqual(Object.keys(errors), ["subagent"])
  assert.deepEqual(methodRpc.events, {})
})
