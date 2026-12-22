import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const root = fileURLToPath(new URL("../", import.meta.url))
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
const env = { ...process.env }
delete env.NODE_TEST_CONTEXT // inherited from the runner around this file; left in, a nested runner skips every file
/** `npm test` in miniature, under the script's own flags (its words between `node` and the file glob): quiet.mjs loaded, each file in its own process. The runner hands a child's stderr back on stdout. */
const flags = manifest.scripts.test.split(" ").slice(1, -1)
const run = (files) => spawnSync(process.execPath, [...flags, ...files], { cwd: root, encoding: "utf8", env })

test("npm test loads quiet.mjs into the runner and every per-file process", () => {
  assert.equal(manifest.scripts.test, 'node --disable-warning=ExperimentalWarning --import ./test/support/quiet.mjs --test "test/*.test.mjs"')
})

test("a green process drops the plugin's own warnings, keeps every other, and does not announce FFI as experimental", () => {
  const { status, stdout, stderr } = run(["test/fixtures/quiet-green.mjs"])
  assert.equal(status, 0)
  assert.doesNotMatch(stdout + stderr, /nextdcp\]/)
  assert.match(stdout + stderr, /^plain warning$/m)
  assert.doesNotMatch(stdout + stderr, /ExperimentalWarning/)
})

test("a failing process prints the lines it held back, under a header; a passing one in the same run prints none", () => {
  const { status, stdout, stderr } = run(["test/fixtures/quiet-green.mjs", "test/fixtures/quiet-red.mjs"])
  assert.equal(status, 1)
  assert.match(stdout + stderr, /\[nextdcp\] lines held back during this run, printed because it failed:\n\[nextdcp\] from the failing file/)
  assert.doesNotMatch(stdout + stderr, /from the passing file/)
})
