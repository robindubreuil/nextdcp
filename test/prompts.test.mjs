import assert from "node:assert/strict"
import test from "node:test"
import { CHECKPOINT_NOW_DESCRIPTION, RECALL_DESCRIPTION, WORKING_PROMPT, budgetGateNotice, checkpointReminder, workingPrompt } from "../src/prompts.ts"
import { CHECKPOINT_INPUT } from "../src/checkpoint.ts"
import { tokens } from "../src/tokens.ts"

test("always-present tool instructions stay small without hiding recall addressing or checkpoint modes", () => {
  // 0.23.0: admission now covers archived sources and a same-round re-stage, so the
  // descriptions grew past 900; the cap only guards against runaway growth.
  assert.ok(tokens(RECALL_DESCRIPTION) + tokens(CHECKPOINT_NOW_DESCRIPTION) + tokens(JSON.stringify(CHECKPOINT_INPUT)) <= 1000)
  for (const cue of ["E57", "call_", "msg_", "P12", "catalog", "conversation", "tools", "full", "30000"])
    assert.ok(RECALL_DESCRIPTION.includes(cue), `missing recall cue: ${cue}`)
  assert.match(RECALL_DESCRIPTION, /id: E57.*catalog browse/s)
  assert.match(RECALL_DESCRIPTION, /Copy returned addresses into id/)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /\{\}/)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /already has|already receives/)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /no recap|not.*recap/i)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /Admission is not completion/)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /'Title: <name>' first line/)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /never to close a finished task\. Then CONTINUE with your next tool call; end the turn only when the task is complete or you need user input/)
  assert.doesNotMatch(CHECKPOINT_NOW_DESCRIPTION, /finish your reply|steered by it/, "this wording made models end their turn after a staged checkpoint")
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /A later call in the same round re-stages on top of the earlier edit/)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /each a quote in the user's own words, new or archived/)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /ideally under ~1k tokens/)
  assert.match(CHECKPOINT_INPUT.properties.working.properties.next.description, /Executable steps at named places, never an unanalysed design/)
  assert.match(CHECKPOINT_INPUT.properties.working.properties.state.description, /UNVERIFIED.*keep its path/)
  assert.equal(CHECKPOINT_INPUT.properties.working.properties.objective.description, "One sentence.")
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /send archive \('Title: <name>' first line[^)]*; optional\) and only the changed working fields; omissions carry forward/)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /constraints takes only NEW standing user rules.*standing rules persist unresent, unproven entries are dropped and reported/)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /ideally under ~1k tokens: no history, finished work, re-injected instructions, or detail that files or recall restore/)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /Never state an unverified claim as fact; label it unverified/)
})

test("the compactor is asked for continuation state, never a quota-filling recap", () => {
  assert.ok(tokens(WORKING_PROMPT) <= 700)
  assert.match(WORKING_PROMPT, /pins each quote to its exact source span/)
  assert.match(WORKING_PROMPT, /verbatim|exact quotes/)
  assert.match(WORKING_PROMPT, /task.*state\/next|state\/next.*task/i)
  assert.match(WORKING_PROMPT, /next decision|next action/)
  assert.match(WORKING_PROMPT, /label every unverified claim or inference unverified — later turns take state as truth/)
  // The pollution guard: executable steps, one-sentence objective, UNVERIFIED approaches, paths for reference detail.
  assert.match(WORKING_PROMPT, /objective: one sentence\. next: executable steps only/)
  assert.match(WORKING_PROMPT, /unsettled approach is state marked UNVERIFIED, its check the first next step/)
  assert.match(WORKING_PROMPT, /Reference detail .* is its path, not a copy/)
  assert.match(WORKING_PROMPT, /archived earlier messages count too/)
  const value = workingPrompt({ through: "E2", budget: 2000, archives: ["E1", "E2"] }, undefined, true)
  assert.match(value, /not a quota/)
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
  assert.match(pause, /Paused after ~85k tokens since the last checkpoint\. If your conclusions cover what's next/)
  assert.match(pause, /raw outputs won't be needed again/)
  assert.match(pause, /call checkpoint_now as the ONLY tool now, ideally authoring archive \+ working, then continue with your next step\. Else continue; nothing is queued\./)
  assert.doesNotMatch(pause, /safeguard/)
  assert.match(near, /; overdue safeguard ~200k is near\./)
  assert.match(capacity, /Projected input ~80k of ~91k safe tokens\. Avoid large new reads; at your next pause/)
  assert.match(capacity, /call checkpoint_now as the ONLY tool, then carry on\. Past capacity, compaction is forced regardless/)
  assert.match(CHECKPOINT_NOW_DESCRIPTION, /after stating conclusions.*not while raw results are still needed/)
})
