import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

test("the real memory dialog fits short terminals and scrolls to its last line", {
  skip: !process.allowedNodeEnvironmentFlags.has("--experimental-ffi") && "Native UI tests need Node 26.4+ with FFI; the server itself needs Node 22.18+.",
}, () => {
  // FFI is loaded on purpose, so the child announces it (Node, and @opentui's own warning handler);
  // its stderr travels with the error if the run fails, and a green run stays quiet.
  const output = execFileSync(process.execPath, ["--experimental-ffi", fileURLToPath(new URL("./memory-dialog.native.mjs", import.meta.url))], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 })
  assert.match(output, /Native memory viewer:.*pass/)
})
