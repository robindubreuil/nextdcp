import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const USAGE = `Usage: node scripts/publish.mjs [--commit <sha>] [--title <text>] [--notes-file <path>] [--latest | --no-latest]

Publishes a GitHub release for the version at <sha> (default HEAD), read from that
commit's package.json. The title defaults to the commit subject, which must start
with "<version>: "; the notes default to "# nextdcp <version>" over "What's changed"
and the commit body. Refuses an existing release or a tag pointing elsewhere, pushes
a missing lightweight tag first, and marks the release Latest unless --no-latest.`

const VERSION = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/

/** Options from the command line; anything unknown or incomplete is refused. */
export function parseArgs(argv) {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true }
  const options = { commit: "HEAD" }
  let latest
  for (let i = 0; i < argv.length; i++) {
    const cut = argv[i].indexOf("="), flag = cut < 0 ? argv[i] : argv[i].slice(0, cut)
    const value = (inline) => {
      if (inline === undefined && (argv[i + 1] === undefined || argv[i + 1] === "")) throw new Error(`${flag} needs a value`)
      return inline === undefined ? argv[++i] : inline
    }
    const inline = cut < 0 ? undefined : argv[i].slice(cut + 1)
    switch (flag) {
      case "--commit": options.commit = value(inline); break
      case "--title": options.title = value(inline); break
      case "--notes-file": options.notesFile = value(inline); break
      case "--latest": case "--no-latest":
        if (inline !== undefined) throw new Error(`Unexpected value for ${flag}`)
        if (latest !== undefined) throw new Error("--latest and --no-latest are mutually exclusive")
        latest = flag === "--latest"
        break
      default: throw new Error(flag.startsWith("-") ? `Unknown option ${flag}` : `Unexpected argument ${flag}`)
    }
  }
  return { ...options, latest: latest ?? true }
}

/** The subject and body of a `git show -s --format=%s%x00%b` record. */
export function splitMessage(raw) {
  const [subject, body = ""] = raw.split("\0")
  return { subject: subject.trim(), body: body.trim() }
}

/** The repository's notes shape: a version heading over "What's changed" and the commit's own notes. */
export function releaseNotes(version, body) {
  return `# nextdcp ${version}\n\n## What's changed\n\n${body.trim()}\n`
}

/** Runs a command without a shell; a failure surfaces the command's own stderr. */
export function commandRunner(file, args) {
  try { return execFileSync(file, args, { encoding: "utf8" }).trim() }
  catch (error) { throw new Error(`${file} ${args[0]} failed: ${String(error.stderr || error.message).trim()}`) }
}

function runOrNull(run, file, args) {
  try { return run(file, args) } catch { return null }
}

/** Publishes the version at a commit; every refusal comes before a tag or release is created. */
export async function publishRelease(options, run = commandRunner) {
  const sha = run("git", ["rev-parse", "--verify", `${options.commit ?? "HEAD"}^{commit}`])
  const { version } = JSON.parse(run("git", ["show", `${sha}:package.json`]))
  if (typeof version !== "string" || !VERSION.test(version)) throw new Error(`Invalid version ${JSON.stringify(version)} in package.json at ${sha.slice(0, 7)}`)
  const tag = `v${version}`
  const tagged = runOrNull(run, "git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`])
  if (tagged !== null && tagged !== sha) throw new Error(`Tag ${tag} points at ${tagged.slice(0, 7)}, not at ${sha.slice(0, 7)}`)
  if (JSON.parse(run("gh", ["release", "list", "--limit", "300", "--json", "tagName"])).some((release) => release.tagName === tag)) throw new Error(`Release ${tag} already exists`)
  const { subject, body } = splitMessage(run("git", ["show", "-s", "--format=%s%x00%b", sha]))
  const title = options.title ?? subject
  if (!title.startsWith(`${version}:`)) throw new Error(`Title must start with "${version}:"; pass --title (commit subject: ${JSON.stringify(subject)})`)
  const notes = options.notesFile ? (await readFile(options.notesFile, "utf8")).trim() : body ? releaseNotes(version, body) : ""
  if (!notes) throw new Error(`Commit ${sha.slice(0, 7)} has no body; pass --notes-file`)
  const scratch = await mkdtemp(join(tmpdir(), "nextdcp-publish-"))
  try {
    const notesFile = join(scratch, "notes.md")
    await writeFile(notesFile, notes.endsWith("\n") ? notes : notes + "\n")
    if (tagged === null) run("git", ["tag", tag, sha])
    run("git", ["push", "origin", `refs/tags/${tag}`])
    return run("gh", ["release", "create", tag, "--title", title, "--notes-file", notesFile, "--verify-tag", `--latest=${options.latest}`])
  } finally { await rm(scratch, { recursive: true, force: true }) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const options = parseArgs(process.argv.slice(2))
    if (options.help) console.log(USAGE)
    else console.log(`Published ${await publishRelease(options)}`)
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
