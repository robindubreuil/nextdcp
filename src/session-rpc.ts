import type { LocationRef } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import timers from "node:timers/promises"

/** The options a session-scoped RPC call names its Location with. */
export interface SessionRpcOptions {
  readonly location: LocationRef
  readonly signal: AbortSignal | undefined
}

/** The Location whose nextdcp instance serves `sessionID`. The host routes an RPC call to the
 *  Location the request names and, when none is named, to its own working directory — which is
 *  not a worktree's or another directory's session. Unknown to the TUI yet: the Location on
 *  screen, then the default one. */
export function sessionLocation(ctx: Plugin.Context, sessionID: string): LocationRef {
  return ctx.data.session.get(sessionID)?.location ?? ctx.location ?? ctx.data.location.default()
}

const unavailable = (error: unknown) => typeof error === "object" && error !== null && "type" in error && error.type === "rpc.unavailable"

/** Calls a nextdcp RPC method where the session lives. A cold Location boots its plugins
 *  asynchronously: only the host's explicit unavailable answer is retried — bounded, abortable,
 *  and re-resolving the Location, which the TUI may learn meanwhile. Another rejection or a
 *  transport failure propagates at once. */
export async function sessionRpc<Output>(ctx: Plugin.Context, sessionID: string, signal: AbortSignal | undefined,
  call: (options: SessionRpcOptions) => Promise<Output>): Promise<Output> {
  for (let attempt = 0;; attempt++) {
    try { return await call({ location: sessionLocation(ctx, sessionID), signal }) }
    catch (error) {
      if (signal?.aborted || attempt >= 5 || !unavailable(error)) throw error
      await timers.setTimeout(100 * 2 ** attempt, undefined, { signal })
    }
  }
}
