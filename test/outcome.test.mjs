import assert from "node:assert/strict"
import test from "node:test"
import { CLASSES, dropped, dropReason, head, read, reasons, refusal, REFUSALS } from "../src/outcome.ts"
import { LANGUAGE_FAILURE, NOTE_LEVER } from "../src/working.ts"

// A staged result as the runtime writes it: its opening, the edit's validation,
// the digest of the merged state, the notes, and how to go on.
const STAGED = "Prepared: the compact state is staged at this step boundary."
const NEXT = " Continue with your next tool call: the cut lands there and newer work stays live."
const VALIDATED = `${STAGED} Validated working-state edit staged —`

test("read: the opening that places a result in its class", () => {
  assert.deepEqual(read(`${VALIDATED} Merged state: 1 state, 0 next, 0 kept rules, ~100 tokens.${NEXT}`, "completed"), { class: "staged", notes: [], why: [] })
  // Builds before 0.35.0 staged a cut under other openings.
  for (const opening of ["Requested:", "Checkpointing now", "The budget gate is already open"]) {
    assert.equal(read(`${opening} the cut lands at your next step.`, "completed").class, "staged", opening)
  }
  assert.deepEqual(read("Not admitted: the merged state is ~4100 tokens, above the 4000 ceiling by ~100: cut at least ~200, more rather than less; heaviest: state ~3000 (3 items). Nothing was truncated or requested.", "completed"),
    { class: "size", notes: [], why: [] })
  assert.deepEqual(read("Not admitted: checkpointing needs an active round without a staged revert.", "completed"),
    { class: "refused", notes: [], why: ["refused: checkpointing needs an active round without a staged revert"] })
  assert.deepEqual(read("Not admitted: Invalid constraint retirement. Nothing was truncated or requested.", "completed"),
    { class: "refused", notes: [], why: ["refused: Invalid constraint retirement"] })
  // 0.47.0: what a refusal ends with says what was kept or still stands, never why: left unread.
  // The head stays the schema's opening, as ever: a reason's class, gathered across builds.
  const editRefused = { class: "refused", notes: [], why: ["refused: Invalid checkpoint edit schema"] }
  assert.deepEqual(read("Not admitted: Invalid checkpoint edit schema: state must be a string list. Nothing of this edit was kept: send it whole again.", "completed"), editRefused)
  assert.deepEqual(read("Not admitted: Invalid checkpoint edit schema: state must be a string list. Nothing of this edit was kept: send it whole again. The earlier staged edit stands and its cut lands at your next step.", "completed"), editRefused)
  assert.deepEqual(read("Not admitted: Invalid checkpoint edit schema: state must be a string list. Nothing of this edit was kept: send it whole again. Nothing carries from the edit refused earlier: its round ended or a cut landed.", "completed"), editRefused)
  assert.deepEqual(read("Not admitted: provide a working-state edit object, or {} for compactor generation.", "completed"),
    { class: "refused", notes: [], why: ["refused: provide a working-state edit object"] })
  assert.deepEqual(read("Not admitted:", "completed"), { class: "refused", notes: [], why: ["refused: no reason given"] })
  assert.deepEqual(read("Already pending: a compaction is running. No additional checkpoint was requested.", "completed"),
    { class: "pending", notes: [], why: ["pending: a compaction is running"] })
  assert.deepEqual(read("Failed: the conversation could not be read, so no checkpoint was requested.", "completed"),
    { class: "failed", notes: [], why: ["failed: the conversation could not be read"] })
})

test("read: a call that failed by its error", () => {
  assert.deepEqual(read("", "error", "tool.execution", "- working.constraints[]: Expected object\n- state[0]: Expected string\n- state[1]: Expected string"),
    { class: "failed", notes: [], why: ["failed: invalid arguments: working.constraints[]: Expected object; state[]: Expected string"] },
    "an invalid-argument error by the fields it names, their indices folded and repeated once")
  assert.deepEqual(read("", "error", "provider.transport", "Connection lost while reading the response"),
    { class: "failed", notes: [], why: ["failed: provider.transport: Connection lost while reading the response"] })
  assert.deepEqual(read("the tool's own words", "error", "aborted", ""), { class: "failed", notes: [], why: ["failed: aborted: the tool's own words"] })
  assert.deepEqual(read(null, "error"), { class: "failed", notes: [], why: ["failed: no error recorded"] })
  // The host ties the two — a completed row carries no error —; an error recorded is read as one.
  assert.deepEqual(read("", "completed", "provider.transport", "Connection lost"), { class: "failed", notes: [], why: ["failed: provider.transport: Connection lost"] })
})

test("read: a result this reader cannot place", () => {
  assert.deepEqual(read("Something else entirely, with a tail", "completed"), { class: "unknown", notes: [], why: ["unknown: Something else entirely"] })
  assert.deepEqual(read(null, "completed"), { class: "unknown", notes: [], why: ["unknown: completed"] })
  assert.deepEqual(read({ text: "an object" }, null), { class: "unknown", notes: [], why: ["unknown: no status"] })
  assert.deepEqual(read("", "running"), { class: "unknown", notes: [], why: ["unknown: running"] })
  for (const text of ["Not admitted: x", "Already pending: x", "Failed: x", "anything"]) assert.ok(CLASSES.includes(read(text, "completed").class), text)
})

test("read: the notes a staged result carries, and what they blame", () => {
  const staged = (notes) => read(`${VALIDATED}${notes}${NEXT}`, "completed")
  assert.deepEqual(staged(" Merged state: 2 state, 1 next, 3 kept rules, ~900 tokens. 1 standing rule re-sent — already kept; send only new rules."),
    { class: "staged", notes: ["resent"], why: [] })
  assert.deepEqual(reasons(staged(" Merged state: 2 state, 1 next, 3 kept rules, ~900 tokens. 1 standing rule re-sent — already kept; send only new rules.")),
    ["note: standing rules re-sent, already kept"])
  assert.deepEqual(reasons(staged(" Merged state: 9 state, 0 next, 0 kept rules, ~1500 tokens. Above the ~1k target: move reference detail into a file.")),
    ["note: state above target"])
  assert.deepEqual(reasons(read(`${STAGED} Re-staged over the earlier call of this round: this call's boundary and edit replace it. Validated working-state edit staged — Merged state: 1 state, 0 next, 0 kept rules, ~100 tokens.${NEXT}`, "completed")),
    ["note: re-staged over the earlier call of the round"])
  assert.deepEqual(reasons(read(`${STAGED} Built over the refused edit of this round: the archive and the objective carry from it. Validated working-state edit staged — Merged state: 1 state, 0 next, 0 kept rules, ~100 tokens.${NEXT}`, "completed")),
    ["note: built over the refused edit of the round"])
  const archive = staged(" Merged state: 1 state, 0 next, 0 kept rules, ~100 tokens. Archive note: 410 words, at least twice the 150-word target — kept as sent, and the next context shows it whole.")
  assert.deepEqual(archive, { class: "staged", notes: ["archiveLong"], why: [] })
  assert.deepEqual(reasons(archive), ["note: archive note long, twice its target"])

  // An edit that staged nothing is a reason by itself; the two notes read entry by entry are none.
  const notStaged = read(`${STAGED} Edit not staged: The base checkpoint changed. The compactor will generate from the staged boundary.${NEXT}`, "completed")
  assert.deepEqual(notStaged, { class: "staged", notes: ["editNotStaged"], why: ["edit not staged: The base checkpoint changed"] })
  assert.deepEqual(reasons(notStaged), ["edit not staged: The base checkpoint changed"])
  // A regenerate keeps the validated edit as the round's base: a note, so a retry in part can be counted.
  const kept = read(`${STAGED} Edit not staged: the bash beside it is not a file edit or write. The compactor will generate from the staged boundary. Your edit is kept for this round: send the checkpoint again as the only call of your next step, in part or whole — what you leave out carries from it; {} drops it, and any other tool call lands the cut here, the compactor generating. Not yet committed; archived evidence becomes recallable after the cut.`, "completed")
  assert.deepEqual(kept, { class: "staged", notes: ["editNotStaged", "kept"], why: ["edit not staged: the bash beside it is not a file edit or write"] })
  assert.deepEqual(reasons(kept), ["edit not staged: the bash beside it is not a file edit or write", "note: edit kept for the round, nothing staged"])
  assert.equal(refusal(kept), "beside", "the kept note changes no class")
  const dropped_ = staged(" Merged state: 1 state, 0 next, 2 kept rules, ~100 tokens. Dropped from the edit: constraint \"Make sure\" (not a quote from a user message); constraint \"Keep it simple.\" (retired on the user's words \"drop it\"; quote the user's newer words to restore it); retirement \"old rule\" (quote not found in a user message of this cut: the echo is not a user message); reference \"E9\" (not an archived episode id). Archive note: 410 words, at least twice the 150-word target.")
  assert.deepEqual(dropped_, {
    class: "staged", notes: ["dropped", "archiveLong"],
    why: ["dropped: constraint: not a quote from a user message", "dropped: constraint: retired on the user's words", "dropped: retirement: quote not found in a user message of this cut", "dropped: reference: not an archived episode id"],
  }, "each entry once, by the fixed part of its reason; the archive note after them is not theirs")
  assert.deepEqual(staged(" Dropped from the edit: ."), { class: "staged", notes: ["dropped"], why: ["dropped: unreadable"] })
  // 0.59.0: a blank stray key reads like any dropped entry, and the one refusal whose repair is
  // the resend itself ends without a tail — which, like the tails before it, is no reason.
  assert.deepEqual(staged(" Dropped from the edit: key \"working.lannes\" (blank: says nothing, and was not read as a field)."),
    { class: "staged", notes: ["dropped"], why: ["dropped: key: blank"] })
  assert.deepEqual(read("Not admitted: Invalid checkpoint edit schema: working.objective is required because no prior working state can supply it: add working.objective to this edit and send it again — the user's goal in one sentence; or send {} for compactor generation. Nothing of this edit was kept.", "completed"),
    { class: "refused", notes: [], why: ["refused: Invalid checkpoint edit schema"] })
})

test("read: a kept edit's notes — composed, lost with an edit that staged nothing, outlived, dropped by {} — in this build's wording and the one before 0.60.0; what tells what was kept is never a refusal's reason", () => {
  // 0.60.0 composes field by field and names what carried; before it the kept `working` composed whole.
  const composed = (carried) => ` Composed with the edit kept from the earlier call of this round: ${carried}.`
  const COMPOSED_BEFORE = " Composed with the working kept from the earlier call of this round."
  const SPENT = " The edit kept from the earlier call went with this one: send it again, the archive and working together."
  const LOST_BEFORE = " The working kept from the earlier call went with this edit: send it again with the archive."
  const gone = (reason, before) => ` Nothing carries from the ${before ? "working" : "edit"} kept at the refused call earlier: ${reason}; send ${before ? "the working" : "it"} again with your next edit.`
  const DROPPED = " The edit kept at the refused call earlier was not used: {} asks the compactor to generate, and nothing carries from it."
  const UNCOMMITTED = " Not yet committed; archived evidence becomes recallable after the cut."
  for (const sentence of [composed("the archive, the lanes and next carry from it"), COMPOSED_BEFORE]) {
    const staged = read(`${VALIDATED}${sentence} Merged state: 1 state, 1 next, 0 kept rules (none new), ~100 tokens.${NEXT}`, "completed")
    assert.deepEqual(staged, { class: "staged", notes: ["composed"], why: [] }, sentence)
    assert.deepEqual(reasons(staged), ["note: composed with the kept edit"])
  }
  // A composed edit that staged nothing (a result of 0.47.0–0.51.0; since 0.52.0 a regenerate keeps the
  // composed edit as the base and says so instead): its own reason first, then the two notes in the table's order.
  const lost = read(`${STAGED}${COMPOSED_BEFORE} Edit not staged: its step is duplicated in the transcript. The compactor will generate from the staged boundary. Send the checkpoint again as the only call of your next step, the edit whole; any other tool call lands the cut here, the compactor generating.${LOST_BEFORE}${UNCOMMITTED}`, "completed")
  assert.deepEqual(lost, { class: "staged", notes: ["editNotStaged", "composed", "asideSpent"], why: ["edit not staged: its step is duplicated in the transcript"] })
  assert.deepEqual(reasons(lost), ["edit not staged: its step is duplicated in the transcript", "note: composed with the kept edit", "note: composed, the kept edit lost"])
  for (const before of [false, true]) {
    const outlived = read(`${VALIDATED} Merged state: 1 state, 0 next, 0 kept rules (none new), ~100 tokens.${NEXT}${gone("its round ended", before)}${UNCOMMITTED}`, "completed")
    assert.deepEqual(outlived, { class: "staged", notes: ["asideGone"], why: [] })
    assert.deepEqual(reasons(outlived), ["note: kept edit gone"])
  }
  const dropped = read(`${STAGED} The compactor will generate the working state at the staged boundary.${DROPPED}${UNCOMMITTED}`, "completed")
  assert.deepEqual(dropped, { class: "staged", notes: ["asideDropped"], why: [] })
  assert.deepEqual(reasons(dropped), ["note: kept edit dropped, {} asked for generation"])
  // The kept sentences, the spent notice and the gone notice — with its reason — tell what was kept, never why.
  const NEEDS_CONCLUSIONS = "refused: an authored edit needs archive conclusions"
  assert.deepEqual(read("Not admitted: an authored edit needs archive conclusions: 'Title: <name>' first line, then target 150 words on what you concluded and why, what you ruled out, what is still unsure; your working is kept for this round: send {\"archive\":\"…\"} alone; {} asks the compactor to generate instead.", "completed"),
    { class: "refused", notes: [], why: [NEEDS_CONCLUSIONS] })
  const refusedOver = (tail) => read(`Not admitted: an authored edit needs archive conclusions: 'Title: <name>' first line, then target 150 words on what you concluded and why, what you ruled out, what is still unsure; re-send with archive, or send {} for compactor generation. Nothing of this edit was kept: send it whole again.${tail}`, "completed")
  assert.deepEqual(refusedOver(gone("another checkpoint stands since a cut landed")),
    { class: "refused", notes: ["asideGone"], why: [NEEDS_CONCLUSIONS] }, "the gone notice's reason goes with it")
  assert.deepEqual(refusedOver(gone("another checkpoint stands since a cut landed", true)),
    { class: "refused", notes: ["asideGone"], why: [NEEDS_CONCLUSIONS] }, "in the wording before 0.60.0 too")
  assert.deepEqual(read("Not admitted: Invalid checkpoint edit schema: working.objective is required because no prior working state can supply it: add working.objective to this edit and send it again — the user's goal in one sentence; or send {}; your archive and working kept for this round: send {\"working\":{\"objective\":\"…\"}} alone.", "completed"),
    { class: "refused", notes: [], why: ["refused: Invalid checkpoint edit schema"] }, "the objective refusal's keep is said after its repair, never read as why")
  // Over a kept base the refusal says that base stands, so the re-send may come in part: never why either.
  assert.deepEqual(read("Not admitted: an authored edit needs archive conclusions. Nothing of this edit was kept; the earlier edit still carries — send the checkpoint again, in part or whole.", "completed"),
    { class: "refused", notes: [], why: ["refused: an authored edit needs archive conclusions"] })
  for (const notice of [SPENT, LOST_BEFORE]) {
    const spent = read(`Not admitted: ${LANGUAGE_FAILURE} (not in English: objective). Nothing of this edit was kept: send it whole again.${notice}`, "completed")
    assert.deepEqual(spent, { class: "refused", notes: ["asideSpent"], why: ["refused: Write the note and the working state in English"] }, notice)
  }
})

test("head: a reason's head, cut where a clause ends", () => {
  assert.equal(head("A recent request covered this same boundary and growth; wait for its outcome or the retry timeout."), "A recent request covered this same boundary and growth")
  assert.equal(head("the merged state is ~1.5 tokens, above the ~900 target by ~100: cut at least ~120"), "the merged state is ~1.5 tokens", "a decimal is no clause end")
  assert.equal(head("line one\n  line two, and the rest"), "line one line two")
  assert.equal(head("Ends here."), "Ends here")
  assert.equal(head("short"), "short")
  assert.equal(head(""), "")
  const long = "a reason with no clause end that goes on well past the limit of seventy-two characters and keeps going"
  const cut = head(long)
  assert.ok(cut.length <= 72 && cut.endsWith("…") && long.startsWith(cut.slice(0, -1)) && !cut.slice(0, -1).endsWith(" "), cut)
  assert.equal(head("x".repeat(80)), `${"x".repeat(71)}…`, "no word boundary past the middle: cut where the limit is")
  assert.equal(head("twelve characters", 8), "twelve…")
})

test("dropped: the entries of a drop note, whatever a value holds", () => {
  assert.deepEqual(dropped("constraint \"Make sure\" (not a quote from a user message); reference \"E9\" (not an archived episode id)"), [
    { kind: "constraint", reason: "not a quote from a user message" }, { kind: "reference", reason: "not an archived episode id" },
  ])
  assert.deepEqual(dropped("constraint \"say \"hi\" (there)\" (not a quote from a user message); lane \"main (a)\" (no lane name)"), [
    { kind: "constraint", reason: "not a quote from a user message" }, { kind: "lane", reason: "no lane name" },
  ], "quotes and parentheses in a value")
  // A value may hold the head of an entry itself: it opens nothing, since no reason closes it.
  assert.deepEqual(dropped("constraint \"a; lane \"x\" (tricky)\" (no quote: send the user's words that state the rule); lane \"main\" (no lane name)"), [
    { kind: "constraint", reason: "no quote: send the user's words that state the rule" }, { kind: "lane", reason: "no lane name" },
  ])
  assert.deepEqual(dropped("constraint \"a); lane \"x\" (no quote: send the user's words)"), [{ kind: "constraint", reason: "no quote: send the user's words" }])
  assert.deepEqual(dropped(""), [])
  // 0.59.0: an edit's unknown key that said nothing is an entry like the others.
  assert.deepEqual(dropped("key \"working.lannes\" (blank: says nothing, and was not read as a field)"), [{ kind: "key", reason: "blank: says nothing, and was not read as a field" }])
  assert.equal(dropReason("key", "blank: says nothing, and was not read as a field"), "blank")
})

test("dropReason: the fixed part of a reason, or the head of one this reader does not know", () => {
  assert.equal(dropReason("constraint", "not a quote from a user message"), "not a quote from a user message")
  // The longest part that opens the reason wins.
  assert.equal(dropReason("constraint", "not a quote from a user message, and no standing rule matches it: send a rule in your own words as {rule, quote}"),
    "not a quote from a user message, and no standing rule matches it: send a rule in your own words as {rule, quote}")
  assert.equal(dropReason("constraint", "retired on the user's words \"Keep it simple.\"; quote the user's newer words to restore it"), "retired on the user's words")
  assert.equal(dropReason("constraint", "gathers a rule that several standing rules match (\"a\", \"b\")"), "gathers a rule that several standing rules match")
  assert.equal(dropReason("constraint", "its quote is in the message being admitted, not yet a row of this cut; the next cut can prove it"),
    "its quote is in the message being admitted, not yet a row of this cut; the next cut can prove it")
  assert.equal(dropReason("constraint", "not a verbatim quote from a new user message"), "not a verbatim quote from a new user message", "an older build's reason, by its head")
  assert.equal(dropReason("retirement", "quote not found in a user message of this cut: the echo is not a user message"), "quote not found in a user message of this cut")
  // Another kind's reason is not this kind's: read as unknown, by its head.
  assert.equal(dropReason("reference", "not a quote from a user message, and no standing rule matches it: send a rule in your own words as {rule, quote}"), "not a quote from a user message")
  assert.equal(dropReason("lane", ""), "reason unreadable")
})

test("reasons: each reason once, the notes a table names included", () => {
  assert.deepEqual(reasons({ class: "staged", notes: ["dropped", "resent", "readAs", "editNotStaged"],
    why: ["dropped: lane: no lane name", "edit not staged: The base checkpoint changed.", "dropped: lane: no lane name"] }),
  ["dropped: lane: no lane name", "edit not staged: The base checkpoint changed.", "note: standing rules re-sent, already kept", "note: a near-miss key read as its field"])
  assert.deepEqual(reasons({ class: "size", notes: [], why: [] }), [])
})

test("refusal: the class a call refused, failed or staged no edit under — once, by the first class its reasons match", () => {
  const under = (...why) => refusal({ class: "refused", notes: [], why })
  // One why from the store for every class, in the order the classes are read.
  const live = [
    ["host schema", "failed: invalid arguments: working.constraints[]: Expected object"],
    ["host input", "failed: tool.input-json: The tool input could not be parsed as JSON"],
    ["host input", "failed: provider.invalid-output: OpenAI Chat stream ended without finish_reason"],
    ["not reached", "failed: provider.transport: Connection lost while reading the response"],
    ["beside", "refused: The checkpoint must be the only tool in its step"],
    ["beside", "edit not staged: the shell beside it is not a file edit or write"],
    ["beside", "edit not staged: another checkpoint call shares this step"],
    ["no archive", "refused: an authored edit needs archive conclusions"],
    ["no archive", "refused: Archive note must begin with a 'Title"],
    ["edit schema", "refused: Invalid checkpoint edit schema"],
    ["edit schema", "refused: Handoff references an unavailable archive"],
    ["edit schema", "refused: New standing constraints must be verbatim quotes from new user messages"],
    ["staged stands", "refused: {} asks the compactor to generate"],
    ["guard", "refused: A failed cut is cooling down"],
    ["guard", "refused: session archive is closed"],
    ["guard", "refused: nextdcp is unloading — nothing was staged; call again once it has reloaded"],
  ]
  assert.deepEqual(REFUSALS, ["host schema", "host input", "not reached", "beside", "no archive", "edit schema", "staged stands", "guard", "other"])
  for (const [class_, why] of live) assert.equal(under(why), class_, why)
  assert.deepEqual([...new Set(live.map(([class_]) => class_))], REFUSALS.slice(0, -1), "every class but other is met by a why")
  // What no class names is shown by the head of its reason.
  assert.equal(under("failed: aborted: Tool execution interrupted"), "other: aborted")
  assert.equal(under("edit not staged: No current main-model evidence observation is available."), "other: No current main-model evidence observation is available")
  assert.equal(under("refused: no reason given"), "other: no reason given")
  // Once, by the first why that matches; a reason a note or a dropped entry names counts nothing.
  assert.equal(under("dropped: lane: no lane name", "edit not staged: its step is duplicated in the transcript."), "beside")
  assert.equal(under("dropped: lane: no lane name", "note: state above target"), undefined)
  // Read from the stored result, as health reads a row.
  const classOf = (text, status = "completed", type, message) => refusal(read(text, status, type, message))
  assert.equal(classOf(`${STAGED} Edit not staged: the shell beside it is not a file edit or write. The compactor will generate from the staged boundary.${NEXT}`), "beside")
  assert.equal(classOf("", "error", "tool.execution", 'Invalid arguments for tool "checkpoint_now":\n- working: Expected object'), "host schema")
  assert.equal(classOf("", "error", "provider.transport", "Connection lost while reading the response"), "not reached")
  // A call that staged, waits its turn, was refused for size or cannot be read is of no class.
  // Size covers both documents: a note refused alone opens with the note, as 0.65.0 writes it.
  for (const [text, status] of [[`${VALIDATED} Merged state: 1 state, 0 next, 0 kept rules, ~100 tokens.${NEXT}`, "completed"], ["Already pending: a compaction is running.", "completed"],
    ["Not admitted: the merged state is ~4100 tokens.", "completed"],
    [`Not admitted: the archive note is ~3000 tokens, above the 2000 ceiling on its own by ~1000 — the working state fits (~900 tokens): ${NOTE_LEVER}, then send the archive alone at ~1800 tokens or less (now ~3000), leaving the other fields out — they carry from this edit: {"archive":"Title: <name>\\n…"}`, "completed"],
    ["Not admitted: the merged state is ~2500 tokens, above the 2000 ceiling by ~500, and the archive note ~2300, above it on its own by ~300: cut at least ~600; move reference detail (tables, payloads, geometry) into a file and keep its path, and the archive note to its 150-word target, then re-send the changed fields alone", "completed"],
    ["Anything", "completed"]]) assert.equal(classOf(text, status), undefined, text)
})
