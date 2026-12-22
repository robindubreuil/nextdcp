import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { installConfig } from "../scripts/install.mjs"
import { parseArgs, ship } from "../scripts/ship.mjs"

const NOTES = "0.2.0: census by build\n\nThe health read already split by build; the census did not, so an old\nbuild's note read as a current defect.\n"

/** A committed checkout whose plugin entry the recorded install switches. */
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "nextdcp-ship-test-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, "repo"), config = join(root, "config", "opencode", "opencode.json")
  await mkdir(cwd)
  await mkdir(join(root, "config", "opencode"), { recursive: true })
  await writeFile(join(cwd, "package.json"), '{\n  "name": "nextdcp",\n  "version": "0.1.0"\n}\n')
  await writeFile(config, '{ "plugins": [{ "package": "file:///x/opencode/nextdcp/releases/0.1.0-aaaa", "options": {} }] }\n')
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  git("init", "--quiet", "--initial-branch=master")
  git("config", "user.email", "ship@test")
  git("config", "user.name", "ship test")
  git("add", ".")
  git("commit", "--quiet", "-m", "0.1.0: first")
  const remote = join(root, "remote.git")
  execFileSync("git", ["init", "--quiet", "--bare", remote], { stdio: "ignore" })
  git("remote", "add", "origin", remote)
  const state = { fail: "", title: "", notes: "" }
  const log = []
  const run = (command, args) => {
    const line = [command, ...args].join(" ")
    log.push(line)
    if (state.fail && line.startsWith(state.fail)) throw new Error(`Command failed: ${line}`)
    if (command === "npm") {
      const { version } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"))
      return installConfig(config, `file:///x/opencode/nextdcp/releases/${version}-bbbb`)
    }
    if (command === "gh") {
      if (args[1] === "list") return "[]"
      state.title = args[args.indexOf("--title") + 1]
      state.notes = readFileSync(args[args.indexOf("--notes-file") + 1], "utf8")
      return `https://github.com/ship/test/releases/tag/${args[2]}`
    }
    return git(...args)
  }
  const notes = join(root, "notes.md")
  return { root, cwd, config, git, log, run, state, notes, remote, env: { XDG_CONFIG_HOME: join(root, "config") },
    cut: (version) => ship({ version, notesFile: notes, cwd, env: { XDG_CONFIG_HOME: join(root, "config") }, run }) }
}

const order = (log) => ["git commit", "git tag -a", "npm run install:local", "git push origin master", "gh release create"].map((step) => log.findIndex((line) => line.startsWith(step)))

test("ship bumps, commits, tags, installs and only then pushes and releases", async (t) => {
  const f = await fixture(t)
  await writeFile(f.notes, NOTES)
  const url = "https://github.com/ship/test/releases/tag/v0.2.0"
  assert.deepEqual(await f.cut("0.2.0"), { branch: "master", tag: "v0.2.0", url })
  assert.equal(JSON.parse(await readFile(join(f.cwd, "package.json"), "utf8")).version, "0.2.0")
  assert.equal(f.git("log", "-1", "--format=%B").trimEnd(), NOTES.trimEnd(), "the notes file is the commit message")
  assert.equal(f.git("tag", "-l", "--format=%(contents)", "v0.2.0").trimEnd(), NOTES.trimEnd(), "and the annotated tag's")
  assert.equal(f.git("status", "--porcelain"), "")
  assert.match(await readFile(f.config, "utf8"), /releases\/0\.2\.0-bbbb/)
  const steps = order(f.log)
  assert.ok(steps.every((index) => index >= 0) && steps.every((index, at) => at === 0 || index > steps[at - 1]), f.log.join("\n"))
  assert.ok(f.log.at(-1).startsWith("gh release create v0.2.0") && f.log.at(-1).endsWith("--verify-tag --latest=true"), f.log.at(-1))
  assert.equal(f.state.title, "0.2.0: census by build", "the release's title is the commit's subject")
  assert.equal(f.state.notes, "# nextdcp 0.2.0\n\n## What's changed\n\nThe health read already split by build; the census did not, so an old\nbuild's note read as a current defect.\n", "and its notes the body under the version's heading")
  const published = (...args) => execFileSync("git", ["--git-dir", f.remote, ...args], { encoding: "utf8" }).trim()
  assert.equal(published("rev-parse", "master"), f.git("rev-parse", "HEAD").trim(), "the branch on origin is the version commit")
  assert.equal(published("rev-parse", "v0.2.0^{}"), f.git("rev-parse", "HEAD").trim(), "and so is the tag's target")
  assert.equal(published("cat-file", "-t", "v0.2.0"), "tag", "annotated, not lightweight")
})

test("ship refuses a wrong subject, a notes file without a blank line and a body, a dirty tree, a detached HEAD, an existing tag and the current version before touching anything", async (t) => {
  const f = await fixture(t), notes = f.notes, head = f.git("rev-parse", "HEAD")
  const notesAre = (text) => writeFile(notes, text)
  const refuse = (version, pattern) => assert.rejects(() => f.cut(version), pattern)
  await notesAre("0.3.0: another version\n\nbody\n")
  await refuse("0.2.0", /must start with "0\.2\.0: "/)
  await notesAre("0.2.0: \n\nbody\n")
  await refuse("0.2.0", /say what the version brings/)
  await notesAre("0.2.0: census by build\nThe notes begin at once.\n")
  await refuse("0.2.0", /blank line then a body.*it reads "0\.2\.0: census by build \/ The notes begin at once\."/)
  await notesAre("0.2.0: census by build\n\n \n")
  await refuse("0.2.0", /blank line then a body/)
  await notesAre(NOTES)
  await writeFile(join(f.cwd, "scratch.txt"), "uncommitted\n")
  await refuse("0.2.0", /uncommitted changes; commit them first:\n\?\? scratch\.txt/)
  await rm(join(f.cwd, "scratch.txt"))
  f.git("checkout", "--quiet", "--detach")
  await refuse("0.2.0", /HEAD is detached/)
  f.git("checkout", "--quiet", "master")
  f.git("tag", "v0.2.0")
  await refuse("0.2.0", /tag v0\.2\.0 already exists/)
  f.git("tag", "-d", "v0.2.0")
  await notesAre("0.1.0: again\n\nbody\n")
  await refuse("0.1.0", /already is 0\.1\.0/)
  assert.equal(f.git("rev-parse", "HEAD"), head)
  assert.equal(f.git("status", "--porcelain"), "")
  assert.ok(!f.log.some((line) => /^(git (add|commit|tag -a|push)|npm)/.test(line)), f.log.join("\n"))
})

test("a failed install leaves the version local and names how to finish or undo it", async (t) => {
  const f = await fixture(t)
  await writeFile(f.notes, NOTES)
  f.state.fail = "npm"
  await assert.rejects(() => f.cut("0.2.0"), /committed and tagged locally but neither installed nor pushed[\s\S]*git tag -d v0\.2\.0 and git reset --hard HEAD~1/)
  assert.equal(f.git("log", "-1", "--format=%s").trim(), "0.2.0: census by build")
  assert.equal(f.git("tag", "-l", "v0.2.0").trim(), "v0.2.0")
  assert.ok(!f.log.some((line) => line.startsWith("git push")))
})

test("a failed push keeps the host on the release and names the push", async (t) => {
  const f = await fixture(t)
  await writeFile(f.notes, NOTES)
  f.state.fail = "git push"
  await assert.rejects(() => f.cut("0.2.0"), /committed, tagged and running here but not pushed: its output is above\. Run git push origin master v0\.2\.0\./)
  assert.match(await readFile(f.config, "utf8"), /releases\/0\.2\.0-bbbb/)
})

test("a failed GitHub release keeps the version pushed and names the release by hand", async (t) => {
  const f = await fixture(t)
  await writeFile(f.notes, NOTES)
  f.state.fail = "gh release create"
  await assert.rejects(() => f.cut("0.2.0"), /committed, tagged, running here and pushed but not released on GitHub: its output is above\. Run npm run release:gh\./)
  const published = (...args) => execFileSync("git", ["--git-dir", f.remote, ...args], { encoding: "utf8" }).trim()
  assert.equal(published("rev-parse", "v0.2.0^{}"), f.git("rev-parse", "HEAD").trim(), "the tag is on origin, where a GitHub install reads the version")
  assert.match(await readFile(f.config, "utf8"), /releases\/0\.2\.0-bbbb/)
})

test("parseArgs takes a version, a notes file and nothing else", () => {
  assert.deepEqual(parseArgs(["0.2.0", "--notes-file", "notes.md"]), { version: "0.2.0", notesFile: "notes.md" })
  assert.deepEqual(parseArgs(["-F", "notes.md", "0.3.0-rc.1"]), { notesFile: "notes.md", version: "0.3.0-rc.1" })
  assert.deepEqual(parseArgs(["--help"]), { help: true })
  assert.throws(() => parseArgs(["0.2.0"]), /Needs --notes-file/)
  assert.throws(() => parseArgs(["--notes-file", "notes.md"]), /Needs the version/)
  assert.throws(() => parseArgs(["0.2.0", "--notes-file"]), /--notes-file needs a value/)
  assert.throws(() => parseArgs(["0.2.0", "0.2.1", "-F", "n"]), /Unexpected argument 0\.2\.1/)
  assert.throws(() => parseArgs(["0.2.0", "--force", "-F", "n"]), /Unknown option --force/)
})
