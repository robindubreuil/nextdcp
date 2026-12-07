import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import test from "node:test"
import { createRelease, releasesDir } from "../scripts/release.mjs"

/** A checkout: `src/` and `bin/` ship, the rest of the tree must not. */
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "nextdcp-release-test-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, "source"), releases = join(root, "releases")
  for (const directory of ["src/nested", "bin", "dist", "test"]) await mkdir(join(source, directory), { recursive: true })
  await writeFile(join(source, "package.json"), JSON.stringify({ name: "nextdcp", version: "0.3.0", scripts: { build: "esbuild" } }))
  await writeFile(join(source, "src/index.ts"), "server first")
  await writeFile(join(source, "src/tui.ts"), "tui first")
  await writeFile(join(source, "src/nested/deep.ts"), "deep first")
  await writeFile(join(source, "bin/ocq.mjs"), "cli first")
  await writeFile(join(source, "dist/index.js"), "stale bundle")
  await writeFile(join(source, "test/x.test.mjs"), "a test")
  return { source, releases }
}

/** Every path in a release, directories included, with forward slashes. */
async function listing(directory) {
  return (await readdir(directory, { recursive: true })).map((name) => name.split(sep).join("/")).sort()
}

const content = (directory, name) => readFile(join(directory, name), "utf8")

test("release publication is reproducible and development edits cannot change an active snapshot", async (t) => {
  const { source, releases } = await fixture(t)
  const first = await createRelease(source, releases)
  assert.equal(await createRelease(source, releases), first)
  await writeFile(join(source, "src/index.ts"), "server second")
  const second = await createRelease(source, releases)
  assert.notEqual(first, second)
  assert.equal(await content(first, "src/index.ts"), "server first")
  assert.equal(await content(second, "src/index.ts"), "server second")
  assert.deepEqual(await listing(second),
    ["bin", "bin/ocq.mjs", "package.json", "src", "src/index.ts", "src/nested", "src/nested/deep.ts", "src/tui.ts"])
  assert.equal(await content(second, "src/nested/deep.ts"), "deep first")
  assert.equal(await content(second, "bin/ocq.mjs"), "cli first")
  assert.deepEqual(JSON.parse(await content(first, "package.json")), { name: "nextdcp", version: "0.3.0", type: "module",
    bin: { ocq: "./bin/ocq.mjs" }, exports: { ".": "./src/index.ts", "./tui": "./src/tui.ts" } })
  assert.ok((await stat(join(first, "bin/ocq.mjs"))).mode & 0o111, "the launcher ships executable")
})

test("concurrent publishers converge on identical releases; altered releases are never overwritten", async (t) => {
  const { source, releases } = await fixture(t)
  const [first, second] = await Promise.all([createRelease(source, releases), createRelease(source, releases)])
  assert.equal(first, second)
  await writeFile(join(first, "src/index.ts"), "user modification")
  await assert.rejects(() => createRelease(source, releases), /refusing to overwrite/)
  assert.equal(await content(first, "src/index.ts"), "user modification")
})

test("a symlink in the shipped tree is refused rather than released as a dangling path", async (t) => {
  const { source, releases } = await fixture(t)
  await symlink(join(source, "src/index.ts"), join(source, "src/alias.ts"))
  await assert.rejects(createRelease(source, releases), /Not a regular file/)
  assert.ok(!existsSync(releases), "nothing is staged")
})

test("release directories follow each platform's application-data convention", () => {
  const env = { XDG_DATA_HOME: "/xdg/data" }, bare = {}, home = "/home/user"
  assert.equal(releasesDir("win32", { LOCALAPPDATA: "C:\\AppData\\Local" }, home), join("C:\\AppData\\Local", "opencode", "nextdcp", "releases"))
  assert.throws(() => releasesDir("win32", bare, home), /LOCALAPPDATA/)
  assert.equal(releasesDir("darwin", bare, home), join(home, "Library", "Application Support", "opencode", "nextdcp", "releases"))
  assert.equal(releasesDir("linux", env, home), join("/xdg/data", "opencode", "nextdcp", "releases"))
  assert.equal(releasesDir("linux", bare, home), join(home, ".local", "share", "opencode", "nextdcp", "releases"))
  assert.equal(releasesDir("freebsd", bare, home), releasesDir("linux", bare, home), "other platforms use the XDG convention")
})
