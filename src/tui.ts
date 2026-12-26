import { Plugin } from "@opencode/plugin/tui"
import { installPicker } from "./picker.ts"
import { installMemoryView } from "./memory-view.ts"
import { installMethodToggle } from "./method-toggle.ts"

export default Plugin.define({ id: "nextdcp.tui", setup(ctx) {
  const picker = installPicker(ctx), memory = installMemoryView(ctx)
  installMethodToggle(ctx)
  return () => { memory(); picker() }
} })
