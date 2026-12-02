import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { parseArgs, publishRelease, releaseNotes, splitMessage } from "../scripts/publish.mjs"

const sha = "afa8cea".padEnd(40, "0")

/** A git/gh stand-in: one commit, an optional local tag and a release list; records every call. */
function fakeRepo({ version = "0.25.0", subject = "0.25.0: searchable reasoning tails", body = "- One\n- Two", tag = null, releases = [] } = {}) {
  const calls = [], notes = []
  const run = (file, args) => {
    calls.push([file, ...args])
    const [command, ...rest] = args
    if (file === "git" && command === "rev-parse") {
      if (rest[0] === "--verify" && rest[1] === "--quiet") {
        if (tag === null) throw new Error("rev-parse failed")
        return tag
      }
      return sha
    }
    if (file === "git" && command === "show") return rest[0] === "-s" ? `${subject}\0${body}\n` : JSON.stringify({ version })
    if (file === "gh" && command === "release" && rest[0] === "list") return JSON.stringify(releases.map((tagName) => ({ tagName })))
    if (file === "gh" && command === "release" && rest[0] === "create") {
      notes.push(readFileSync(rest[rest.indexOf("--notes-file") + 1], "utf8"))
      return `https://example.invalid/releases/${rest[1]}`
    }
    return ""
  }
  return { run, calls, notes }
}

const created = (repo) => repo.calls.filter((call) => call.at(-1).startsWith("--latest=") || call[1] === "tag" || call[1] === "push")

test("options default to HEAD and Latest; every flag parses alone, inline and together", () => {
  assert.deepEqual(parseArgs([]), { commit: "HEAD", latest: true })
  assert.deepEqual(parseArgs(["--commit", "be3ade6", "--title", "0.3.0: baseline", "--notes-file", "/tmp/n.md", "--no-latest"]),
    { commit: "be3ade6", title: "0.3.0: baseline", notesFile: "/tmp/n.md", latest: false })
  assert.deepEqual(parseArgs(["--commit=be3ade6", "--title=0.3.0: baseline", "--notes-file=/tmp/n.md", "--latest"]),
    { commit: "be3ade6", title: "0.3.0: baseline", notesFile: "/tmp/n.md", latest: true })
  assert.deepEqual(parseArgs(["--help"]), { help: true })
  assert.deepEqual(parseArgs(["-h"]), { help: true })
})

test("unknown, incomplete and conflicting options are refused by name", () => {
  assert.throws(() => parseArgs(["--force"]), /Unknown option --force/)
  assert.throws(() => parseArgs(["v0.25.0"]), /Unexpected argument v0.25.0/)
  assert.throws(() => parseArgs(["--title"]), /--title needs a value/)
  assert.throws(() => parseArgs(["--commit", ""]), /--commit needs a value/)
  assert.throws(() => parseArgs(["--latest", "--no-latest"]), /mutually exclusive/)
  assert.throws(() => parseArgs(["--latest=false"]), /Unexpected value for --latest/)
})

test("release notes carry the repository's heading over the commit body; messages split on the subject", () => {
  assert.equal(releaseNotes("0.25.0", "  - One\n- Two  \n"), "# nextdcp 0.25.0\n\n## What's changed\n\n- One\n- Two\n")
  assert.deepEqual(splitMessage("0.25.0: tails\0- One\n- Two\n"), { subject: "0.25.0: tails", body: "- One\n- Two" })
  assert.deepEqual(splitMessage("0.25.0: tails\0\n"), { subject: "0.25.0: tails", body: "" })
})

test("a version commit without a tag is tagged, pushed and published Latest with notes from its body", async () => {
  const repo = fakeRepo()
  assert.equal(await publishRelease({ commit: "HEAD", latest: true }, repo.run), `https://example.invalid/releases/v0.25.0`)
  assert.deepEqual(created(repo), [
    ["git", "tag", "v0.25.0", sha],
    ["git", "push", "origin", "refs/tags/v0.25.0"],
    ["gh", "release", "create", "v0.25.0", "--title", "0.25.0: searchable reasoning tails", "--notes-file", repo.calls.at(-1)[7], "--verify-tag", "--latest=true"],
  ])
  assert.equal(repo.notes[0], releaseNotes("0.25.0", "- One\n- Two"))
  assert.equal(dirname(dirname(repo.calls.at(-1)[7])), tmpdir(), "the notes are staged under the system temporary directory")
  assert.throws(() => readFileSync(repo.calls.at(-1)[7]), /ENOENT/, "and removed afterwards")
})

test("an existing tag at the commit is pushed, never recreated; --no-latest and explicit text are honoured", async () => {
  const repo = fakeRepo({ tag: sha, subject: "tails", body: "" })
  const options = { title: "0.25.0: tails", notesFile: join(tmpdir(), "nextdcp-publish-notes.md"), latest: false }
  await writeFile(options.notesFile, "# nextdcp 0.25.0\n\nHand-written.\n")
  try {
    await publishRelease(options, repo.run)
    assert.deepEqual(created(repo), [
      ["git", "push", "origin", "refs/tags/v0.25.0"],
      ["gh", "release", "create", "v0.25.0", "--title", "0.25.0: tails", "--notes-file", repo.calls.at(-1)[7], "--verify-tag", "--latest=false"],
    ])
    assert.equal(repo.notes[0], "# nextdcp 0.25.0\n\nHand-written.\n")
  } finally { await rm(options.notesFile, { force: true }) }
})

test("a misplaced tag, an existing release, a foreign subject, an invalid version and a missing notes file are refused before anything is created", async () => {
  const misplaced = fakeRepo({ tag: "b".repeat(40) })
  await assert.rejects(publishRelease({}, misplaced.run), /Tag v0.25.0 points at b{7}, not at afa8cea/)
  const published = fakeRepo({ releases: ["v0.25.0"] })
  await assert.rejects(publishRelease({}, published.run), /Release v0.25.0 already exists/)
  const untitled = fakeRepo({ subject: "Baseline, first commit" })
  await assert.rejects(publishRelease({}, untitled.run), /Title must start with "0.25.0:"; pass --title \(commit subject: "Baseline, first commit"\)/)
  const unversioned = fakeRepo({ version: "25" })
  await assert.rejects(publishRelease({}, unversioned.run), /Invalid version "25"/)
  const empty = fakeRepo({ body: "" })
  await assert.rejects(publishRelease({}, empty.run), /Commit afa8cea has no body; pass --notes-file/)
  await assert.rejects(publishRelease({ notesFile: join(tmpdir(), "nextdcp-publish-missing.md") }, empty.run), /ENOENT/)
  for (const repo of [misplaced, published, untitled, unversioned, empty]) {
    assert.deepEqual(created(repo), [], "no tag, push or release")
    assert.deepEqual(repo.calls.slice(0, 2), [["git", "rev-parse", "--verify", "HEAD^{commit}"], ["git", "show", `${sha}:package.json`]], "the version comes from the commit, not the checkout")
  }
})

test("a failed command's own message surfaces and the scratch notes are still removed", async () => {
  const repo = fakeRepo()
  const run = (file, args) => {
    if (args[1] !== "create") return repo.run(file, args)
    repo.calls.push([file, ...args])
    throw new Error("gh release create failed: HTTP 422: validation failed")
  }
  await assert.rejects(publishRelease({}, run), /gh release create failed: HTTP 422: validation failed/)
  assert.deepEqual(created(repo).map((call) => call[1]), ["tag", "push", "release"], "the tag was pushed before the create was attempted")
  assert.throws(() => readFileSync(repo.calls.at(-1)[7]), /ENOENT/)
})
