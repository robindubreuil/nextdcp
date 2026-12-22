import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { chmod, mkdtemp, mkdir, readdir, readFile, readlink, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import test from "node:test"
import { configDir, findConfig, installConfig, linkBin, prune } from "../scripts/install.mjs"

const CONFIG = `{
  "plugins": [
    { "package": "file:///home/user/.local/share/opencode/nextdcp/releases/0.17.1-05593d37dd9f5c6b", "options": {} }
  ]
}
`

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "nextdcp-install-test-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test("install swaps only the plugin URI and keeps a dated copy for rollback", async (t) => {
  const root = await fixture(t)
  const config = join(root, "opencode.json")
  await writeFile(config, CONFIG)
  assert.deepEqual(await installConfig(config, "file:///home/user/.local/share/opencode/nextdcp/releases/0.17.2-deadbeefcafe0000"),
    ["file:///home/user/.local/share/opencode/nextdcp/releases/0.17.1-05593d37dd9f5c6b"])
  const updated = await readFile(config, "utf8")
  assert.ok(updated.includes("0.17.2-deadbeefcafe0000") && updated.includes('"options": {}'), "only the URI changes")
  const backup = (await readdir(root)).find((name) => name.startsWith("opencode.json.bak-nextdcp-install-"))
  assert.equal(await readFile(join(root, backup), "utf8"), CONFIG)
})

test("install refuses to invent an entry and explains the one to add", async (t) => {
  const root = await fixture(t)
  const config = join(root, "opencode.json")
  await writeFile(config, '{ "plugins": [] }\n')
  await assert.rejects(() => installConfig(config, "file:///releases/0.17.2-deadbeefcafe0000"), /No nextdcp plugin entry found/)
  assert.equal(await readFile(config, "utf8"), '{ "plugins": [] }\n')
})

test("the configuration directory follows XDG and the registered document wins", async (t) => {
  assert.equal(configDir({ XDG_CONFIG_HOME: "/xdg/config" }, "/home/user"), join("/xdg/config", "opencode"))
  assert.equal(configDir({}, "/home/user"), join("/home/user", ".config", "opencode"))
  const root = await fixture(t)
  await writeFile(join(root, "opencode.json"), '{ "plugins": [] }\n')
  await writeFile(join(root, "opencode.jsonc"), '{ "plugins": ["file:///x/opencode/nextdcp/releases/0.5.0-abc"] }\n')
  assert.equal(findConfig(root), join(root, "opencode.jsonc"))
})

test("linkBin links, retargets and removes the ocq launcher across installs", async (t) => {
  const root = await fixture(t)
  const releases = join(root, "opencode", "nextdcp", "releases")
  const withCli = join(releases, "0.20.0-aaaa"), newer = join(releases, "0.20.1-bbbb"), legacy = join(releases, "0.19.0-cccc")
  for (const directory of [withCli, newer, legacy]) await mkdir(join(directory, "bin"), { recursive: true })
  await writeFile(join(withCli, "bin", "ocq.mjs"), "one")
  await writeFile(join(newer, "bin", "ocq.mjs"), "two")
  const env = { XDG_DATA_HOME: root }, link = join(root, ".local", "bin", "ocq")
  assert.deepEqual(await linkBin(pathToFileURL(withCli).href, env, "linux", root), { action: "linked", path: link })
  assert.equal(await readFile(link, "utf8"), "one")
  assert.equal((await linkBin(pathToFileURL(newer).href, env, "linux", root)).action, "linked")
  assert.equal(await readFile(link, "utf8"), "two")
  assert.deepEqual(await linkBin(pathToFileURL(legacy).href, env, "linux", root), { action: "removed", path: link }, "rollback drops the link")
  assert.ok(!existsSync(link))
  assert.equal(await linkBin(pathToFileURL(legacy).href, env, "linux", root), null, "nothing left to remove")
  await symlink(join(releases, "0.22.0-gone", "bin", "ocq.mjs"), link)
  assert.equal((await linkBin(pathToFileURL(newer).href, env, "linux", root)).action, "linked", "a dangling link we own is retargeted")
  assert.equal(await readFile(link, "utf8"), "two")
})

test("linkBin never touches an ocq it does not own", async (t) => {
  const root = await fixture(t)
  const releases = join(root, "opencode", "nextdcp", "releases")
  const release = join(releases, "0.20.0-aaaa")
  await mkdir(join(release, "bin"), { recursive: true })
  await writeFile(join(release, "bin", "ocq.mjs"), "mine")
  const env = { XDG_DATA_HOME: root, XDG_BIN_HOME: join(root, "bin") }, link = join(root, "bin", "ocq")
  await mkdir(join(root, "bin"))
  await writeFile(link, "user file")
  const foreign = pathToFileURL(release).href
  assert.deepEqual(await linkBin(foreign, env, "linux", root), { action: "kept", path: link, what: "a file" }, "a regular file is left alone, and said so")
  assert.equal(await readFile(link, "utf8"), "user file")
  await rm(link)
  await symlink(join(root, "nowhere"), link)
  assert.deepEqual(await linkBin(foreign, env, "linux", root), { action: "kept", path: link, what: `a dangling link to ${join(root, "nowhere")}` }, "a dangling foreign symlink is left alone, and named")
  assert.equal(await readlink(link), join(root, "nowhere"))
})

test("the kept line names a chain of links by every target and what it ends in", async (t) => {
  const root = await fixture(t)
  const releases = join(root, "opencode", "nextdcp", "releases"), release = join(releases, "0.20.0-aaaa")
  await mkdir(join(release, "bin"), { recursive: true })
  await writeFile(join(release, "bin", "ocq.mjs"), "mine")
  const env = { XDG_DATA_HOME: root, XDG_BIN_HOME: join(root, "bin") }, link = join(root, "bin", "ocq")
  const hop = join(root, "hop"), elsewhere = join(root, "elsewhere")
  await mkdir(join(root, "bin"))
  await mkdir(elsewhere)
  const kept = async () => (await linkBin(pathToFileURL(release).href, env, "linux", root)).what
  await symlink(elsewhere, link)
  assert.equal(await kept(), `a link to the directory ${elsewhere}`)
  await rm(link)
  await symlink(hop, link)
  await symlink(join(root, "nowhere"), hop)
  assert.equal(await kept(), `a dangling link through ${hop} to ${join(root, "nowhere")}`)
  await rm(hop)
  await symlink(join(release, "bin", "ocq.mjs"), hop)
  assert.equal(await kept(), `a link through ${hop} to ${join(release, "bin", "ocq.mjs")}`, "a link to a link ends at the launcher's real path")
  await rm(hop)
  await symlink(link, hop)
  assert.equal(await kept(), "a link in a loop")
  assert.equal(await readlink(link), hop, "nothing was touched")
})

test("linkBin declines windows and non-file URIs", async () => {
  assert.equal(await linkBin("https://example.com/x", {}, "linux", "/home/user"), null)
  assert.equal(await linkBin("not a url", {}, "linux", "/home/user"), null)
  assert.equal(await linkBin("file:///x", {}, "win32", "/home/user"), null)
})

const DAY = 86_400_000
const release = (version, n) => `${version}-${String(n).padStart(16, "0")}`
const document = (...specs) => `{\n  "plugins": [\n${specs.map((spec) => `    { "package": "${spec}", "options": {} }`).join(",\n")}\n  ]\n}\n`

/** A release directory (with a file inside, as a real one has), aged to `days` before `now`. */
async function staged(releases, name, now, days, launcher = false) {
  const directory = join(releases, name)
  await mkdir(join(directory, launcher ? "bin" : "src"), { recursive: true })
  await writeFile(join(directory, launcher ? "bin/ocq.mjs" : "src/index.ts"), "x")
  const when = new Date(now - days * DAY)
  await utimes(directory, when, when)
  return directory
}

test("prune keeps what is still named or young, and removes the rest", async (t) => {
  const root = await fixture(t), now = new Date("2026-12-22T12:00:00Z")
  const releases = join(root, "opencode", "nextdcp", "releases"), home = join(root, "config"), config = join(home, "opencode.json")
  await mkdir(releases, { recursive: true })
  await mkdir(home, { recursive: true })
  const spec = (name) => pathToFileURL(join(releases, name)).href
  const old = (name) => staged(releases, name, now, 40)
  const configured = release("0.52.0", 1), one = release("0.51.0", 2), two = release("0.50.0", 3), three = release("0.49.0", 4)
  const young = release("0.48.0", 5), stray = release("0.47.0", 6), fourth = release("0.46.0", 8)
  for (const name of [configured, one, two, three, stray, fourth]) await old(name)
  await staged(releases, young, now, 2)
  await writeFile(join(releases, "notes.txt"), "not ours")
  await mkdir(join(releases, "keep-me"))
  const stale = join(releases, ".staging-abc"), fresh = join(releases, ".staging-def")
  for (const directory of [stale, fresh]) await mkdir(directory)
  await utimes(stale, new Date(now - 2 * 3_600_000), new Date(now - 2 * 3_600_000))
  await utimes(fresh, new Date(now - 5 * 60_000), new Date(now - 5 * 60_000))
  await writeFile(config, document(spec(configured)))
  const backups = { "20261218-000000": release("0.44.0", 7), "20261219-000000": young, "20261220-000000": three, "20261221-000000": two, "20261222-000000": one }
  for (const [stamp, name] of Object.entries(backups)) await writeFile(`${config}.bak-nextdcp-install-${stamp}`, document(spec(name)))
  await writeFile(`${config}.bak-nextdcp-20261102`, document(spec(stray)))
  await writeFile(`${config}.bak-mimo-20261102`, document("github:x/mimo"))
  await writeFile(join(home, "opencode.jsonc"), document(spec(two), "https://example.invalid/other"))
  await writeFile(join(home, "AGENTS.md"), `says nothing of ${spec(stray)}`)

  const went = await prune(releases, config, spec(configured), now)
  went.releases.sort(), went.backups.sort()
  assert.deepEqual(went, {
    releases: [three, fourth, stray].sort(),
    backups: ["opencode.json.bak-nextdcp-install-20261218-000000", "opencode.json.bak-nextdcp-install-20261219-000000", "opencode.json.bak-nextdcp-install-20261220-000000"],
    staging: [".staging-abc"],
    dangling: [`opencode.json.bak-nextdcp-20261102 names the removed release ${stray}`],
    failed: [],
  })
  const onDisk = async (names) => (await readdir(releases)).filter((name) => names.includes(name)).sort()
  assert.deepEqual(await onDisk([configured, one, two, young]), [configured, one, two, young].sort(), "the configured release, both rollback steps and a young one stay")
  assert.deepEqual(await onDisk([three, fourth, stray, ".staging-abc"]), [], "an older backup's release, an unnamed one and a stale staging go")
  assert.deepEqual((await readdir(releases)).sort(), [".staging-def", "keep-me", "notes.txt", ...(await onDisk([configured, one, two, young]))].sort(), "a fresh staging and what is not ours are left alone")
  assert.deepEqual((await readdir(home)).filter((name) => name.includes("install")).sort(), ["opencode.json.bak-nextdcp-install-20261221-000000", "opencode.json.bak-nextdcp-install-20261222-000000"], "the two newest install backups are the rollback")
  for (const name of ["opencode.json.bak-nextdcp-20261102", "opencode.json.bak-mimo-20261102", "opencode.jsonc", "AGENTS.md"]) assert.ok(existsSync(join(home, name)), `${name} is not ours to touch`)
})

test("prune's boundaries are the release name and the two ages", async (t) => {
  const root = await fixture(t), now = new Date("2026-12-22T12:00:00Z")
  const releases = join(root, "releases"), config = join(root, "opencode.json")
  await mkdir(releases)
  await writeFile(config, document())
  const almost = await staged(releases, release("0.30.0", 1), now, 13 + 23 / 24), exact = await staged(releases, release("0.29.0", 2), now, 14)
  const oddly = await staged(releases, "0.28.0", now, 40), short = await staged(releases, "0.27.0-abc", now, 40)
  const link = join(releases, release("0.26.0", 3))
  await symlink(join(root, "elsewhere"), link)
  const went = await prune(releases, config, "github:x/nextdcp", now)
  assert.deepEqual(went, { releases: [release("0.29.0", 2)], backups: [], staging: [], dangling: [], failed: [] })
  assert.deepEqual((await readdir(releases)).sort(), [almost, oddly, short, link].map((path) => basename(path)).sort(),
    "stays: under 14 days old, not release-shaped, or not a directory")
})

test("prune keeps a configured release reached through another spelling of its path", async (t) => {
  const root = await fixture(t), now = new Date("2026-12-22T12:00:00Z")
  const data = join(root, "data"), releases = join(root, "releases"), config = join(root, "opencode.json")
  await mkdir(data)
  await symlink(data, releases)
  await writeFile(config, document())
  const configured = await staged(data, release("0.40.0", 1), now, 40), other = await staged(data, release("0.39.0", 2), now, 40)
  const went = await prune(releases, config, pathToFileURL(configured).href, now)
  assert.deepEqual(went, { releases: [release("0.39.0", 2)], backups: [], staging: [], dangling: [], failed: [] })
  assert.ok(existsSync(configured), "the release the configuration names now is kept, however its path is spelled")
})

test("prune reports a removal that fails and goes on", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("needs a POSIX non-root user: permissions do not bind root")
  const root = await mkdtemp(join(tmpdir(), "nextdcp-install-test-")), now = new Date("2026-12-22T12:00:00Z")
  const releases = join(root, "releases"), config = join(root, "opencode.json")
  await mkdir(releases)
  await writeFile(config, document())
  const stuck = await staged(releases, release("0.30.0", 1), now, 40), loose = await staged(releases, release("0.29.0", 2), now, 40)
  await chmod(stuck, 0o500)
  // One hook, in this order: the directory has to be writable again before the tree can go.
  t.after(async () => { await chmod(stuck, 0o700).catch(() => {}); await rm(root, { recursive: true, force: true }) })
  const went = await prune(releases, config, "https://example.invalid/nextdcp", now)
  assert.deepEqual(went, { releases: [release("0.29.0", 2)], backups: [], staging: [], dangling: [], failed: [`could not remove ${stuck} (EACCES)`] })
  assert.ok(existsSync(stuck) && !existsSync(loose), "the one that could go went; the other is still there and said so")
})

test("the install prints what it pruned and a rollback it has checked", async (t) => {
  const root = await fixture(t)
  const releases = join(root, "opencode", "nextdcp", "releases"), config = join(root, "config", "opencode", "opencode.json"), bin = join(root, "bin")
  await mkdir(join(releases, ".."), { recursive: true })
  await mkdir(dirname(config), { recursive: true })
  const spec = (name) => pathToFileURL(join(releases, name)).href
  await staged(releases, release("0.52.0", 1), new Date(), 0, true)
  const rollback = await staged(releases, release("0.51.0", 3), new Date(), 40, true)
  await staged(releases, release("0.30.0", 2), new Date(), 40, true)
  await writeFile(config, document(spec(release("0.51.0", 3))))
  const script = fileURLToPath(new URL("../scripts/install.mjs", import.meta.url))
  const output = execFileSync(process.execPath, [script, spec(release("0.52.0", 1))],
    { encoding: "utf8", env: { ...process.env, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: root, XDG_BIN_HOME: bin } })
  assert.match(output, /^Installed: .*0\.52\.0-0*1\n/m)
  if (process.platform !== "win32") {
    assert.match(output, new RegExp(`^ocq CLI: ${bin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/ocq\n`, "m"))
    assert.equal(await readFile(join(bin, "ocq"), "utf8"), "x", "the launcher points at the release installed before anything was pruned")
    assert.equal(await readlink(join(bin, "ocq")), join(releases, release("0.52.0", 1), "bin", "ocq.mjs"))
  }
  assert.match(output, /^Pruned: 1 release\n/m)
  assert.match(output, new RegExp(`^Previous \\(rollback\\): .*${release("0.51.0", 3)}$`, "m"), "the rollback is said after pruning, with nothing against it")
  assert.ok(existsSync(rollback) && !existsSync(join(releases, release("0.30.0", 2))))
})
