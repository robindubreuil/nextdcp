# Limitations

Reference for nextdcp; the overview is in the [README](../README.md).

## Limitations

- Require `compaction.background: false` (OpenCode's default is `true`).
  Unsupported background preparation is refused with an explicit warning; a
  later native checkpoint adopted without an archived cut discloses a recall gap.
- What was in flight at a cut is the host's to carry, and only with
  `experimental.compaction_jobs` (recommended; off in release builds). Without it
  a checkpoint keeps no list of the subagent sessions and background jobs still
  running: a working state's step naming the id it waits on and what its result
  decides is all that carries. With it the host stores both lists on the
  checkpoint row as they stood at the cut and renders them after the summary —
  running first and newest first, at most ten idle subagent sessions and twenty
  in all, at most twenty background jobs. A status there is frozen at the cut: a
  result or a cancel since is the newer fact. A stored title is cut to 120
  characters and a shell command to 200, unmasked. The lists are not recalled
  with a cut row, which returns its summary; `ocq show` prints them.
- Individual archive failures are logged and skipped; other items are saved
  and the episode is marked with a recall gap. A kept-tail row missing from
  the archive stays in the next episode's rows and is disclosed the same way.
  Conflicting tool-call IDs keep
  the first archived original. A completed tool output is stored once, under
  its call; a call that could not be saved leaves its row the only copy.
  An archive written before 0.35 keeps those copies in its older rows until
  each session's own round end strips them, at most ten pages of 200 rows per
  round end and no page started once a quarter second has passed; a failed
  page or a faltered read is warned once per stall; a fork's import re-arms
  the sweep for the rows it adds, and each process start rescans a session
  once before it settles.
  Failure to save essential checkpoint metadata
  or produce a valid handoff falls back to native compaction.
- The memory budget is checked against the state its author wrote, rendered —
  the kept rules apart: they ride every cut whole, and the same budget is a
  finding over them alone, never a refusal, since only the user's words retire a
  rule. A main edit
  commits whole at any size under it, its size stated once in the tool result,
  with no generation; one above the budget spills its longest state items
  verbatim to the session's spill file when that lands it under — the one
  exception to *commits whole*; the file is appended to and never deleted by the
  plugin — and otherwise is not admitted, its refusal naming the repair,
  and a staged edit that outgrows the budget by its cut is refused with the
  overshoot alone, and regenerated; a batch the staged edit had spilled, which
  no state points at now, is named in the cut's note
  (`its batch <minute> in <file> is unreferenced`).
  When generation is required, the plugin gets at most two attempts; unsupported-input checks
  conservatively consume an attempt too. Native host fallback can make its own
  request afterward. Constraints are never truncated to make the budget pass. When
  neither attempt stands, the valid candidates are ranked — in budget and in
  English before a shorter defective one, then the one that dropped the
  fewest rules no message proves, then the shortest — and the best commits as it
  stands, disclosed by a warning that names the choice, rather than falling back
  to native; native compaction takes over only when no valid handoff was produced,
  and is a reported exception to the plugin's memory budget, not a secretly
  successful bounded checkpoint.
- A native textual fallback keeps the **stable half** of the working state — the
  objective, lanes, standing constraints, references and the spill pointer — and
  empties `state` and `next`: its summary is authoritative for the conclusions,
  and a stale "run the suite" must not resume as if nothing had been cut; the
  spilled items stay on disk, and no native summary carries them verbatim. While that cut is the active
  checkpoint, every build appends the stable half as one request-scoped tail
  notice, framed as automated and needing no acknowledgement. It never rides the
  system part (whatever `notice` says), never appears while a compaction runs or a
  revert is staged, is appended after every gate decision so it counts toward
  none, and is skipped without consequence when it alone would not fit safe
  capacity. The text is read once per checkpoint (a failed read is tried again on
  the next build); the next full regeneration
  receives that native summary and the carried state rather than patching the
  pre-fallback conclusions.
- Standing rules survive accidental model omission. One leaves through explicit
  new-user withdrawal or misattribution correction with a verbatim quote — the
  validator pins it to the exact source span and records its source row — or by a
  main-authored `replaces` gather; a compactor may neither restate nor gather them.
  A withdrawal holds until the user's newer words restore the rule; no later
  quote of the old words does.
  A formulated rule is checked for a user quote behind it, not for whether the
  formulation is faithful to that quote: validation proves the source, the author
  owns the wording. Wording cannot tell a rewording from two parallel rules under
  one shared proof — "Never push to main." and "Never force-push." quoting the
  same message — so the second reads as a rewording of the first and is not
  admitted, and the report names the way out: the new rule's own user words. A proposed rule that a generated handoff drops with no user
  message behind it and no standing rule it repeats is worth the one repair; one
  dropped at the second attempt stands as dropped, named in the warning and in the
  summary's note. Rules are never truncated to fit; a long rule list is nudged
  in the tool result, not capped. Task-local requirements belong with unfinished
  work, not the permanent constraint list. Mechanical validation cannot prove
  semantic completeness or that a retirement is justified.
- The work method is guidance, not enforcement. It is one instruction entry
  (about 820 tokens, in the cached prefix) in every request of a conversation
  that carries it, and nothing checks that a step followed it: no hook blocks,
  no score is kept. The user's explicit instructions override it, a subagent
  session gets none, and a model may still skip the judgment or the questions.
  `/method` turns it off for the session on screen.
- Lanes are a snapshot at the last cut, not a live plan: between cuts the
  conversation is the truth, and the rendered block carries no standing order —
  the boundary it leaves (open lanes with none active, an active lane with no next
  step) is said once, in the edit's result and in the cut's note, never as a line
  that goes stale. `done` is its author's claim: `evidence` names what verified
  the lane and nothing re-runs it — a lane marked done without any is only named.
  A lane is its name, loosely: a verb swap in a short name ("fix the login test"
  / "rerun the login test") forks it, and a renamed lane sharing too little with
  its former name opens a new one. A merge is reported (`Lanes merged by name:
  …`); a fork shows only as a new lane, and a main-authored edit undoes either.
  A native fallback keeps the lanes and the objective — the plan survives the
  cut — while `state` and `next` start empty.
- An opaque provider-native checkpoint with no textual summary stays under
  native control rather than being replaced. Episode-based recall, archive
  search, and later custom episodes may be unavailable on that chain; an
  already archived tool call remains directly retrievable by its ID.
- Native compaction renders its recent tail as text and clips individual tool
  outputs; the archived originals are available through `recall` when the
  archive is intact.
- Recall keeps each session's search corpus in process memory. The first
  query after a process start builds it from the archive: about 8 seconds on
  the largest real archive (197 million characters), which then retains about
  330 MB of heap, with about 10 MB more at the peak of the build. Later
  queries answer from it in about 0.7 seconds at the default depth and 1.4
  seconds at `full`, plus what a write changed since. These are one idle
  core's times: a core shared with other busy processes takes about twice as
  long. Corpora are kept together up to a 32nd of the memory this process may
  fill, counted in characters of document text (160 million at least; the
  `indexCache` option replaces that figure). Past it the least recently used
  corpus leaves, never the one in use, and that session's next query rebuilds
  its own, which costs a build and is said once in the log. Builds run one at
  a time, so a first query can wait for another session's. Nothing persists
  between process starts.
- Enabling the plugin after history was already compacted cannot restore raw
  data that it never archived. Summaries remain lossy; recall must be used for
  omitted details. Lower token usage does not by itself guarantee lower total
  cost or better task accuracy.
