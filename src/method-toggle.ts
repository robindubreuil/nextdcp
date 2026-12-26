import type { Plugin } from "@opencode/plugin/tui"
import { methodRpc } from "./method-rpc.ts"
import { rpcRejection } from "./rpc-rejection.ts"
import { sessionRpc } from "./session-rpc.ts"

/** `/method`: flips the work method for the session on screen — the picker pattern, without
 *  a dialog. The entry is the state, so the command reads nothing of its own and keeps
 *  nothing to dispose. The call names the session's Location: the host routes by it. */
export function installMethodToggle(ctx: Plugin.Context) {
  let busy = false
  // Slash autocomplete and the command palette use non-base input modes.
  ctx.keymap.layer(() => ({ mode: "global", commands: [{
    id: "nextdcp.method", title: "Toggle work method", group: "Session", palette: true, slash: { name: "method" },
    enabled: () => ctx.ui.router.current().type === "session",
    run: async () => {
      const route = ctx.ui.router.current()
      if (busy || route.type !== "session") return
      // A run that outlives its session route ends silently: its toast says "this session".
      const onscreen = () => { const current = ctx.ui.router.current(); return current.type === "session" && current.sessionID === route.sessionID }
      busy = true
      try {
        const { enabled } = await sessionRpc(ctx, route.sessionID, undefined,
          (options) => ctx.client.rpc(methodRpc).toggle({ sessionID: route.sessionID }, options) as Promise<{ enabled: boolean }>)
        if (onscreen()) ctx.ui.toast.show({ title: "Work method", variant: "success", message: enabled
          ? "On for this session from its next step. Your explicit instructions override it."
          : "Off for this session from its next step." })
      } catch (error) {
        if (onscreen()) ctx.ui.toast.show({ title: "Work method", variant: "error",
          message: rpcRejection(error) ?? "Could not change the work method. Check that nextdcp is active and try again." })
      } finally { busy = false }
    },
  }] }))
}
