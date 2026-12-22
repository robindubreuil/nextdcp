// ship — cut a version from a clean checkout and put it on this host in one go.
//
//   node scripts/ship.mjs <version> --notes-file <path>
//
// The notes file is the version commit's message and the annotated tag's, so its
// first line must start with "<version>: " over a blank line and a body — the
// GitHub release's title and notes. In order: bump package.json, commit, tag, run
// install:local — its typecheck and tests gate the switch — then push the branch
// and the tag and release the version on GitHub. Nothing leaves the machine until
// the release is tested and this host runs it. Exported helpers are unit-tested.

import { execFileSync } from "node:child_process"
import { readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { configDir, findConfig } from "./install.mjs"
import { publishRelease } from "./publish.mjs"

const USAGE = `Usage: node scripts/ship.mjs <version> --notes-file <path>

Cuts <version> from a clean, committed checkout: bumps package.json, commits and
tags it with the notes file, runs install:local, then pushes the branch and tag
and releases the version on GitHub.`

const VERSION = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/

/** Options from the command line; anything unknown or incomplete is refused. */
export function parseArgs(argv) {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true }
  const options = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--notes-file" || arg === "-F") {
      if (!argv[i + 1]) throw new Error(`${arg} needs a value`)
      options.notesFile = argv[++i]
    } else if (VERSION.test(arg) && !options.version) options.version = arg
    else throw new Error(arg.startsWith("-") ? `Unknown option ${arg}` : `Unexpected argument ${arg}`)
  }
  if (!options.version) throw new Error("Needs the version to cut")
  if (!options.notesFile) throw new Error("Needs --notes-file <path>")
  return options
}

/** The terminal watches the steps worth reading; the rest is captured. */
const inherit = (command, args, { cwd, show }) =>
  execFileSync(command, args, show ? { cwd, stdio: "inherit" } : { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })

/** What a failed step said; a step shown on the terminal has said it there. */
const reason = (error) => error.stderr?.toString().trim() || error.message.replace(/^Command failed: [^\n]*\n?/, "").trim() || "its output is above"

/**
 * The routine, run through `run` so a test can record it. Every refusal comes
 * before the commit and leaves the checkout as it was; a failure after it says
 * what is done and the one command that finishes or undoes it.
 */
export async function ship({ version, notesFile, cwd = process.cwd(), env = process.env, run = inherit }) {
  const call = (command, args, show = false) => run(command, args, { cwd, show })
  const git = (...args) => call("git", args)
  const message = resolve(cwd, notesFile)
  const notes = await readFile(message, "utf8")
  const [summary, blank, ...body] = notes.split("\n")
  const first = summary.trimEnd()
  if (!first.startsWith(`${version}: `) || !first.slice(version.length + 2).trim()) {
    throw new Error(`the notes file's first line must start with "${version}: " and say what the version brings; it reads "${first}"`)
  }
  if (blank?.trim() || !body.join("\n").trim()) {
    throw new Error(`the notes file needs a blank line then a body under its first line — the commit's subject and the GitHub release's notes; it reads "${first} / ${(blank ?? "").trim()}"`)
  }
  const tree = git("status", "--porcelain")
  if (tree.trim()) throw new Error(`the working tree has uncommitted changes; commit them first:\n${tree.trimEnd()}`)
  let branch
  try { branch = git("symbolic-ref", "--short", "HEAD").trim() } catch { throw new Error("HEAD is detached; check out the branch that publishes") }
  const tag = `v${version}`
  if (git("tag", "--list", tag).trim()) throw new Error(`tag ${tag} already exists`)
  const file = join(cwd, "package.json"), before = await readFile(file, "utf8")
  const current = JSON.parse(before).version
  if (current === version) throw new Error(`package.json already is ${version}`)
  const line = new RegExp(`^(\\s*"version":\\s*")${current.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(")`, "m")
  if (!line.test(before)) throw new Error(`package.json has no "version": "${current}" line to bump`)

  await writeFile(file, before.replace(line, `$1${version}$2`))
  try {
    git("add", "package.json")
    git("commit", "--quiet", "--file", message)
    git("tag", "-a", tag, "--file", message)
  } catch (error) {
    throw new Error(`committing or tagging ${version} failed: ${reason(error)}. Nothing was pushed; see git status.`, { cause: error })
  }
  const push = `git push origin ${branch} ${tag}`
  try {
    await call("npm", ["run", "install:local"], true)
  } catch (error) {
    throw new Error(`${version} is committed and tagged locally but neither installed nor pushed — install:local failed: ${reason(error)}. ` +
      `Fix it, then run npm run install:local and ${push}; or undo both with git tag -d ${tag} and git reset --hard HEAD~1.`, { cause: error })
  }
  const config = findConfig(configDir(env))
  if (!config || !(await readFile(config, "utf8")).includes(`releases/${version}-`)) {
    throw new Error(`${version} is committed and tagged locally but the configuration ${config ?? "was not found"} does not name its release. ` +
      `Switch it with npm run install:local, then ${push}.`)
  }
  try {
    call("git", ["push", "origin", branch, tag], true)
  } catch (error) {
    throw new Error(`${version} is committed, tagged and running here but not pushed: ${reason(error)}. Run ${push}.`, { cause: error })
  }
  let url
  try {
    url = await publishRelease({ commit: "HEAD", latest: true }, (command, args) => call(command, args).trim())
  } catch (error) {
    throw new Error(`${version} is committed, tagged, running here and pushed but not released on GitHub: ${reason(error)}. Run npm run release:gh.`, { cause: error })
  }
  return { branch, tag, url }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const options = parseArgs(process.argv.slice(2))
    if (options.help) console.log(USAGE)
    else {
      const { branch, tag, url } = await ship(options)
      console.log(`Shipped ${tag} on ${branch}; this host runs it.\nReleased on GitHub: ${url}`)
    }
  } catch (error) {
    console.error(`ship: ${error.message}`)
    process.exit(1)
  }
}
