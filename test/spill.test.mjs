import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { batchText, gist, minute, planSpill, spillDir, spillFile, writeSpill } from "../src/spill.ts"
import { tokens } from "../src/tokens.ts"
import { measureWorking, parseHandoff, SPILL_KEPT } from "../src/working.ts"

const FILE = "/data/opencode/nextdcp/spill/ses.md", AT = "2026-12-21T10:05Z"
/** A state item of about the given weight, in whole words: its gist stays short whatever it weighs. */
const item = (weight) => `Fact ${"detail ".repeat(Math.ceil(weight * 4 / 7))}`
const handoff = (...state) => ({ archive: "Title: Spill\nConcluded this and ruled out that.",
  working: { objective: "Ship the spill", constraints: [], state, next: [], references: [] }, retiredConstraints: [], replaced: [] })
const measure = (working) => measureWorking(working, "next").size
const plan = (whole, budget = 2000, conclusions) => planSpill(whole, budget, "next", false, conclusions, FILE, AT)
const withEnv = async (home, run) => {
  const saved = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = home
  try { return await run() } finally { saved === undefined ? delete process.env.XDG_DATA_HOME : process.env.XDG_DATA_HOME = saved }
}

test("the plan moves the longest items first, the fewest that land the real rendered state — pointer counted — under the ceiling", () => {
  const heavy = item(1900), middle = item(300), light = "Fact: the cut re-judges the state under its own headings."
  const whole = handoff(middle, heavy, light)
  assert.ok(measure(whole.working) > 2000, "over the ceiling as sent")
  const landed = plan(whole)
  assert.deepEqual(landed.moved, [heavy], "the longest item alone lands it")
  assert.deepEqual(landed.handoff.working.state, [middle, light], "the kept items keep their order")
  assert.deepEqual(landed.handoff.working.spilled, { file: FILE, batches: [{ at: AT, gists: [gist(heavy)] }] })
  assert.equal(landed.size, measure(landed.handoff.working), "sized as the next context reads it, the pointer included")
  assert.ok(landed.size <= 2000 - 100, "with room under the ceiling")
  assert.ok(landed.size > measure({ ...whole.working, state: [middle, light] }), "the pointer has weight of its own")
  assert.deepEqual(landed.before, { size: measure(whole.working), rules: measureWorking(whole.working, "next").rules, note: 0, sections: measureWorking(whole.working, "next").sections }, "the state as sent, for a refusal")
  assert.deepEqual(landed.batch, { at: AT, gists: [gist(heavy)] })
})

test("the first count that lands is the plan, and the last hundred tokens under the ceiling are no landing", () => {
  // Three equal items: one gone still leaves the state over the ceiling less its margin; two land.
  const [one, two, three] = [item(1000), item(1000), item(1000)]
  const landed = plan(handoff(one, two, three))
  assert.deepEqual(landed.moved, [one, two], "two go, in their order")
  assert.deepEqual(landed.handoff.working.state, [three])
  assert.ok(measure({ ...landed.handoff.working, state: [one, two, three] }) > 2000)
  // Seven items of one weight: one gone leaves the state within the margin, which is no landing — a second goes.
  const even = Array.from({ length: 7 }, (_, at) => item(300))
  const oneGone = measure({ ...handoff(...even).working, state: even.slice(1),
    spilled: { file: FILE, batches: [{ at: AT, gists: [gist(even[0])] }] } })
  assert.ok(oneGone > 1900 && oneGone <= 2000, `one item gone leaves the state in the margin: ${oneGone}`)
  const shed = plan(handoff(...even))
  assert.deepEqual(shed.moved, [even[0], even[1]], "the margin costs a second item")
  assert.ok(shed.size <= 1900)
  // The ceiling is the one given: the same state under a tighter one gives up another item.
  const wide = handoff(item(1000), item(300), item(300), item(300))
  assert.equal(plan(wide, 2000).moved.length, 1)
  assert.equal(plan(wide, 1100).moved.length, 2)
})

test("no plan empties the state to save an edit whose weight sits elsewhere, and one item alone never spills", () => {
  const heavy = item(1990), light = "Fact: the cut re-judges the state."
  assert.ok(measure(handoff(heavy, light).working) > 2000)
  assert.equal(plan(handoff(heavy, light)), undefined, "the State block left behind would weigh under the floor")
  assert.equal(plan(handoff(heavy)), undefined, "one item: the pointer would outlive the state pointing at it")
  // The archive note is its own document under the ceiling (0.65.0): over on its own, it adds nothing to the
  // state — and no item moves for it. A spill is planned on the state's size alone.
  const note = `${"conclusion ".repeat(900)}`, small = handoff(light, "Fact: another")
  const weighed = measureWorking(small.working, "next", false, note)
  assert.ok(weighed.note > 2000 && weighed.size < 2000, `the note over on its own (~${weighed.note}), the state under the ceiling (~${weighed.size})`)
  assert.equal(plan(small, 2000, note), undefined, "the weight is the archive note's: no item moved brings it under")
})

test("the kept rules ride whole: the plan sizes the author's state alone and weighs the rules apart", () => {
  const rules = Array.from({ length: 12 }, (_, n) => ({ rule: `Keep lane ${n} open until its own check passes`, quote: `keep lane ${n} open until its own check passes` }))
  const base = handoff(item(1750), item(900), item(880))
  const whole = { ...base, working: { ...base.working, constraints: rules } }
  const before = measureWorking(whole.working, "next")
  const landed = plan(whole), after = measureWorking(landed.handoff.working, "next")
  assert.deepEqual(landed.handoff.working.constraints, rules, "the rules are not the spill's to move: only the user's words retire a rule")
  assert.deepEqual(landed.moved, [item(1750)], "the longest item alone lands it")
  assert.equal(landed.size, after.size, "sized on the author's state alone")
  assert.equal(landed.rules, before.rules, "the rules weighed apart, unchanged by the spill")
  assert.equal(landed.before.rules, before.rules)
  assert.ok(landed.size <= 2000 - 100, `the author's state lands: ${landed.size}`)
  assert.ok(tokens(after.rendered) > 2000, `the whole block would have been refused under a ceiling over it: ${tokens(after.rendered)}`)
  assert.ok(after.sections.every((section) => section.name !== "constraints"), "no lever to an author: the rules are no section of a refusal")
})

test("a spill is planned on the state alone: an archive note, however heavy, neither moves an item nor keeps one, and rides apart to the refusal and the digest alike", () => {
  const heavy = item(1900), middle = item(300), light = "Fact: the cut re-judges the state under its own headings."
  const note = `${"conclusion ".repeat(900)}`, whole = handoff(middle, heavy, light)
  const weighed = measureWorking(whole.working, "next", false, note)
  assert.ok(weighed.note > 2000, `the fixture: the note is over its own ceiling (~${weighed.note})`)
  const bare = plan(whole), withNote = plan(whole, 2000, note)
  assert.ok(bare, "the fixture: the state spills")
  assert.deepEqual({ ...withNote, note: 0, before: { ...withNote.before, note: 0 } }, bare, "the same plan, item for item, the note out of the comparison")
  assert.equal(withNote.note, weighed.note, "the note rides apart with the landed state, for the digest")
  assert.equal(withNote.before.note, weighed.note, "and with the state as sent, for a refusal when the write fails")
  assert.deepEqual(weighed.sections, measureWorking(whole.working, "next").sections, "no section of a heaviest line is the note's")
})

test("the pointer keeps the latest three batches of its file, and none of another file's", () => {
  const batch = (at) => ({ at, gists: [`Fact ${at}`] })
  const base = handoff(item(1990), item(200))
  const pointed = { ...base, working: { ...base.working, spilled: { file: FILE, batches: [batch("a"), batch("b"), batch("c")] } } }
  const landed = plan(pointed)
  assert.deepEqual(landed.handoff.working.spilled, { file: FILE, batches: [batch("b"), batch("c"), landed.batch] }, "the latest three: the new batch and the two before it")
  const elsewhere = plan({ ...base, working: { ...base.working, spilled: { file: "/elsewhere/ses.md", batches: [batch("z")] } } })
  assert.deepEqual(elsewhere.handoff.working.spilled, { file: FILE, batches: [elsewhere.batch] }, "a pointer to another file carries nothing: its batches are not where this one says")
  assert.equal(SPILL_KEPT, 3)
})

test("the pointer settles at the parse: an authored shell's batches follow the base's, a generated handoff carries the base's", () => {
  const batch = (at) => ({ at, gists: [`Fact ${at}`] })
  const prior = { file: FILE, batches: [batch("a"), batch("b"), batch("c")] }
  const base = { working: { ...handoff("Fact: base").working, spilled: prior } }
  const shell = (spilled) => JSON.stringify({ archive: "Title: Next\nConcluded the spill.", retiredConstraints: [],
    working: { objective: "Ship the spill", state: ["Fact: sent"], ...(spilled ? { spilled } : {}) } })
  const parsed = (raw, replace = true) => parseHandoff(raw, base, [], new Set(), [], replace).working
  assert.deepEqual(parsed(shell({ file: FILE, batches: [batch("c"), batch("d")] })).spilled, { file: FILE, batches: [batch("b"), batch("c"), batch("d")] }, "after the base's, deduped, the latest three")
  assert.deepEqual(parsed(shell({ file: FILE, batches: [] })).spilled, prior, "an empty pointer carries the base's")
  assert.deepEqual(parsed(shell()).spilled, prior, "an authored edit that sends none carries the base's, as it does its references")
  assert.deepEqual(parsed(shell({ file: FILE, batches: [batch("d")] }), false).spilled, prior, "a generated handoff's is not its to write")
  assert.deepEqual(parsed(shell({ file: "/other.md", batches: [batch("z")] })).spilled, { file: "/other.md", batches: [batch("z")] })
})

test("a gist names an item in a few words: its lead, its UNVERIFIED, its first path", () => {
  assert.equal(gist("The spill's plan is pure; the write happens only for an edit that stages, and for none refused"), "The spill's plan is pure")
  assert.equal(gist("one two three four five six seven eight nine ten eleven twelve"), "one two three four five six seven eight nine ten")
  assert.equal(gist("UNVERIFIED the retry lands until a re-run proves it"), "UNVERIFIED the retry lands until a re-run proves it")
  assert.equal(gist("The retry lands UNVERIFIED until a re-run"), "UNVERIFIED The retry lands UNVERIFIED until a re-run")
  assert.equal(gist("Test harness facts (test/runtime.test.mjs): the harness builds a controller"), "Test harness facts (test/runtime.test.mjs)", "a path the lead already holds is not said twice")
  assert.equal(gist("Settle the spill; the plan is /home/robin/projects/nextdcp/src/spill.ts"), "Settle the spill (/home/robin/projects/nextdcp/src/spill.ts)")
  assert.equal(gist("Settle the spill; the count is spill.ts:52"), "Settle the spill (spill.ts:52)")
  const long = "/home/robin/.local/share/opencode/nextdcp/spill/ses_aaaaaaaaaaaaaaaaaaaaaaaaaa/1.md"
  assert.ok(long.length > 48)
  assert.equal(gist(`Settle the spill; the file is ${long}`), `Settle the spill (…${long.slice(-45)})`)
})

test("a batch is one heading, its gists and its items numbered and verbatim", () => {
  assert.equal(minute(new Date("2026-12-21T10:05:09Z")), AT)
  assert.equal(batchText({ at: AT, gists: ["Fact one", "Fact two"] }, ["Fact one: verbatim", "line two\nFact two"]),
    `\n## ${AT} — 2 items\nGists: Fact one; Fact two\n1. Fact one: verbatim\n2. line two\nFact two\n`)
  assert.equal(batchText({ at: AT, gists: ["Fact one"] }, ["Fact one"]), `\n## ${AT} — 1 item\nGists: Fact one\n1. Fact one\n`)
})

test("the session's spill file sits under the plugin's data directory; an id that is no file name is refused", async () => {
  await withEnv("/xdg/data", () => {
    assert.equal(spillDir(), join("/xdg/data", "opencode", "nextdcp", "spill"))
    assert.equal(spillFile("ses_abc-123.md"), join(spillDir(), "ses_abc-123.md.md"))
    for (const bad of ["", "../ses", "a/b", "a b"]) assert.throws(() => spillFile(bad), /not a file name/, JSON.stringify(bad))
  })
})

test("a batch is appended to the session's file, opened once: the directory 0700, the file 0600, never deleted", async () => {
  const home = await mkdtemp(join(tmpdir(), "nextdcp-spill-"))
  try {
    await withEnv(home, async () => {
      const file = spillFile("ses"), batch = { at: AT, gists: ["Fact one", "Fact two"] }
      await writeSpill(file, "ses", batch, ["Fact one: verbatim", "Fact two: verbatim"])
      const first = await readFile(file, "utf8")
      assert.ok(first.startsWith("# nextdcp spilled state — session ses\n"), "the opening names the session")
      assert.ok(first.endsWith(batchText(batch, ["Fact one: verbatim", "Fact two: verbatim"])))
      assert.equal((await stat(file)).mode & 0o777, 0o600, "a state holds the user's words and their paths")
      assert.equal((await stat(spillDir())).mode & 0o777, 0o700)
      const later = { at: "2026-12-21T11:00Z", gists: ["Fact three"] }
      await writeSpill(file, "ses", later, ["Fact three: verbatim"])
      const text = await readFile(file, "utf8")
      assert.equal(text, first + batchText(later, ["Fact three: verbatim"]), "appended after what stood, the opening not repeated")
    })
  } finally { await rm(home, { recursive: true, force: true }) }
})

test("an item's weight is its token count, and the gist is always short beside it", () => {
  // Guards the fixtures above: whole words keep a gist at ten words however long the item.
  assert.ok(tokens(item(1950)) > 1800 && tokens(gist(item(1950))) <= 20, `${tokens(item(1950))} → ${tokens(gist(item(1950)))}`)
})
