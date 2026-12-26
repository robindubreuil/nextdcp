import type { Plugin } from "@opencode/plugin/tui"
import { methodRpc } from "./method-rpc.ts"
import { rpcRejection } from "./rpc-rejection.ts"

/** `/method`: flips the work method for the session on screen — the picker pattern, without
 *  a dialog. The entry is the state, so the command reads nothing of its own and keeps
 *  nothing to dispose. */
export function installMethodToggle(ctx: Plugin.Context) {
  const rpc = ctx.client.rpc(methodRpc)
  let busy = false
  // Slash autocomplete and the command palette use non-base input modes.
  ctx.keymap.layer(() => ({ mode: "global", commands: [{
    id: "nextdcp.method", title: "Toggle work method", group: "Session", palette: true, slash: { name: "method" },
    enabled: () => ctx.ui.router.current().type === "session",
    run: async () => {
      const route = ctx.ui.router.current()
      if (busy || route.type !== "session") return
      busy = true
      try {
        const { enabled } = await rpc.toggle({ sessionID: route.sessionID }) as { enabled: boolean }
        ctx.ui.toast.show({ title: "Work method", variant: "success", message: enabled
          ? "On for this session from its next step. Your explicit instructions override it."
          : "Off for this session from its next step." })
      } catch (error) {
        ctx.ui.toast.show({ title: "Work method", variant: "error",
          message: rpcRejection(error) ?? "Could not change the work method. Check that nextdcp is active and try again." })
      } finally { busy = false }
    },
  }] }))
}
