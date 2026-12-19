import assert from "node:assert/strict"
import test from "node:test"
import { CATALOG_HEADER, eraAt, erasOf, formatCatalog, formatCatalogEntry, formatObjective } from "../src/catalog.ts"
import { nearObjective } from "../src/working.ts"
import { formatSpan } from "../src/time.ts"

const lane = (name, status = "active") => ({ lane: name, status })
const state = (objective, lanes = []) => ({ objective, constraints: [], state: [], next: [], references: [], lanes })
const entry = (id, working, extra = {}) => ({ id, note: `note ${id}`, ...(working ? { working } : {}), ...extra })
const ids = (eras) => eras.map((era) => era.entries.map((one) => one.id).join(","))
const blocks = (entries) => formatCatalog(entries).split("\n\n").slice(1)
const lines = (entries, at) => blocks(entries)[at].split("\n")

const A = "Implement bounded working memory for the plugin"
const A2 = "Build the plugin's bounded working memory"
const B = "Implement the Debian installer's bounded working memory"
const C = "Ship the Debian installer to the board"

test("erasOf splits at a far objective, keeps a rewrite, and joins on the era's anchor", () => {
  assert.ok(nearObjective(A, A2) && nearObjective(A, B) && nearObjective(B, C), "three rewordings of a goal")
  assert.ok(!nearObjective(A, C) && !nearObjective(A, "") && !nearObjective(A, "the of and"), "a new goal, and an objective without significant words, is near nothing")
  assert.deepEqual(ids(erasOf([entry("E1", state(A)), entry("E2", state(A2))])), ["E1,E2"], "a rewrite stays in its era")
  assert.deepEqual(ids(erasOf([entry("E1", state(A)), entry("E2", state(C))])), ["E1", "E2"], "a far objective opens an era")
  assert.deepEqual(ids(erasOf([entry("E1", state(B)), entry("E2", state(A)), entry("E3", state(C))])), ["E1,E2,E3"], "near the era's anchor though far from its predecessor")
  assert.deepEqual(ids(erasOf([entry("E1", state(A)), entry("E2", state(C)), entry("E3", state(A2))])), ["E1", "E2", "E3"], "far from its era and its predecessor, an objective opens one even near a closed era's anchor")
  assert.deepEqual(ids(erasOf([entry("E1", state(A)), entry("E2", state(B)), entry("E3", state(C))])), ["E1,E2,E3"], "an era may walk: each episode near the one before it")
  assert.equal(erasOf([entry("E1", state(A2)), entry("E2", state(A))])[0].objective, A2, "the era line is the goal as its first episode stated it")
})

test("erasOf reads the chain in id order and lets a record without a state continue its run", () => {
  const chain = [entry("E3", state(A2)), entry("E1", state(A)), entry("E2")]
  assert.deepEqual(ids(erasOf(chain)), ["E1,E2,E3"], "sorted by age; a record without an objective joins no boundary")
  assert.deepEqual(ids(erasOf([entry("E1", state(A)), entry("E2"), entry("E3", state(C))])), ["E1,E2", "E3"], "the objective before a state-less record still faces the next one")
  const head = erasOf([entry("E1"), entry("E2", state(A))])
  assert.deepEqual(ids(head), ["E1", "E2"], "episodes from before states were kept keep a line of their own")
  assert.equal(head[0].objective, undefined)
  assert.equal(head[1].before, undefined, "nothing precedes the chain's first state")
})

test("an era knows the state it started from", () => {
  const middle = state(A2), second = state(C)
  const eras = erasOf([entry("E1", state(A)), entry("E2", middle), entry("E3"), entry("E4", second), entry("E5", state(C))])
  assert.deepEqual(ids(eras), ["E1,E2,E3", "E4,E5"])
  assert.equal(eras[0].before, undefined, "nothing precedes the chain's first state")
  assert.equal(eras[1].before, middle, "the last state before the era, skipping records without one")
})

test("a lane keeps its identity across a rename; episodes sit under the lane active at their cut or closing it", () => {
  const notes = "Write the release notes", report = "Report to the user"
  const chain = [
    entry("E1", state(A, [lane(notes), lane(report, "pending")])),
    entry("E2", state(A, [lane("Write the release notes for npm"), lane(report, "pending")])),
    entry("E3", state(A, [lane(notes, "done"), lane(report, "pending")])),
    entry("E4", state(A, [lane(notes, "done"), lane(report, "pending")])),
    entry("E5", state(A, [lane(report, "pending")])),
    entry("E6"),
  ]
  assert.deepEqual(lines(chain, 0), [
    `Objective E1–E6 (6 episodes): ${A}`,
    `  pending  ${report}  (no episode yet)`,
    "  done  Write the release notes  (E1–E3 | 3 episodes)",
    "  under no lane: 3 episodes",
    "  episodes: recall id=catalog objective E6",
  ], "one line per lane: its latest status and wording; the closing episode counts once, a later restated done does not; a cut under no open lane is unlaned; a lane the last plan still names carries no mark — a later record without a state is no plan")
})

test("the column says what became of an open lane: let go by a later plan, left open at a past objective's end, or carried", () => {
  const notes = "Write the release notes", report = "Report to the user", draft = "Draft the announcement"
  const chain = [
    entry("E1", state(A, [lane(notes), lane(report, "pending"), lane(draft)])),
    entry("E2", state(A, [lane(notes), lane(report, "pending")])),
    entry("E3"),
    entry("E4", state(C, [lane("Write the release notes for npm"), lane("Install on the board"), lane(draft)])),
    entry("E5"),
  ]
  const eras = erasOf(chain)
  assert.deepEqual(eras[0].after, ["Write the release notes for npm", "Install on the board", draft], "a past era knows every lane named after it")
  assert.equal(eras[1].after, undefined, "the last era has none after it")
  assert.deepEqual(lines(chain, 1), [
    `Objective E1–E3 (3 episodes): ${A}`,
    `  active  ${notes}  (E1–E2 | 2 episodes)`,
    `  open when the objective ended (pending)  ${report}  (no episode yet)`,
    `  left the plan at E2 (active)  ${draft}  (E1 | 1 episode)`,
    "  under no lane: 1 episode",
    "  episodes: recall id=catalog objective E3",
  ], "a lane the next era names again, under a wording the plan joins, is carried and unmarked; one no later episode names was left open at the objective's end; one let go mid-era says at which plan, whatever came later")
  assert.deepEqual(lines(chain, 0).slice(1, 3), [
    "  active  Write the release notes for npm  (E4 | 1 episode)",
    "  active  Install on the board  (E4 | 1 episode)",
  ], "the live lanes of the last era carry no mark")
  assert.ok(formatObjective(eras[0]).split("\n").includes(`  open when the objective ended (pending)  ${report}  (no episode yet)`), "the era view carries the same column")
  const { lanes, ...bare } = state(A)
  assert.ok(bare.objective && !("lanes" in bare), "a state as an edit that emptied the list is stored: no lanes key")
  const wiped = [entry("E1", state(A, [lane(notes), lane(report, "pending")])), entry("E2", bare)]
  assert.deepEqual(lines(wiped, 0).slice(1, 3), [
    `  left the plan at E2 (active)  ${notes}  (E1 | 1 episode)`,
    `  left the plan at E2 (pending)  ${report}  (no episode yet)`,
  ], "a plan that names nothing let every open lane go")
})

test("a lane done before the era is never credited to one of its episodes", () => {
  const notes = "Write the release notes"
  const closed = [entry("E0", state(A, [lane(notes, "done")])), entry("E1", state(C, [lane(notes, "done")]))]
  assert.deepEqual(lines(closed, 0), [`Objective E1 (1 episode): ${C}`, "  done  Write the release notes  (closed before this era)", "  under no lane: 1 episode", "  episodes: recall id=catalog objective E1"])
  const reopened = [...closed, entry("E2", state(C, [lane(notes)])), entry("E3", state(C, [lane(notes, "done")]))]
  assert.equal(lines(reopened, 0)[1], "  done  Write the release notes  (E2–E3 | 2 episodes)", "reopened: from the episode that reopened it to the one that closed it again")
  const fresh = [entry("E1", state(C, [lane(notes, "pending")])), entry("E2", state(C, [lane(notes, "done")]))]
  assert.equal(erasOf(fresh)[0].before, undefined)
  assert.equal(lines(fresh, 0)[1], "  done  Write the release notes  (E2 | 1 episode)", "closed inside the era: the episode that closed it")
})

test("lanes join as the plan joins them: the exact wording first, a unique loose match, else a new lane", () => {
  const plan = (names) => state(A, names.map((name) => lane(name)))
  const chain = [
    entry("E1", plan(["Ship catalog", "Ship catalog tests"])),
    entry("E2", plan(["Ship catalog tests"])),
    entry("E3", plan(["Ship catalog"])),
    entry("E4", plan(["Ship catalog tests for pages"])),
  ]
  assert.deepEqual(lines(chain, 0).slice(1, 4), [
    "  active  Ship catalog tests for pages  (E4 | 1 episode)",
    "  left the plan at E4 (active)  Ship catalog  (E1–E3 | 2 episodes)",
    "  left the plan at E3 (active)  Ship catalog tests  (E1–E2 | 2 episodes)",
  ], "two near names in one state stay apart, most recently kept first; an exact wording rejoins its own lane over a newer loose match; a name matching two lanes opens one, and the two it left say at which plan")
})

test("formatObjective lists an era's episodes newest first under their lane, unlaned ones last", () => {
  const own = formatSpan(1_000, 2_000), last = formatSpan(2_500, 3_000)
  const chain = [
    entry("E1", state(A, [lane("Write the release notes")]), { title: "Alpha", start: 1_000, end: 2_000 }),
    entry("E2", state(A, [lane("Write the release notes for npm")]), { title: "Beta" }),
    entry("E3", state(A, [lane("Report to the user", "pending")]), { start: 2_500, end: 3_000 }),
  ]
  const era = erasOf(chain)[0]
  assert.equal(formatObjective(era), [
    `Objective E1–E3 (3 episodes, ${formatSpan(1_000, 3_000)}): ${A}`,
    "Episodes newest first, each under the lane it was cut under; one episode's note: recall id=catalog E<n>.",
    "  pending  Report to the user  (no episode yet)",
    "  left the plan at E3 (active)  Write the release notes for npm  (E1–E2 | 2 episodes)",
    "    E2 — Beta",
    `    E1 — Alpha (${own})`,
    "  under no lane: 1 episode",
    `    E3 — (native summary) (${last})`,
  ].join("\n"), "the era's span runs from its earliest start to its latest end, an untimed episode between them not blocking it; a title-less entry says so")
  const plain = erasOf([entry("E1"), entry("E2", undefined, { title: "Only a title", note: "n2" })])[0]
  assert.equal(formatObjective(plain), [`Objective E1–E2 (2 episodes): (none recorded)`, "Episodes newest first; one episode's note: recall id=catalog E<n>.", "    E2 — Only a title", "    E1 — (native summary)"].join("\n"), "an era from before lanes lists its episodes directly")
})

test("eraAt names an era by any of its episodes, so a drill line stays runnable as the era grows", () => {
  const chain = [entry("E1", state(A)), entry("E2", state(A2)), entry("E3", state(C))]
  for (const id of ["E1", "E2"]) assert.deepEqual(ids([eraAt(chain, id)]), ["E1,E2"], id)
  assert.deepEqual(ids([eraAt(chain, "E3")]), ["E3"])
  assert.equal(eraAt(chain, "E9"), undefined)
  assert.equal(eraAt(chain, "E0"), undefined, "an id before the chain's first episode is no era")
})

test("formatCatalog is the hierarchy, newest era first, one block per era; all is every whole note", () => {
  const chain = [
    entry("E1", state(A)),
    entry("E2", state(A2)),
    entry("E3", state(C)),
    entry("E4"),
  ]
  const compact = formatCatalog(chain)
  assert.equal(compact.split("\n")[0], CATALOG_HEADER, "the header names every view")
  assert.deepEqual(compact.split("\n\n").slice(1).map((block) => block.split("\n")[0]), [`Objective E3–E4 (2 episodes): ${C}`, `Objective E1–E2 (2 episodes): ${A}`], "newest era first, a blank line between eras")
  assert.doesNotMatch(compact, /note E/, "the summary carries no note bodies")
  assert.equal(formatCatalog(chain, "all"), [CATALOG_HEADER, ...["E4", "E3", "E2", "E1"].map((id) => `${id} — (native summary)\nnote ${id}`)].join("\n\n"), "all: every note newest first")
  assert.equal(formatCatalogEntry({ id: "E7", title: "Recall fixes", start: 1_000, end: 2_000, note: "whole" }), `E7 — Recall fixes (${formatSpan(1_000, 2_000)})\nwhole`, "an entry fetch is its label and whole note")
  assert.equal(formatCatalog([]), CATALOG_HEADER, "no entry, no block")
})

test("a long or multi-line name reads as one line of at most 200 characters, never split inside a character", () => {
  const head = `Objective E1 (1 episode): `, tail = `  (no episode yet)`
  const shown = (name) => {
    const [era, laneName] = formatCatalog([entry("E1", state(name, [lane(name, "pending")]))]).split("\n\n")[1].split("\n")
    return [era.slice(head.length), laneName.slice("  pending  ".length, -tail.length)]
  }
  const [full, fullLane] = shown("x".repeat(250))
  assert.equal(full, `${"x".repeat(199)}…`, "199 characters and the ellipsis")
  assert.equal([...full].length, 200)
  assert.equal(fullLane, full, "a lane name is clipped the same way")
  const [words] = shown("word ".repeat(60).trim())
  assert.equal(words, `${"word ".repeat(39)}word…`, "200 characters: 39 whole words and the start of the next, then the ellipsis")
  const [wide, wideLane] = shown(`${"x".repeat(198)}😀😀 tail`)
  assert.ok(wide === `${"x".repeat(198)}😀…` && wideLane === wide, "the cut lands between characters, not inside a surrogate pair")
  const [flat, flatLane] = shown("Fix the catalog.\n  Then the lanes.\t")
  assert.ok(flat === "Fix the catalog. Then the lanes." && flatLane === flat, "line breaks and runs of spaces cannot forge catalog lines")
})

test("a long archive pages instead of dropping: compact stays one block, the all view carries every note", () => {
  const many = Array.from({ length: 40 }, (_, index) => ({ id: `E${index + 1}`, note: `n${index + 1}` }))
  assert.deepEqual(formatCatalog(many).split("\n\n"), [CATALOG_HEADER, "Objective E1–E40 (40 episodes): (none recorded)\n  under no lane: 40 episodes\n  episodes: recall id=catalog objective E40"], "forty episodes from before states: one era, four lines")
  const all = formatCatalog(many, "all").split("\n\n")
  assert.equal(all.length, 41, "the header, then forty whole notes")
  assert.ok(all.slice(1).every((block, at) => block === `E${40 - at} — (native summary)\nn${40 - at}`), "every note, newest first")
})

test("formatCatalog names allocated-but-never-committed ids as gaps, not corruption", () => {
  const note = (id) => ({ id, note: "body" })
  const gap = (ids) => `Missing ids: ${ids} — allocated but never committed (failed cycles before reservations, or reverted branches)`
  const second = (notes, view) => formatCatalog(notes, view).split("\n\n")[1]
  assert.equal(second([note("E1"), note("E3")]), gap("E2"), "a hole between committed ids names the missing id, after the header")
  assert.equal(second([note("E1"), note("E3")], "all"), gap("E2"), "the all view carries the same labeled line")
  assert.equal(second([note("E1"), note("E3"), note("E5")]).split("\n")[0], gap("E2, E4"), "every hole in range is named")
  const era = (notes) => second(notes).split("\n")[0]
  assert.equal(era([note("E1"), note("E2")]), "Objective E1–E2 (2 episodes): (none recorded)", "contiguous ids add no line")
  assert.equal(era([note("E1")]), "Objective E1 (1 episode): (none recorded)", "a single entry cannot show a gap")
  assert.equal(era([note("E1"), note("E9")]), "Objective E1–E9 (2 episodes): (none recorded)", "a range dwarfing the entries reads as non-sequential ids, not gaps")
})
