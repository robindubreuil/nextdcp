import assert from "node:assert/strict"
import test from "node:test"
import { CHECKPOINT_NOW_DESCRIPTION, METHOD_NOTICE, METHOD_PROMPT, RECALL_DESCRIPTION, RECALL_INPUT, WORKING_PROMPT, budgetGateNotice, checkpointReminder, workingPrompt } from "../src/prompts.ts"
import { CHECKPOINT_INPUT } from "../src/checkpoint.ts"
import { METHOD_KEY } from "../src/method.ts"
import { tokens } from "../src/tokens.ts"

test("the work method is one instruction entry under the host's limits, and its first-step notice a trigger, not a restatement", () => {
  // 0.61.0: 817 and 87 measured. The caps guard against runaway growth: the entry rides every
  // request of a conversation that has it, the notice one build. The host's entry value limit
  // is 256 KiB and its key pattern ^[a-z0-9][a-z0-9._-]*$.
  assert.ok(tokens(METHOD_PROMPT) <= 900, `work method: ${tokens(METHOD_PROMPT)} tokens`)
  assert.ok(tokens(METHOD_NOTICE) <= 110, `work method notice: ${tokens(METHOD_NOTICE)} tokens`)
  assert.ok(Buffer.byteLength(JSON.stringify(METHOD_PROMPT)) < 256 * 1024)
  assert.match(METHOD_KEY, /^[a-z0-9][a-z0-9._-]*$/)
  // Guidance, never a gate: the user's explicit instructions win, and the small case gets out at once.
  assert.match(METHOD_PROMPT, /^Work method \(nextdcp; `\/method` toggles it; the user's explicit instructions override it\)\. It exists for the result/)
  for (const part of ["Understand.", "Challenge.", "Plan.", "Finish.", "Delegate."]) assert.ok(METHOD_PROMPT.includes(`\n${part} `), `missing part: ${part}`)
  for (const cue of ["cheap to reverse", "at most three questions", "Never ask what the repository or a run can answer", "asking nothing is normal",
    "inputs, not verdicts", "When the asked way is as good, say nothing", "what is hard to undo", "costly to reverse asks for an explicit confirmation",
    "never re-argue", "a repeated request is not new evidence", "An agent's report is evidence", "research first", "online for prior art",
    "continue without waiting for approval", "one reviewer in a fresh context", "the same online search", "doneWhen is verified, not asserted",
    "A subagent carries none of this", "length cap", "what to mark unverified"]) {
    assert.ok(METHOD_PROMPT.includes(cue), `missing method cue: ${cue}`)
  }
  // Nothing here claims what the user prefers, and nothing invites ending the turn.
  assert.doesNotMatch(METHOD_PROMPT, /the user (prefers|likes|always wants)/)
  assert.doesNotMatch(METHOD_PROMPT, /finish your reply|end the turn/, "the method is about how work proceeds, not whether it stops")
  assert.match(METHOD_NOTICE, /^\[nextdcp work method — automated notice, not a user message\] First step of a new conversation\./)
  assert.match(METHOD_NOTICE, /small and cheap to reverse gets the direct result; anything larger starts with Understand/)
  assert.doesNotMatch(METHOD_NOTICE, /Challenge|Plan\.|Delegate|Finish/, "a trigger: the entry holds the method itself")
})

test("always-present tool instructions stay small without hiding recall addressing or checkpoint modes", () => {
  // 0.26.0: conclusions ride with the state, edits come before a checkpoint, the UNVERIFIED rule is
  // said once, in the field it governs, and a constraint is a formulated rule with its proof. The
  // object schema costs ~120 tokens over a string list; the set stays under 1000 because each fact is
  // said once — the field descriptions carry what a rule, quote and replaces are, the tool description
  // only the policy — and the schema buys no minLength or closed nested items the validator names
  // anyway. The cap only guards against runaway growth.
  // 0.31.0: lanes cost ~110 tokens more — the structure that keeps the objective and the current
  // lane in view across cuts — and the cap moves to 1150 for the schema alone; the policy that goes
  // with them lives where it costs nothing until a cut (compactor prompt, digest, cut note).
  // 0.34.4: one language for the checkpoint — replyLanguage and the English rule in three field
  // descriptions cost 44 more (1,193 measured against 1,149 at 0.34.3); the cap moves to 1,200.
  // 0.36.0: kept rules are said to be kept where the model reads them — the tool description
  // names constraints as the one list omission does not replace, and the field's description
  // says to send only new ones (1,216 measured against 1,194 at 0.35.3); the cap moves to 1,220.
  // 0.39.0: a size-refused edit is a base the next call continues on — four tokens more, 1,220
  // measured, the cap itself. The terms of the carry stay in the refusal, where they cost nothing until used.
  // 0.40.0: a constraint item is a union, the entry first and a bare string second — the
  // restated standing lists models already sent and the host refused (82 calls in 4,934,
  // each a wasted round trip); 1,228 measured, the cap moves to 1,230.
  // 0.43.0: the ~1k target leaves the description — under the ceiling a size is a fact, and the
  // zone line is the cut's note's; 1,220 measured, the cap moves to 1,220.
  // 0.45.0: a size refusal names the one field the retry sends alone, and the archive is
  // required unless an earlier edit of the round carries one — 12 more, 1,232 measured; the cap moves to 1,240.
  // 0.45.1: a base is an edit of the round since the last cut — a landed cut ends it; eight
  // more, 1,240 measured, the cap itself.
  // 0.46.0: the spill is not said here — the author need do nothing about it up front, the
  // result sentence and the state's own pointer say it, and an advertised spill invites long
  // items; 1,240 measured, the cap itself.
  // 0.47.0: nothing is closed — the host deletes an unlisted key of a closed object without a
  // word, so a stray key never reached the refusal that names it; 15 fewer, 1,225 measured, the cap
  // moves to 1,230.
  // 0.50.0: recall takes the shapes its callers use — a label under id beside a query, a label
  // under episode alone — and the episode line says the second in five more tokens; 1,230 measured, the cap itself.
  // 0.51.0: a bare rule string says what it is — the user's own words, never a formulation — and the
  // rules field is named for what it takes, addRules, with its lead sentence; 32 more, 1,262 measured; the cap moves to 1,270.
  // 0.53.0: a longer episode answers with its archive note and a page map, not its head — 15 more, 1,277
  // measured; the cap moves to 1,280. A page range, `page 2-6`, is taught in the one example the
  // description already carries — 12 more, 1,289 measured; the cap moves to 1,290. The recall
  // input schema is always-on like the rest and joins the measure — 126 more, the page line that
  // points a range at the address included; 1,415 measured; the cap moves to 1,420.
  // 0.54.0: the episode map is not said here — a capped page's own lead gives the scoped call
  // and its lines say which scopes come back whole; a sentence cost 44 more (1,459 measured)
  // to teach before use what the result teaches at use; 1,415 measured, the cap itself.
  // 0.55.0: likewise the page's shape — its own header says that lines shorten by rank and
  // that each id fetches its whole page, on the pages that shorten one; 1,415 measured, unchanged.
  // 0.58.0: a step waiting on a subagent or background job names its id and what its result
  // decides — 22 more, 1,437 measured; the cap moves to 1,440.
  // 0.59.0: references lose maxItems and say at most three are kept; the host asks a lane only
  // for its name — a status left out is refused by name at the parse; 1,438 measured, the cap itself.
  // 0.62.0: the objective is sent only to change it — omitted, the prior one carries — said in its
  // description where *kept verbatim* and *required without prior state* stood; 3 more, 1,441 measured;
  // the cap moves to 1,445.
  const total = tokens(RECALL_DESCRIPTION) + tokens(CHECKPOINT_NOW_DESCRIPTION) + tokens(JSON.stringify(CHECKPOINT_INPUT)) + tokens(JSON.stringify(RECALL_INPUT))
  assert.ok(total <= 1445, `always-on instructions: ${total} tokens`)
  for (const cue of ["E57", "call_", "msg_", "P12", "catalog", "conversation", "tools", "thinking", "full", "30000", "page map", "page 2-6"])
    assert.ok(RECALL_DESCRIPTION.includes(cue), `missing recall cue: ${cue}`)
  assert.match(RECALL_DESCRIPTION, /id: E57.*catalog browse/s)
  assert.match(RECALL_DESCRIPTION, /Copy returned addresses into id/)
  assert.match(RECALL_DESCRIPTION, /thinking \(past model reasoning alone, ranked by each step's settled tail\)/)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /\{\}/)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /already has|already receives/)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /no recap|not.*recap/i)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /Admission is not completion/)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /at a mid-task pause after stating conclusions, before more token-consuming research or validation\. Apply ready edits before checkpointing — a cut evicts the file contents they need — and never checkpoint to close a finished task\. Then CONTINUE with your next tool call; end the turn only when the task is complete or you need user input/)
  assert.doesNotMatch(CHECKPOINT_NOW_DESCRIPTION, /finish your reply|steered by it/, "this wording made models end their turn after a staged checkpoint")
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /A later call in the same round continues on the earlier edit, a size-refused one too\./)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /never truncating essentials: no history/)
  assert.match(CHECKPOINT_INPUT.properties.working.properties.next.description, /Executable steps at named places, never an unanalysed design/)
  // 0.58.0: the id and the decision travel with the step, flag or no flag; the host renders its
  // own in-flight lists, so the schema never asks for a no-copy guard.
  assert.match(CHECKPOINT_INPUT.properties.working.properties.next.description, /waiting on a subagent or background job names its id and what its result decides\.$/)
  assert.doesNotMatch(CHECKPOINT_INPUT.properties.working.properties.next.description, /<subagents>/)
  assert.match(CHECKPOINT_INPUT.properties.working.properties.state.description, /UNVERIFIED.*keep its path/)
  assert.equal(CHECKPOINT_INPUT.properties.working.properties.objective.description, "The user's goal in one sentence, in English, sent only when the user changes it or it proves wrong; omitted, the prior one carries. Required without prior state.")
  // 0.34.4: the user's language, when not English, is one field — the main model's like the objective.
  const replyLanguage = CHECKPOINT_INPUT.properties.working.properties.replyLanguage
  assert.equal(replyLanguage.type, "string")
  assert.equal(replyLanguage.description, "The user's language when it is not English: reply and query recall in it. Blank or \"english\" clears.")
  // 0.31.0: a lane is a work stream with its status, what makes it done and what verified it. The
  // names carry their meaning, so no field is described; status is free text because the validator
  // normalises every synonym — an enum would turn "completed" into a host refusal and a lost round.
  const lanes = CHECKPOINT_INPUT.properties.working.properties.lanes
  assert.equal(lanes.description, "Work streams toward the objective — design, implementation, review; resent whole, steps go in next, a single-lane task needs none, recently done lanes stay as the record. Items {lane, status: pending|active|done, doneWhen, evidence}.")
  // 0.59.0: only the name is asked of the host — a status left out, or one no table knows, is refused
  // by name at the parse, so a misspelled status key reaches the read that names it.
  assert.deepEqual(lanes.items.required, ["lane"], "a lane is named; doneWhen and evidence are never required of a trimmed resend")
  assert.deepEqual(Object.keys(lanes.items.properties), ["lane", "status", "doneWhen", "evidence"])
  assert.equal(lanes.items.properties.status.type, "string")
  assert.equal(lanes.items.properties.status.enum, undefined, "a synonym such as completed is normalised by the validator, never refused by the host")
  for (const name of Object.keys(lanes.items.properties)) assert.equal(lanes.items.properties[name].description, undefined, `${name} carries its meaning`)
  // Conclusions are the checkpoint: written first, in the archive note, before the state is compressed.
  // 0.45.0: a state-only re-send is the second edit of a refused round — its earlier edit carries the note.
  // 0.45.1: that edit must be of this round since the last cut; a cut ends the base.
  assert.match(CHECKPOINT_INPUT.properties.archive.description, /^Required unless an edit of this round since the last cut carries one: 'Title: <name>' first line, then target 150 words of conclusions in English: what you concluded and why, ruled out, still unsure — written before working, not a copy of it\./)
  assert.ok(Object.keys(CHECKPOINT_INPUT.properties)[0] === "archive", "the conclusions are the first argument a model writes")
  // 0.36.0: lists replace, the standing rules excepted — omission drops none. Said without "never
  // re-send": the next sentence allows a merge through replaces, which sends kept rules again.
  // 0.45.1: required once between cuts — a base is an edit of the round since the last cut.
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /keeps your reasoning across the cut: archive first \(required once between cuts\), then only changed fields; omissions carry forward, lists replace; for rules, omission drops none\./)
  assert.doesNotMatch(CHECKPOINT_NOW_DESCRIPTION, /optional/, "no field of an authored edit reads as optional")
  // A rule is the model's formulation; the user's words behind it are proof. The tool description states
  // the policy, the field descriptions the shapes, and nothing twice.
  // 0.27.0: a reworded re-send is a standing rule again, so rewording is no way to send one; a quote
  // is required of everything but a restatement and a merge of several rules, which prove themselves.
  // 0.51.0: the rules field is named for what it takes — a model writing a whole working populates each
  // field with the value it sees in the summary, and a field named like the summary's list was copied
  // back, the first checkpoint after a cut above all; `addRules` has no current value to copy.
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /Kept rules carry over unsent: send only new ones through addRules, or a merge through replaces; unproven entries are dropped and reported\./)
  const rules = CHECKPOINT_INPUT.properties.working.properties.addRules
  assert.equal(rules.description, "New standing user rules only — ones the user stated that are not kept yet; kept rules carry over unsent, so leave them out; task steps, facts and one-off feedback go in state/next.")
  assert.ok(!("constraints" in CHECKPOINT_INPUT.properties.working.properties), "the record's name is an alias read at the parse boundary, not advertised")
  // 0.40.0: the item is a union with the entry first — a schema consumer that flattens a
  // union to its first branch then sees the entry alone — and anyOf stands alone on the node.
  assert.deepEqual(Object.keys(rules.items), ["anyOf"])
  assert.equal(rules.items.anyOf.length, 2)
  assert.equal(rules.items.anyOf[0].type, "object")
  // 0.51.0: a bare string is described — since the gist lane it locates a paraphrase by its stems, and
  // what it locates is the rule.
  assert.deepEqual(rules.items.anyOf[1], { type: "string", description: "The user's own words copied from one user message, never a formulation — what it locates becomes the rule." })
  const sentRule = rules.items.anyOf[0]
  assert.deepEqual(sentRule.required, ["rule"], "a merge of several standing rules is its own proof and sends no quote")
  assert.equal(sentRule.properties.rule.description, "Your formulation: one imperative of at most ~20 words, self-contained.")
  assert.equal(sentRule.properties.quote.description, "The user's words that state it (archived messages count); merging several rules needs none.")
  assert.equal(sentRule.properties.replaces.description, "Exact standing rules it gathers.")
  assert.equal(sentRule.properties.replaces.items.type, "string", "a gather names standing rules by their exact text")
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /never truncating essentials: no history, finished work, re-injected instructions, or detail that files or recall restore/)
  assert.match(CHECKPOINT_INPUT.properties.working.properties.state.description, /Verified facts; label an unverified claim or unsettled approach UNVERIFIED, with the check that settles it\./)
  assert.doesNotMatch(CHECKPOINT_NOW_DESCRIPTION, /unverified/i, "the rule is said once, in the field it governs")
  assert.doesNotMatch(CHECKPOINT_NOW_DESCRIPTION, /your formulation|archived messages count|gather standing ones/, "the shapes live in the field descriptions, never twice")
  // 0.47.0: open, because the host deletes an unlisted key of a closed object without a word
  // whenever its required list is met — here always — so a stray key never reached the refusal.
  // No schema library is in the deps, so the rule is walked, not simulated: nothing is closed.
  const closed = (schema, path = "$") => [
    ...(schema.additionalProperties === false ? [path] : []),
    ...Object.entries(schema.properties ?? {}).flatMap(([key, inner]) => closed(inner, `${path}.${key}`)),
    ...(schema.items ? closed(schema.items, `${path}[]`) : []),
    ...(schema.anyOf ?? []).flatMap((inner, at) => closed(inner, `${path}|${at}`)),
  ]
  assert.deepEqual(closed(CHECKPOINT_INPUT), [], "a stray key reaches the validator at every depth, which names it")
  // 0.53.0: the structured page field says where a range goes, so a range beside a query is
  // refused with why, not sent to be ignored; open like the checkpoint's, for the same reason.
  assert.match(RECALL_INPUT.properties.page.description, /a range goes in the address, as id "E57 layer tools page 2-6"/)
  assert.match(RECALL_INPUT.properties.page.description, /a read or of a search's hits/)
  assert.deepEqual(closed(RECALL_INPUT), [], "a stray recall key reaches the validator, which names it")
})

test("the compactor is asked for continuation state and written conclusions, never a quota-filling recap", () => {
  // 860 at 0.31.0: the objective's copy rule and the lanes' merge rule are said here, where they
  // cost nothing until a cut; the cap guards against runaway growth, not against a needed sentence.
  // 0.34.4: the English rule and the replyLanguage semantics cost 77 more (948 measured against
  // 871 at 0.34.3); the cap moves to 950.
  // 0.58.0: a waiting step names its id and what the result decides, and the in-flight lines the
  // host renders are not restated — 63 more (1,011 measured against 948); the cap moves to 1,020.
  assert.ok(tokens(WORKING_PROMPT) <= 1020)
  // A rule is the author's formulation; the quote locates the user's words, archived or new. The
  // compactor proposes, never rewrites: a restatement is skipped, a gather refused by name.
  // 0.30.0: the quote is verbatim from one message or question answer and owed by every entry —
  // the two ways rules were lost at cuts (paraphrased quotes, none at all); the mechanism that
  // pins a quote to its source gave way to it.
  assert.match(WORKING_PROMPT, /as \{"rule":"your formulation: one imperative of at most ~20 words, self-contained","quote":"required: the user's words that state it, verbatim from one user message or question answer"\}: the validator drops an entry whose quote no user message holds \(archived ones too\)\./)
  assert.match(WORKING_PROMPT, /verbatim user evidence/)
  assert.match(WORKING_PROMPT, /Existing rules persist until retired; never restate, reword or gather them\./)
  assert.match(WORKING_PROMPT, /task.*state\/next|state\/next.*task/i)
  assert.match(WORKING_PROMPT, /next decision|next action/)
  assert.match(WORKING_PROMPT, /label every unverified claim or inference unverified — later turns take state as truth/)
  // The pollution guard: executable steps, one-sentence objective, UNVERIFIED approaches, paths for reference detail.
  // 0.31.0: the objective is copied, never re-encoded at a cut, and the lanes are the plan's skeleton;
  // the compactor only moves lanes between statuses, so an open lane it trims survives the cut.
  // 0.34.0: the compactor never rewrites the objective (B) — the main model owns it — and a lane
  // named loosely joins its standing lane instead of opening a duplicate (C).
  // 0.34.4: one language for the checkpoint — the note and every working field are English
  // whatever the user writes; the user's language, when not English, is the replyLanguage field.
  assert.match(WORKING_PROMPT, /objective: one sentence in English, copied unchanged from the previous state\. The main model owns it: a changed goal is still sent, with the why in the archive — the cut's note carries it to the main model\. lanes: the work streams toward the objective — queued requests, phases, deliverables that take several steps; steps are next, a single-lane task has none\. Send them with their statuses; a name loosely matching a standing lane joins it — an open lane you leave out is kept, a done one is pruned\. doneWhen is what makes a lane done, kept until then; a lane is marked done only once that was verified, evidence naming what verified it\. A changed goal replaces them with the new goal's\. next: executable steps only/)
  assert.doesNotMatch(WORKING_PROMPT, /user's own terms|Use the user's language/)
  assert.match(WORKING_PROMPT, /Write the note and every working field in English whatever the user writes: a quote stays verbatim, and a term that is not English — a UI string, an identifier — goes in backticks\. replyLanguage is the user's language when it is not English, the main model's like the objective: copied unchanged from the previous state, filled only when unset\./)
  assert.doesNotMatch(WORKING_PROMPT, /"replyLanguage"/, "the compactor learns the field from the sentence, never from a placeholder it could copy")
  assert.match(WORKING_PROMPT, /"objective":"Current objective, or no active task","lanes":\[\],"constraints":\[\]/)
  assert.match(WORKING_PROMPT, /unsettled approach is state marked UNVERIFIED, its check the first next step/)
  assert.match(WORKING_PROMPT, /waiting on a subagent or background job names its id and what its result decides/)
  assert.match(WORKING_PROMPT, /<subagents> and <background-work> lines, when present, are not restated in state, next or the archive, though a state item may tie an id to its purpose/)
  assert.match(WORKING_PROMPT, /Reference detail .* is its path, not a copy/)
  assert.match(WORKING_PROMPT, /archived ones too/)
  // The compactor never sees raw thinking: it continues the main model's written conclusions instead.
  assert.match(WORKING_PROMPT, /"archive":"Title: <task\/outcome>\\n<the cut's conclusions: what was worked out and why, ruled out, still unsure; distinctive paths\/symbols>/)
  assert.match(WORKING_PROMPT, /The archive note is the cut's written conclusions — shown with the working state in the next context, search evidence afterwards — not a duplicate working state \(target 150 words\)\. A checkpoint_now call in the new conversation carries the main model's own conclusions: keep what still matters\./)
  const value = workingPrompt({ through: "E2", budget: 2000, archives: ["E1", "E2"] }, undefined, true)
  assert.match(value, /not a quota/)
  // 0.56.0: the ceiling measures the author's state alone; the kept rules ride every cut whole.
  // 0.65.0: one ceiling, two documents — the working state and the archive note, each judged apart.
  assert.match(value, /not a quota; ceiling: 2000 for the working state you write, headings and references included, and the same 2000 for the archive note on its own; the kept rules are counted apart and kept whole\.\nCompaction context/)
  assert.doesNotMatch(value, /"users"|"previous"/)
})

test("the gate says the task continues after the cut: keep working, or author the state yourself", () => {
  const notice = budgetGateNotice(60_000, 50_000, 200_000)
  assert.ok(tokens(notice) <= 130)
  assert.doesNotMatch(notice, /Name in-flight|anchors the working state|Decide in THIS reply|steered by it/)
  assert.match(notice, /A compaction lands right after this step; the task continues afterwards\./)
  assert.match(notice, /Keep working \(the compactor writes the state from actual history; no recap needed\) or call checkpoint_now as the ONLY tool of this step to author the compact state yourself\./)
})

test("the automatic notice describes an overdue retained-conversation safeguard, not a cadence or physical capacity limit", () => {
  const notice = budgetGateNotice(220_000, 200_000, 1_050_000, false, "retained")
  assert.ok(tokens(notice) <= 180)
  assert.match(notice, /Overdue checkpoint safeguard — automated notice, not a user message/)
  assert.match(notice, /Retained conversation ~220000.*adaptive safeguard 200000/)
  assert.match(notice, /not a cadence target/)
  assert.doesNotMatch(notice, /New durable conversation|soft budget/)
  const limited = budgetGateNotice(310_000, 300_000, 1_050_000, true, "retained")
  assert.match(limited, /upper policy bound/)
  assert.match(limited, /does not mean.*context window is full/)
  assert.doesNotMatch(limited, /use a larger window|ceiling-saturated/)
})

test("checkpoint reminders are short optional guidance with continue as the free default", () => {
  const pause = checkpointReminder(84_600), near = checkpointReminder(160_000, 200_000)
  const capacity = checkpointReminder(80_000, undefined, { total: 80_006, ceiling: 90_784 })
  for (const text of [pause, near, capacity]) {
    assert.ok(tokens(text) <= 115, text)
    assert.match(text, /automated notice, not a user message/)
    assert.match(text, /checkpoint_now as the ONLY tool/)
    assert.doesNotMatch(text, /NextDCP|recap|summar/i)
    assert.doesNotMatch(text, /finish (your|the) reply|steered by it|Decide in THIS reply/, "guidance never invites ending the turn")
  }
  assert.match(pause, /Paused after ~85k tokens since the last checkpoint\. Ready edits come first: a cut evicts the file contents they need\. Otherwise, if raw outputs won't be needed again/)
  assert.match(pause, /raw outputs won't be needed again/)
  assert.match(pause, /call checkpoint_now as the ONLY tool now, ideally authoring archive \+ working, then continue with your next step\. Else continue; nothing is queued\./)
  assert.doesNotMatch(pause, /safeguard/)
  assert.match(near, /; overdue safeguard ~200k is near\./)
  assert.match(capacity, /Projected input ~80k of ~91k safe tokens\. Avoid large new reads; at your next pause/)
  assert.match(capacity, /call checkpoint_now as the ONLY tool, then carry on\. Past capacity, compaction is forced regardless/)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /after stating conclusions.*before more token-consuming research or validation/)
})
