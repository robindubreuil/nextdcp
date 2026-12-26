import type { Plugin } from "@opencode/plugin"
import { METHOD_PROMPT } from "./prompts.ts"
import { methodRpc } from "./method-rpc.ts"

/** The one instruction entry the work method is made of (DESIGN.md, "The work method").
 *  The entry is the state: a session has the method while the entry is present. */
export const METHOD_KEY = "nextdcp.method"

type Entry = Plugin.Context["session"]["instructions"]["entry"]
type SessionID = Parameters<Entry["list"]>[0]["sessionID"]

export const hasMethod = (entries: readonly { readonly key: string }[]) => entries.some((entry) => entry.key === METHOD_KEY)

/** The judgment a session gets once per plugin lifetime, at its first prompt hook — which runs
 *  before the admitted message is stored, so the session's rows describe the conversation so
 *  far. In the cheapest order that can end it: the entry present means on; a subagent session
 *  (a parent, no fork) gets none; the `method` option off means none; a user row means an
 *  existing conversation, which stays as it is. Otherwise the conversation starts here, the
 *  entry is put, and true comes back: that conversation's first build asks for the judgment
 *  once. A failed read or write propagates — the caller admits the prompt unchanged. */
export async function armMethod(ctx: Plugin.Context, sessionID: SessionID, signal?: AbortSignal): Promise<boolean> {
  const entry = ctx.session.instructions.entry, options = signal ? { signal } : undefined
  if (hasMethod(await entry.list({ sessionID }, options))) return false
  const info = await ctx.session.get({ sessionID }, options)
  if (info.parentID && !info.fork) return false
  if (ctx.options.method === false) return false
  if ((await ctx.session.context({ sessionID }, options)).some((row) => row.type === "user")) return false
  await entry.put({ sessionID, key: METHOD_KEY, value: METHOD_PROMPT }, options)
  return true
}

/** `/method`'s server half: flips the entry of the session on screen and answers with its new
 *  state. No model step runs and nothing is marked fresh — the first-step notice belongs to a
 *  conversation that starts with the method. A subagent session is refused with the reason. */
export async function registerMethod(ctx: Plugin.Context) {
  return ctx.rpc.register(methodRpc, {
    toggle: async (input, call) => {
      const { sessionID } = input as { sessionID: SessionID }
      const info = await ctx.session.get({ sessionID })
      if (info.parentID && !info.fork) return call.error("subagent", "The work method guides a conversation with a user; a subagent session has none.", null)
      const entry = ctx.session.instructions.entry
      const enabled = !hasMethod(await entry.list({ sessionID }))
      if (enabled) await entry.put({ sessionID, key: METHOD_KEY, value: METHOD_PROMPT })
      else await entry.remove({ sessionID, key: METHOD_KEY })
      return { enabled }
    },
  })
}
