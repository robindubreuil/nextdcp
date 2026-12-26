# nextdcp — design

Current architecture for **0.35**, targeting OpenCode V2 **2.3.2+**. The README
documents installation and options. `GATE-PLAN.md` and `PLAN-0.10.md` are historical
proposals, not the current contract.

Priorities: truthful continuity and recoverable evidence, simple state
transitions, then prompt-cache behavior and cost. A smaller request is not, by
itself, evidence of better task quality or lower total cost.

## Boundary and invariants

OpenCode owns prompt admission, the compaction boundary, transcript replacement,
the recent tail, overflow recovery, and continuation. nextdcp adds an archive,
replacement working state, on-demand recall, and advisory scheduling through
documented hooks. It does not prune or rewrite individual live tool results.

```text
request: [system/tools] [checkpoint: working state + native recent tail] [new rows]
                                  ▲
main-model build → optional checkpoint_now edit + evidence fence
                                            │
actual host cut → archive originals → validate edit OR generate → save → handoff
                       │
                       └──────────── recall on demand
```

The contract is:

1. **Archive at the actual cut, before replacement.** No speculative compactor
   request. A main-authored edit must still fit its evidence fence; otherwise the
   complete final cut is supplied to generation.
2. **Serialize a session's checkpoint pipeline.** Reuse a committed handoff on a
   repeated hook; do not generate it again or accept a changed boundary.
3. **Generate only when needed, with two shared attempt slots.** A fresh valid
   main edit uses zero. Generation, repair, and selected-model fallback do not
   get independent retry budgets.
4. **Preserve active constraints, disclose losses.** Compactness is a soft
   target, not permission to silently truncate instructions or conceal a recall
   gap. An entry the validator cannot admit is dropped and named, never fatal to
   the rest of the handoff; a proposed rule that nothing proves and no standing
   rule repeats is worth the one repair.
5. **Separate capacity from growth.** Retained checkpoints, instructions, tool
   definitions, and media still consume capacity even when they are not new growth.
6. **Own asynchronous work and stored data.** Session/project ownership is explicit;
   deletion and unload close admission and drain work instead of racing a clear.
7. **Label historical provenance.** Notes are summaries, off-chain originals are
    not current-branch evidence, and recalled history is data rather than new orders.
8. **Separate admission from completion.** An accepted control is a requested cut,
   not an archive or completed working state. Diagnostics observe; they do not
   change conversation or scheduling.

### Required host configuration

Require **`compaction.background: false`**. OpenCode currently defaults it to
`true`; its held-summary preparation can run without a durable running checkpoint
and later apply that summary without another hook. Such preparation is not a
supported cut. nextdcp saves accessible originals, warns, and refuses that hook
instead of claiming to have produced a normal episode.

A later native textual checkpoint is adopted with any known recall gap disclosed.
The obsolete `experimental.background_compaction` key is not a substitute. See
the current [compaction guide](https://opencode.ai/docs/compaction) and
[server hook contract](https://opencode.ai/docs/build/plugins/server).

**Recommend `experimental.compaction_jobs: true`.** What is still running at a
cut is the host's to list and the author's to act on. With the flag the host
stores on the checkpoint row the session's direct subagent sessions and its
background jobs still running, as they stood at the cut, and renders them after
the checkpoint in its own line formats — newer than the summary where the two
disagree; a result arrives as a `<background-result>` message either way.
nextdcp keeps no record of its own. The schema's `next` asks a step that waits
on a job to name its id and what its result decides, always — with the flag off
(the release default) that id is all that carries; the compactor is told, at the
cut, not to restate the two lists; and `ocq show` prints a row's lists in the
host's lines. Not built: recalling a cut row's lists, stale by the time recall
is used and in context until the next cut anyway, and masking them in `ocq
show`, where nothing is masked and `--json` is raw by design.

## Durable state and ownership

OpenCode storage is scoped to the **plugin**, not automatically to a project.
Path segments below are encoded; project keys use the session's actual
`projectID`, never a literal shared `project/` prefix.

```text
sessions/<sessionID>/
  owner                         projectID, Location, subagent flag
  rows/<rowID>                  persisted row as compact JSON; a completed tool's output is left to its call
                                (eventually so on an archive upgraded from before 0.35: whole rows are
                                stripped at round end, a quarter second or ten pages of 200 rows each)
  calls/<callID>                complete tool input/result, first original wins; the only copy of a completed output
  pending/<checkpointID>        parent, ordered row IDs, archive status, reserved E ID
  checkpoints/<checkpointID>    parent, episode note, author, working state or native summary, the span's user sources
  users-backfill                archived user sources from before checkpoints recorded theirs; written once, on demand
  episode-counter               monotonic E<n> allocation
  deferred-compaction           branch-specific next-prompt marker
  staged-cut                    the staged checkpoint, restored after a reload; removed with its hold
  gate-stats                    advisory telemetry only
  model                         per-session compaction-model policy
  model/warning, model/warnings  current warning and capped timestamped history
  fork                          successful inheritance marker
projects/<projectID>/
  thermostat                    learned entries per main provider/model
  episodes/P<n>                 graduated notes with source session and end time
  episode-counter               monotonic P<n> reservation
  episodes-revision             invalidates graduated-note caches
deleted/<sessionID>              durable namespace tombstone
```

Ownership is read and saved while the session exists. `ctx.location` describes
the plugin instance, not every session it can access. Public events are global:
route by recorded event Location, including workspace ID, or resolved/persisted
session ownership. Missing ownership is not guessed, including during deletion.
Older unowned `project/*` records are neither imported into a guessed project nor
deleted automatically.

Durable-key queues are shared in-process across host contexts and hot-reloaded
modules. They serialize counters, call originals, fork imports, cuts, and the
session write fence. They are not distributed locks across independent services.

## One serialized checkpoint pipeline

### 1. Capture the actual boundary

Read `ctx.session.context` and require a running compaction row. `planCut` selects
every row after the previous completed checkpoint and before that running row;
it does not override native `keepID` or use the shorter retained-tail boundary.
The replacement therefore accounts for the final assistant reply and newly completed
tool work, including material OpenCode will also retain as recent context.

Save a pending boundary first. Archive this cut and its completed parent
checkpoint, not the whole old history again. Store rows and index complete or
error tool results by call ID. A completed tool's output is stored once, under
its call: the row keeps its own copy only when one of its calls could not be
saved, and a rendered page whose call original cannot be read names a recall gap
instead of showing an empty output. Process individual failures independently;
conflicting calls keep the first original and mark the cut incomplete. Essential
boundary-storage failure falls back to native compaction. Partial archive failure
instead marks the episode with a recall gap.

A staged cut applied at its call-time boundary ends its episode at the call; the
work after it rides live beside the summary. OpenCode folds that tail into the cut
row's recent text and never lists it as rows again, so the cut archives it raw — the
last moment it is in hand — and names it as `kept` on its pending and its record.
The next episode opens with it, each row once where the host still lists a copy, the
context copy winning; its user sources ride with the staged cut's record as well, so
a rule quoted from the tail is provable before the next cut owns it. A tail row held
nowhere stays among the ids and is disclosed as a recall gap. A record from before
0.35.3 names no tail: its next episode declares the gap only when the parent's row
names a `keepID`, since such a tail was never archived and no later cut can read it.

Reserve the episode ID in the pending record. Native fallback adoption can reuse
that reservation. Failed cycles and reverted branches can still leave gaps in the
visible catalog; IDs are addresses, not a count of successful episodes.

### 2. Assemble authoritative prior state

Checkpoint records form a parent chain keyed by host compaction-row ID. Follow
only the active checkpoint's ancestry, so a revert selects the matching working
state and catalog. Previously archived branch originals are not erased by revert.

A structured prior state is the base every later handoff continues: omitted
fields carry forward from it. A **native textual checkpoint keeps the stable half
of that state** — objective, lanes, standing constraints, references, the spill
pointer and retirements — and empties `state` and `next`: its summary is authoritative for the
conclusions, and a stale "patch mode is active" must not resume as if nothing had
been cut. A saved native record holding no working state (records from before
0.34) is completed in memory from the nearest ancestor that holds one; nothing
is rewritten. A native record without a parent keeps the constraints-only fallback.

While such a cut is the active checkpoint, every build that proceeds to
evaluation appends the stable half as the **last tail message** — never a system
part, which would rewrite the cached prefix; never while a compaction runs or a
revert is staged; after every gate decision, so it counts toward none of their
capacity tests; skipped without consequence when it alone would not fit under the
ceiling. Framed as an automated notice that needs no acknowledgement, it carries
no `state` or `next`: the native summary in the context holds the conclusions. Its
text is read once per checkpoint id and cached in the session state; a failed read
is not cached as none — the next build tries again, so a transient storage failure
costs one build, not the rest of the cut.

Adoption uses the saved pending boundary when available. Without an archived cut,
the native episode explicitly reports the missing originals. An opaque provider
checkpoint with no textual summary stays under native control; episode resolution
and search may then be unavailable. Store-only call/row lookup remains independent
of a readable episode chain.

### 3. Select an author; generate only when necessary

`checkpoint_now` accepts `archive`, partial `working` fields, and optional
`retire: [{ constraint, quote }]`. Its base is the **latest canonical working state**,
including earlier main-authored edits, not a frozen compactor seed. Omitted fields
carry forward; present lists replace their predecessors, the rules excepted —
omission drops none of them, as the tool description, the field's description and
the heading over the kept rules all say. An edit sends new rules as `addRules`,
since 0.51.0 — named for what it takes, as `retire` is, where `constraints` named
it like the list the summary shows and so invited a copy of that list (the
re-send measure below). `constraints` stays as its alias, read wherever the
author's shape is parsed; the compactor's handoff and the stored record keep it.
Both names in one call make one list, the alias's entries first, so a copied rule
is judged a re-send and what follows still admits. Standing rules remain
protected until explicitly retired with new-user evidence or gathered by a
main-authored edit. Each rule the author sends is judged on its own (section 4):
a formulation `{ rule, quote }` whose quote resolves to user text — the new cut's
rows or the user sources archived along the checkpoint chain — is added, a re-send
of standing rules changes nothing, a rule that gathers nothing and whose quote is
missing or fails is proven by its own words where the user wrote them (section 4),
and anything else is dropped and named. The
next context reads the formulation; the user's own source span, pinned to its
message, is kept beside it as proof and never rendered, so an unchecked
paraphrase cannot stick without its evidence. `replaces` gathers standing rules
into the new one and is the main model's call alone. No additional model-authored
provenance envelope is needed. Each
direct edit carries its archive conclusions — a `Title:` line, then what the
author concluded and why, ruled out, and is still unsure. It is the one
whole-edit refusal left to a main author: a thinking model's reasoning is
not replayed after the cut, and only its settled tails are searchable —
labeled, unverified, ranked below evidence — so what it worked out must be
written where the archive keeps it. `{}` is not an edit: it delegates to the
compactor, whose handoff already requires a note. There is no appended notes log.

An edit that forgets the note keeps what it sent. That refusal used to discard
the `working` beside the missing note: 12 of 312 calls on 0.46.0–0.47.0 (3.8%),
eight sending `working` alone, and nine follow-ups rewrote working and archive
together. Since 0.51.0 the runtime keeps the `working` and `retire` of such a
call on the session entry for its round and answers that they are kept — `send
{"archive":"…"} alone`. Since 0.60.0 what is kept is the edit itself — `archive`,
`working` and `retire`, a blank one left out — and two refusals keep it: this
one, and a first state's refusal for want of an objective, whose repair says
"add working.objective to this edit and send it again" and whose two retries on
0.59.0 both sent the working alone and dropped the archive. The next edited call
of the same round and checkpoint is composed with it: merged into the input
inside the synchronous block that claims the hold, before validation, so nothing
is staged unvalidated. Field by field, at the root and inside `working`, each judged on its value
after a list sent as text is read as the list (section 4): a blank field —
absent, `null`, white text, `{}`, `[]` — carries the kept one, a said one
replaces it whole, and a blank one with no kept twin stays as sent. One field is read as its own schema says: `replyLanguage`'s
blank or `english` clears, so an absent or `null` one carries and a sent blank
does not. An `[]` carries on purpose. A rule where an explicit `[]` clears was
weighed twice and rejected on the rows: of the 33 `[]` admitted through
0.59.0, 30 were `retire: []` padding and none cleared the lanes, the state or
the steps — an author who means an empty list omits it — and a retry repairs a
refused call; the next edit's `[]` replaces as every edit's does. A composed
result names the fields that carried, so an `[]` overridden is seen. A partial
retry is therefore enough — `{"working": {"objective": "…"}}` over the kept
edit, its lanes, state and steps carried; `{"archive": "…"}` over the kept
working — and a whole re-send costs only its tokens; a field sent again
replaces its kept twin, nothing is dropped for sending a `working` of its own,
as through 0.59.0 it was, without a word. The kept edit is spent by the first
call that composes it, whatever that call's outcome — the one re-keep is the
same refusal again, over a title-only archive or a blank objective, set again
from the composed input; a staged edit or a live base lends its archive, so
the conclusions refusal never meets one. Refused on any other content, or
failed where no fresh base carries it, the call says the kept edit went with
it, and its refusal names the field by its place — kept or sent alike, the
repair is the same — so a kept field that will not validate is shed in one
retry, not carried into every one. A kept archive carries the step that wrote
it: the retry's result and the cut's note date it from its own call, not from
the call that merged it. `{}` composes nothing: it asks the
compactor to generate, as the objective refusal's repair offers beside the
keep, and its result names what it set aside (`the edit kept at the refused
call earlier was not used: {} asks the compactor to generate`) — an archive
written before a refusal is never dropped without a word. No event clears the
keep; the next call judges whether its round and checkpoint still stand. A
composed edit says so, naming each field that carried (`the archive, the lanes
and next carry from it`); outlived and about to be composed, the call is told
it is gone and why (`its round ended`, `another checkpoint stands since a cut
landed`), as a spent size-refused base is. Only a reload loses it without a
word — the staging itself survives one, its record restored at the next hook
since 0.64.0; this keep does not. A silent loss of a state update is the
worst outcome here; the outcome's why records `composed: kept edit staged`,
`aside gone: <reason>` and `aside dropped: {} asked for generation`, and
`ocq health` shows them by build.

Validate the merged edit before admission. Without structured prior state, only
the objective is required; the other fields start empty, or `{}` requests
compactor seeding. `{}` always chooses generation. A blank objective counts as an
omitted one — carried from the prior state — and at a first state its refusal
ends with the repair: `add working.objective to this edit and send it again — the
user's goal in one sentence; or send {} for compactor generation`. Since 0.60.0
the refusal keeps the edit for its round, as the conclusions refusal does, and
ends `; your archive and working kept for this round: send
{"working":{"objective":"…"}} alone` — naming the fields it kept, `retire` among
them when it was sent, and `Nothing of this edit was kept` only when the edit
held a blank working and no retire — so the retry costs the objective alone
and an archive written before the refusal survives it.
Through 0.59.0 it kept nothing: its `send it whole again` tail had gone in
0.59.0 as a re-send of the same edit, and both retries seen on 0.59.0 dropped
the archive. No obsolete `keep` input or once-per-round slot is retained. There is no arbitrary edit-string or total
payload cap; schema/constraint/reference checks still apply, and the state its
author writes is measured — the kept rules apart, since they ride every cut
whole and are no author's to cut (section 4): under the `memory.budget` ceiling
its size is a fact
the result states; past it an edit whose weight is its `state` spills first —
the fewest of its longest items that land the rendered state, pointer included,
under the ceiling less 100 while its State block keeps 150 move verbatim to the
session's spill file, and the state points at the batch (section 4); when no
plan lands the edit
is not admitted, and the refusal names the overshoot and where to cut:
at least the overshoot, more rather than less — out of the heaviest sections, each of at least a twentieth of the
ceiling (lanes, state, next, references), at most
three, never the rules — then the repair: send the heaviest of the state, the steps or the
lanes alone at the size it lands — the overshoot out, then
200 tokens or half the overshoot more, whichever is larger, rounded down to
tens, since the author's count runs under the tool's; never the rules, since the
kept ones shrink nothing; under 100 it would not cover the cut, and the heavy
ones are named to shorten together, with the call that sends them — or send
`{}` for compactor generation. Since 0.65.0 the archive note is a second
document under the same ceiling (section 4), no lever of the state's: a note
over it alone, the state fitting, is refused by itself — `the archive note is
~2100 tokens, above the 2000 ceiling on its own by ~100 — the working state
fits (~900 tokens): keep the cut's conclusions — what you concluded and why,
what is ruled out, what is still unsure — at its 150-word target`, then, where
a base is kept, the archive alone at its landing
(`{"archive":"Title: <name>\n…"}`), the rest carrying — and over both, one
refusal and one call repairing both. A refusal for size alone keeps the refused edit
as the round's base (under staging, below), and since 0.52.0 so does a
regenerate: the retry's archive and omitted
fields carry from it, and a field it sends replaces its list, empty included.
The old sentence — re-send the changed fields alone — was read as every field
the author had changed: the retry wrote 955 tokens at the median over 284
refusals on the live store, ≈640 of them the next, the archive and the lanes
re-sent whole. The retry clause that replaced it in 0.45.0 stays: ten
clause-bearing refusals since, every one retried over its refusal at a median
of 479 tokens (p75 886), none refused again.
The compactor's repair prompt names the same sections with
the rules kept whole and no retry clause: a second failure there is accepted over
the ceiling. The result carries a digest of what the edit became — item counts,
estimated size (past three quarters of the ceiling, with the headroom: `~127
under the 2000 ceiling`), the kept rules by their own weight, apart from that
size (`; kept rules ~540, counted apart`), the archive note's the same way
(`; archive note ~300, counted apart`, its own headroom past three quarters), its lanes by status,
what it did to the objective and the lanes and the lane boundary it leaves for the
cut (section 4), a spill when one landed (`Spilled 2 state items to <file>:
"<gist>"; "<gist>"`), each admitted
rule, the rules a gather replaced (`Replaced: "old", … → "new"`) — and, in
the same apart clause, when the rules alone pass about 200 tokens, a nudge to
keep only rules that outlive
the task and gather near-duplicates, the near pairs named; alone over the
ceiling, the finding that says so with the two levers that exist (section 4) —
never a refusal: which rules stand is the user's call. There is no size target: under the ceiling a
size is a fact the result states and never a finding, because a result lives one
or two requests — what a large state should shed is said where the next edit's
author reads it, the cut's note (section 4). The prompt and
the input schema ask for the same discipline: a one-sentence objective, lanes for
the work streams toward the objective and none for a single-lane task, `next`
items that are executable steps at named places, an unsettled approach as a
`state` item marked `UNVERIFIED` with the check that would settle it first in
`next`.

Each context build captures ordered semantic row hashes: user/injected/media
evidence, assistant text/tool inputs/results/errors, structured human question
answers, shell data, and completed
checkpoint summary/tail. Timing, billing, hidden reasoning, idle markers and
noncompleted compaction controls are not evidence. Payload keys named `time` or
`tokens` inside user/tool data remain evidence, not bookkeeping.

A newly admitted edit stages its base checkpoint, fence, validated full handoff,
ToolContext message/call IDs, and a **record of its step**: the row, the checkpoint
call, and every other tool part of that row, whatever it is — by id, name and the
hash of its input as stored. A step is staged as a whole. Beside exactly one
checkpoint call, every other tool part must be a built-in file edit (`path`,
`oldString`, `newString`) or write (`path`, `content`) whose input is in — a part
still streaming holds its input as text and is refused, never hashed — and that
has not failed. Anything else (a shell, a read, a second checkpoint, a failed
edit) leaves the edit unstaged and the compactor generates: the answer names the
call, asks for the checkpoint again as the only call of a step, and says the
edit is kept for the round — since 0.52.0 the regenerate keeps the validated
edit as the round's base, as a size refusal does, so the re-send may come in
part. Before, the author lost a note and a working state to a rule about the
step, not the edit: 5 of the 99 calls on 0.47.0–0.50.0, four re-sending every
key and one dropping the archive, refused again for it. Text, reasoning
and other non-tool parts beside the call are ignored. Measured on one installation
(2026-12-21): beside 5,107 `checkpoint_now` parts a message holds only `text`,
`reasoning` and tool parts, and the file edits among them are 151 completed
`edit`, 62 completed `write` and 9 errored `edit` parts.

At the archived cut, require the same base and ordered evidence **inside the
staged span** — the rows from the parent checkpoint through the call itself —
excluding only the proposal's own publication row, and judge every recorded step
there: its row found exactly once, its checkpoint call completed, and its tool
parts its checkpoint and the siblings it recorded, no others — a part that arrived
after staging regenerates — each completed with the name and the input hash it
had. A failure warns, naming the step and the call beside the checkpoint, and
selects compactor regeneration; the publication row is archived with the cut, so
a sibling's result stays recallable by id. Rows after the boundary are not its
evidence: a late user message or tool result rides live beside the summary and
cannot invalidate it.
Revalidate with the same parser at the cut; an entry that revalidation refuses is
dropped and disclosed. A missing observation, changed evidence inside the span or
a changed base selects compactor regeneration, never a stale commit.

The staging claim is synchronous within the call: a concurrent duplicate of the
same publication shares it. A later call in the same round re-stages instead of
being turned away: the boundary moves to that call, omitted fields carry forward
from the state the earlier edit staged, its archive note stands when the later
edit sends none of its own, and its retirements stand. An edit refused for its
size alone is a base the same way, with nothing staged: its handoff passed every
other check, so nothing it carries was refused. Since 0.52.0 a regenerate keeps
its edit as a base the same way — its step could not carry the cut, no evidence
observation stood, the base checkpoint moved, or a row changed after authoring
—: that handoff passed every check too. The next call of the round over
the same checkpoint parses over it — its archive when the call sends none, its
working state and its retirements — and is the edit that stages. That call's
result says `Built over the refused edit of this round`, naming each key the
retry left out (`the archive, the objective and next carry from it`) and the
archive's age in steps once two or more separate its row from the retry's
(`the archive (written 2 steps ago)`), or `nothing of it carries`; its digest compares
against the committed state, since the refused edit's own was never returned,
and what the refused edit dropped is reported by the handoff that stands unless
the retry settles it; a second size refusal stores the composed handoff, so a
third call still reports the first edit's loss. The base is spent by a proposal
alone — the first call built over it that stages an edit — and by `{}`; a call
that stages none keeps it, a retry whose own step cannot carry the cut included:
its result says the edit is kept for the round and to send the checkpoint again
as the next step's only call, in part or whole, and a second regenerate stores
the composed handoff, so that call, the state alone, still has the first edit's
archive (before 0.45.0
the base went with the first validating call, and the "again" was refused for
want of conclusions). A retry refused for its schema, language or conclusions
keeps it and says so (`Nothing of this edit was kept; the earlier edit still
carries — send the checkpoint again, in part or whole`); the round's end, a
staged revert, a later round or another checkpoint
drops it — and nothing else. Through 0.59.0 the prompt hook cleared the base and
the evidence with them, mid-round: a user message queued while the round still
ran dropped a size-refused base without a word, and the retry built over
nothing. Since 0.60.0 a prompt only resumes a deferred compaction; the base
lives to its round's end, and the evidence, which every build re-observes, is
cleared where the round's end clears it — the base is the entry's `refused`,
whose handoff, step record and archive step a retry reads, so the retry tail
still finds it after a prompt queued mid-round. The idle hook clears both first,
before it reads the session — through 0.59.0 it cleared them after its reads,
and a read that failed left them — so no path needs the prompt's clear to
heal a lost one, and a base that outlives its round by a lost event is still
named by the next call (`dead`), never consumed. It is never a hold:
no cut is staged at the refused call's boundary.

Both carry paths carry the step record: a re-stage's proposal holds the earlier
staging's steps and then its own, and a size-refused base keeps its step for the
retry built over it — the base itself is never applied, so it is never judged
alone. A base a regenerate kept holds the steps whose content it carries that
could still fail: none when its own step could not carry the cut, so the retry's
proposal records its own step alone and the call beside the refused one is never
judged against it — the retry is gated on its own fresh evidence observation,
taken at its step, so what the first author never saw is seen; its own step
too when the evidence moved after authoring, since that step can carry. A
carried step is judged again at staging, before anything is composed
over its edit: one that failed since refuses the call, restoring the earlier hold
or dropping the base, and says so. A size refusal in a step that cannot carry a
cut keeps no base either — the ceiling's refusal comes first — and its refusal
says both. A second checkpoint call of
the same step is told that the other holds the staging and that its edit was not
staged, and still regenerates at the cut. `{}` over a staged edit is refused
before the hold, a base or the gate is touched: the staged edit was validated
against the evidence of its own build, and a later step may carry edits whose
results it never saw, so the two are never merged. A refused re-stage
keeps no base, for it cannot be retried — its own row applies the earlier
staging's cut at the next build — and its refusal says that the earlier staging
stands. A staging whose boundary left the cycle — cut over,
or gone from the transcript once its round ended — is no staging and blocks
nothing; a refused apply clears it explicitly. Uncommitted proposals and evidence
hashes are in-memory only, so reload safely regenerates. Committed working state
and `main`/`compactor` authorship are durable and reused on repeated hooks.

#### Compactor path

One response contains an archive note and replacement working state:

```text
archive: Title line + the cut's conclusions (what was worked out and why,
         ruled out, still unsure; target 150 words) and distinctive paths/symbols
working: objective, lanes[{ lane, status, doneWhen?, evidence? }],
          constraints[{ rule, quote } | quote], state[], next[], references[at most 3]
retiredConstraints: exact old rule + verbatim new-user evidence (cumulative along the chain)
```

One prompt serves every cut. When the prior working state is structured, the
handoff may hold only the changed fields: present lists replace whole fields,
omitted fields carry forward, and the merged whole receives the same validation
as a full handoff. Kept rules are the one thing the handoff need not carry again:
the heading over them, the field's description and the tool description say so,
and omission drops no rule of the rules list — `constraints` in the handoff's
shape, `addRules` in a main-authored edit, either name read. A stateless compaction model receives the prior state with
rule texts alone, never their proofs; it proposes new rules and may neither
restate nor gather standing ones — a gather is refused by name, every rule stands.
It is asked to copy the objective unchanged from the previous state, one sentence
in the user's own terms. The objective is the main model's: a generated handoff
never rewrites a standing (non-blank) one, and a differing proposal rides the
handoff into the cut's note (`Objective kept; the compactor proposed: "…" —
stage an edit if the user changed the goal.`) — disclosed, never written. A
main-authored edit replaces it. Either author sends it only to change it: an
edit that leaves it out carries the standing one, as it does `replyLanguage`,
and since 0.62.0 the digest and the schema say so where the copy starts —
`Objective (omit to carry): …` as the state's first line, and a description
that reads *sent only when the user changes it or it proves wrong; omitted, the
prior one carries*. 0.59–0.61 sent it back in 556 of the 586 cuts made over a
prior state — 95% — 458 of those, 82%, in a wording the next cut does not even
report as reworded, about 226 characters of output each. The reading is a
hypothesis 0.62.0 tests, not a finding:
*required without prior state* and *kept verbatim* read as the writer's to do,
and the rendered block as a form to resubmit. The measure is the share of cuts
over a prior state that send the objective back, and how many of those unchanged
(`ocq calls` over the build's traffic), read again on 0.62.0's
traffic; should it hold, the next lever is the edit's own result, where the copy
is made — a fact, never a reproach, as the rules' digest line is.

Like the rules, the lanes are not the compactor's to lose: it only moves them
between statuses (section 4) — an open
lane it leaves out is kept — so a rewrite under its budget cannot lose the plan
by omission.

After any failure, the remaining attempt requests a complete replacement and
carries the failure text. If a selected compaction model failed, the remaining
attempt uses the main model. **There are two attempt slots for the pipeline, not
two per model.** Unsupported-input and capacity refusals conservatively
consume a slot even if no provider request was sent. Native host fallback may
make its own request afterward; it is outside this plugin attempt bound.

Main-model generation uses `ctx.session.generate`, preserving native request
projection and media handling. Its checkpoint and user text are already in that
context: the prompt does not copy them again or add a user-snippet directory.
Constraint quotes from either author resolve against the new cut's user rows
and the chain's archived sources alike (section 4), which is why no directory of
earlier user messages rides in a prompt. Retirement quotes resolve to durable
user-row or question-call IDs in the shared validator; authors
need not copy IDs (older explicit-ID handoffs remain valid), and the recorded quote
is the exact resolved source span. After native fallback,
separately protected constraints are still supplied if its summary omitted them.
An explicitly selected/configured compaction
model uses `ctx.experimental.generate.text`: prior state plus the complete
readable new-cut transcript, including original tool text. It omits hidden
reasoning/provider metadata, refuses attachments or unsupported content, and
never silently truncates the cut to fit.

The selected model must be an available text model/variant with known safe input
capacity. Its estimate uses a 20% padding plus 1,024 tokens and reserves advertised
output (8,192 if absent), honoring both context and separate input limits.
Unavailable models, unsafe capacity, unsupported inputs, empty responses, and
request errors warn and fall back rather than picking an arbitrary provider.

### 4. Validate and commit

One parser serves every author: compactor output, a main edit (`parseCheckpoint`
wraps the same parser), and the revalidation of a staged edit at the cut. There
is no separate patch or repair validator. It fails the whole handoff only for a
malformed shell or field, a missing objective when no prior state can supply
it, and — for a main-authored edit — an archive that is missing or holds a
title alone. Everything else is judged per item: what cannot be admitted is dropped and
named, never fatal to the rest. An omitted `working` or `retiredConstraints` is
an empty one: a model that sent nothing to change meant exactly that. A key near
a field's name is not a malformed field but that field (since 0.52.0): itself past
case and blank space, or the one key within two edits of a field the handoff does
not also send, at the root, under `working` and in a lane entry. Such a key names
nothing else, so refusing it bought no safety and cost the whole edit a round
trip; each read is reported instead (`Keys read as their fields: stte as state`)
in the staged result and in the cut's note. A value that is not the field's own
shape, a key as near two fields, or a field sent under both spellings is still
refused by name. Since 0.56.0 the same reads hold for the archive note nested
one object too deep — `working.archive`, read as the root `archive` when the
root sends none and the value is a note, and reported `working.archive as
archive`: the model wrote its conclusions inside the object it was filling, and
refusing the edit by name cost a round trip and ~1K tokens per incident. The
lift runs on the raw input, before a base or an aside lends the root its own
archive, so a retry lifts as the first call did. A root archive beside it, or a
value that is no note, keeps the named refusal; the compactor's own nesting is
not lifted, since its repair prompt reads the refusal and it repairs itself.
Since 0.59.0 the same reads hold for the edit misplaced a level apart — a
working field sent at the root (`{archive, state, next}`), read under `working`
when it lacks the field and reported `next as working.next`; one that `working`
holds as well keeps the refusal that names both places — and for an unknown key
that says nothing (`summary: null`, `lannes: []` beside `lanes`): dropped at
any level and named among the dropped (`Dropped from the edit: key
"working.lannes" (blank: …)`), never read as the field it sits near, since
`lannes` read as `lanes` would clear the lanes. A stray with a value keeps the
refusal: what it meant to say is lost on admission. An entry's status, which the
tool's schema no longer has the host ask for, is refused by name when an edit
leaves it out or sends one no table knows — the author is held to what it
judged, where generation still reads the safer pending. A note written with a
literal `\n` and no line break of its own is read with line breaks and reported.
Since 0.60.0 a list field sent as the JSON text of its list is read as the list
it encodes — `state: "[\"fact one\", \"fact two\"]"`, which through 0.59.0 was
refused `state must be a string list` after the root read took it under
`working` — and reported (`Lists read from text: state (3), next (2)`) with the
reads, where a staged result shows them. Since the 0.59.0 release 28 calls, in
five MiMo pro sessions (9, 7, 6, 4 and 2) — twice-encoded by the client or the
model, `state` and `next` as text in 25 calls each and `references` in 6 — were
refused, a round each, every one a working list sent at the root. That is the only way a text list reaches
the plugin on a host that repairs its input (OpenCode 2.6.7: a built-in hook
runs before every tool call and reads a string as the JSON array or object its
schema names, in place and silently, and refuses what will not parse —
`working: Expected object`, six calls in the same span): the root is open, an
unlisted key passing as any type, and the root read then takes the text under
`working`, where it was refused. The read here is the first on the raw input,
at the tool's entry, before the fields are placed, the blank strays swept and
a kept edit composed: what it yields is judged exactly as the same list sent
as an array would be — `lanes: "[{… \"note\": null}]"` has its blank stray
swept, and the compose sees `state: "[]"` as the `[]` it is. It runs at the
root and under `working` alike, for an older host or one without the repair,
and never on `archive`, which is prose. The text must parse as a JSON array
whole — anything else keeps the named refusal — and what it yields is checked
as a sent list is, entry by entry. There is no size threshold: `"[\"a\"]"` as a
list field can mean nothing else, and a gate would make admission
unpredictable. A client that encodes every string twice still loses its
archive to the conclusions refusal; the lists beside it are read, which shows
the author where the bug remains.

- **Archive note.** The cut's written conclusions: an explicit `Title:` line —
  `标题` and either colon read the same, in any casing — is canonicalized to
  `Title:`, then what the author concluded and why, what it ruled out and what
  is still unsure (the prompt names 150 words as the target), with distinctive paths
  and symbols as search cues. A thinking model's reasoning is not replayed after
  the cut, and only its settled tails are searchable — labeled, unverified, ranked
  below evidence — so this is where its conclusions live: a main-authored edit
  whose archive is missing or holds a title alone is refused whole, named, and
  nothing is staged. `{}` is not an edit and needs no note. Otherwise a note is
  never refused for its shape: a bare label names nothing and the note stays
  as written, and a note without a title line is named by its opening line, cut
  to a label at a word boundary; when the title is cut from a longer line, that
  line stays in the body, so a label shortens a note without dropping its text.
- **Lanes.** `working.lanes` is the plan as state: one entry per work stream
  toward the objective — `{ lane, status: pending | active | done, doneWhen?,
  evidence? }` — rendered right under the objective, so that the broader goal and
  the current lane are the first lines read at every request. `doneWhen` is the
  commitment, written when a lane opens and kept until it is done; `evidence` is
  the receipt, so that `done` reads as a claim about verification. Each is kept
  only with its status: `doneWhen` on an open lane, `evidence` on a done one.
  Judged per item like a rule: a bare string is a pending lane (only the compactor's
  free-text handoff can carry one — the tool's schema takes objects alone, and the
  shape is lossy where a rule's string is not: it always reads pending); a status is read
  past case, separators and the vocabulary other plan tools trained into models
  (`completed`, `complete`, `finished` → done; `in_progress`, `current` → active;
  `todo`, `planned`, `queued` → pending), and one no table knows is pending — the
  safer error, since a done lane shown open costs a re-check and an open lane
  shown done skips work. An entry without a readable name, or a second for one
  lane, is refused and named (`lane "…" (no lane name)`) and never fatal; only a
  `lanes` field that is no list fails the handoff. A lane keeps what an earlier
  cut wrote for the lane it joins — its `doneWhen` until done, its `evidence`
  once done — so a trimmed resend loses neither and nothing is required of a
  compactor writing under its budget. A name is read as the objective is, past
  case, spacing and a closing mark; failing that, it matches loosely when
  exactly one lane answers: all of the shorter name's significant words (two at
  least) inside the longer's, or a run of three or more significant words ending
  both names, for an English task name puts its target last. A dotted number is
  one significant word (`0.34.4`, not `0 34 4`), so two names ending in the same
  version are not one lane and one name carrying a version joins its respelling.
  A one-word name
  matches only exactly, and siblings stay apart (`… on empty input` / `… on huge
  input`). So a respelled resend joins its lane instead of forking one into two,
  and every loose match is reported (`Lanes merged by name: "…" and "…"`). Under
  generation the joined lane keeps the spelling it was opened with; a
  main-authored edit's own spelling stands, and two of its entries may spell one
  lane two ways, for it may split one — only a generated handoff refuses a
  second, loosely equal entry as `a second entry for the same lane`. A generated
  handoff cannot reopen: a respelled done lane opens a new one.
  The list follows its author like every list, with the asymmetry the rules
  already have: a main-authored edit replaces it, so an open lane can leave only
  by the author's own act, and the digest says which did; a generated handoff
  only moves lanes between statuses — one it names is updated or added, an open
  one it does not name is kept, a done one it does not name is pruned. A changed
  goal replaces the lanes with the new goal's. A record written before lanes
  existed has none, read through one accessor. No cap, and no review, blocked or
  dropped statuses: a lane that waits is active with the wait in `state` or as
  its one `next` step; a lane ruled out is done — its investigation settled — or
  leaves the list, which the finding below names and the archive explains. Not
  taken: plugin-spawned reviewers or per-lane orchestration — a user's rule to
  challenge a plan or its result is a standing constraint, and the plugin's part
  is to keep the lane and its `doneWhen` visible; a nag after cuts spent without
  a plan — on a cadence the model cannot see, through a channel that discloses;
  an immutable charter — it goes stale, where the copy rule and the finding give
  the same with an exit.
- **Rules.** Prior standing rules the author omits are carried forward,
  including legacy rules without source metadata (a bare string: its text is the
  user's pinned words, and its own quote). Each sent entry is judged on its own:
  `{ rule, quote, replaces? }` — the author's formulation proved by the user's
  words — or a bare string, a quote alone whose pinned words become the rule.
  Since 0.40.0 the schema admits both, as a union with the entry first: glm-5.4 kept
  re-sending kept rules as bare strings, and the host refused the whole call
  (`Expected object`: 82 of 4,934 calls, each a wasted round trip) while the
  validator and these docs admitted the shape. The entry comes first because a
  schema consumer that flattens a union to its first branch must see it alone, and
  because the order is the instruction — a string is a restatement or the user's own
  words; one that is neither is refused, naming the entry to resend.
  The corpus is the user sources of the new cut's rows followed by those
  recorded along the checkpoint chain, oldest first, so the cut's own rows win
  when both match. A quote resolving to a span of a real user row's text or a
  completed built-in `question` call's structured `state.metadata.answers`
  proves its rule: the quote is a locator — one holding no letter or digit
  locates nothing, an exact substring included — exact match first, then a
  folded match (case, width, quote marks, dashes, punctuation and the optional
  points of Arabic, Hebrew and Syriac ignored, spacing too in a script written
  without spaces), then a loose location of the author's words in the user's
  sentence — every candidate word in order inside
  one window of at most `max(12, 3n)` source words, or else a window of `n ≥ 4`
  source words sharing four fifths of its words with the candidate — and, since
  0.51.0, last the quote's **gist**: `n` content stems of 3 to 40 (negations kept
  as `not`, stop words dropped, endings reduced — `src/words.ts`), at least
  `⌈4n/5⌉` of them lying in order inside the shortest run of the source's stems
  that covers them, the run at most `2n` long and starting at a stem of the
  quote; a negated quote needs a negated run, a run may be negated where the
  quote is not; the run's own sentence is the proof. It is for the paraphrase:
  the eight calls on 0.46.0–0.47.0 that dropped a rule as `not a quote from a
  user message` were all subagent sessions whose sole user row is the brief,
  each string a rule of it in other words (`Do not edit the repo; findings only`
  for `do not edit any file in the repo`), and the child's whole rule set was
  lost at its cut — a brief does not stay live across one. Of 17 such
  paraphrases 7 locate. Against the six briefs, 35 invented rules: every one
  that located inside the bound was a true paraphrase of a rule its brief
  states; a false one needs a run of 49 or more stems (`Commit after every
  change`) or fails coverage (`Never kill a process` — the brief's order is
  process, kill). Twice the quote is the bound because `contained` already
  tolerates `3n` raw words, about 1.9n content stems, and `1.5n` would drop
  `Do not edit the repo; findings only` while changing nothing on the invented
  side. The stored
  rule is `{ rule, quote, messageID, replaces? }`: the formulation the next
  context reads, and beside it the proof that is never rendered — the user's
  own text (the exact span, or on a loose hit the whole sentence around it, its
  clauses when the sentence exceeds 240 characters) pinned to its message, so a
  paraphrase cannot stick without its evidence. What a rule adds decides whether
  it needs proof. An exact, cut-down or merged re-send of standing rules *is*
  those rules and changes nothing — the standing rule it repeats keeps its text
  and proof and takes over any gather — and so is a **reworded** one. Rules are
  compared on stemmed significant words: function words dropped, every negation
  one word, digits kept. A formulation that, over a standing rule or a wording
  that rule gathered, adds nothing and drops no negation at four fifths Dice is
  that rule again whatever its proof; under the proof that proved the rule — the
  quote equal to it or holding it, in one message — it may also cut the rule down
  however far, or reword it: at most two added words that are no new fact (no
  number, no negation), two of the rule's own words kept, at one half Dice. A
  scope word in what is added makes another rule (`only`, `except`, `even`,
  `unless`, `must`, `may`, `can`, `should`, `always`, `if`, `when`, `before`,
  `after`), alone or with company; `instead`, `until` and `own` reword alone and
  narrow with company. "…on Fridays only" and "… until Friday" both stand as new
  rules on their own proofs. The
  standing text always stays, so a cut-down loses nothing. Word overlap alone
  would swallow siblings — "never force-push the main branch" against "…develop
  branch" scores four fifths — hence the added-word test on every lane; a
  rewording that both adds and drops a significant word under the same proof is
  the accepted leak. A rewording may be another rule in other words, so it is
  named with the way out — `"…"` re-sends `"…"` (same proof, near wording); quote
  the user's words of the new rule to make it stand` — in the edit's result and
  in the cut's note; a cut-down is named by its pair alone, a verbatim re-send
  not at all. With a word added the quote must hold the rule's proof whole: one
  nested in a wide proof is a sibling's own words, and the entry stands apart. A
  merge of several standing rules stands as written, its own
  quote and no message, and without a gather adds nothing. Anything else is new,
  proves its quote first, and only then gathers: a formulation that gathers claims
  a refinement, and under the proof that proved the gathered rule it stands only
  as a real change. `replaces` names standing rules by exact text, by their text
  up to case and punctuation, or as the one rule near the name (three quarters
  Dice, no new number or negation); several near ones refuse the entry and name
  them, and a name that resolves to nothing refuses it too. Each standing rule
  is gathered once: two names that resolve to one rule — its text and a spelling
  of it — gather it once, and the entry is a reformulation of one, never a merge
  of two. A gather is the main
  model's call alone — a generated handoff's is refused by name — and a rule sent
  back with the rules it already gathered restates itself, whoever sends it. A
  quote that repeats a standing rule's wording — four fifths of its words inside
  one rule — is the author's memory, not the user's words: it counts only where
  the user wrote exactly that. A rule that gathers nothing and whose quote is
  missing, or that no message holds, is proven by its **own words** where the
  user wrote them: the rule text goes through the same locator — so a rule
  echoing a standing wording is located strictly — and the sentence it is found
  in is its proof, only where it agrees with the rule on whether it carries a
  negation, so opposite words prove nothing. That sentence feeds the re-send test
  first: a cut-down whose quote failed is that rule again, and only what is no
  re-send stands, on the located span as its proof. A gather gets no fallback,
  and an entry whose own words wait in the prompt being admitted is dropped as
  waiting for it, like a quote. Re-sent entries are counted per
  standing rule and
  reported in the digest, never as refusals. Anything unprovable is dropped and
  named; a dropped rule that no message proves and no standing rule repeats is
  flagged `lost` — a re-send or a refused gather loses nothing and is not. Only that human-answer envelope is normalized as user evidence;
  question input, rendered tool prose, other tools' metadata, attachments,
  injected skills and queued relevance hints hold no user spans. Separate
  answers never form a joined quote.
- **Retirement.** Requires a prior constraint, named like a gather's target, and
  a quote from such a new human source: explicit withdrawal or correction of a
  misattributed rule. The archived corpus plays no part: a rule leaves only on a
  message newer than the cut. Judged per item like an addition — a malformed
  entry, a rule that is not current or that several near ones match, a second
  withdrawal of the same rule, or a quote no user message of this cut holds is
  refused and named (`retirement "…" (quote not found in a user message of this
  cut)`), the rule stays, and the rest of the handoff commits. A quote that
  echoes a rule's wording locates strictly, as for an addition. A rule retired in
  this handoff and re-sent is refused. **A retirement outlives its cut.** The
  record's list is cumulative along the chain, so a rule stays retired while an
  older record still holds it, and an entry restating one is refused:
  `retired in this handoff, so not kept` when this handoff, or an edit staged in
  the same round, withdrew it; otherwise `retired on the user's words "…"; quote
  the user's newer words to restore it`. It stands again only on the user's words
  newer than the withdrawal — located in a row after the withdrawal's message;
  when that message has left the corpus, only this cut's rows can be newer,
  never an archived quote — from either author: the entry is admitted on that
  proof, named as restored (`Restored on the user's newer words: "…"`), and the
  retirement leaves the list, which the record carries even once empty. A
  retirement sent for a rule already retired is skipped: a list sent back on a
  re-stage carries it, so it is neither refused nor repeated.
- **References.** At most three `{ id, why }` pairs naming existing episodes.
  Duplicates collapse; an unknown ID or a fourth is dropped and named; a present
  list replaces and an omitted one carries forward.

These are source checks, **not proof** of semantic intent or of a formulation's
faithfulness to its quote; the author must distinguish quoted evidence from
actual standing instructions and owns the wording of a rule. Legacy rules are
not silently erased. Task-local requirements belong in state/next, not an
ever-growing permanent list; the input schema says so, and when the rules alone
pass about 200 tokens the digest nudges — a nudge, never a cap, since a rule is
never truncated.

**What an edit did to the objective and the lanes is said once**, where it can be
fixed and where it is read: in a main edit's result and in the cut's note, on
both paths. `Objective reworded — …` when the wording differs past the
normalisation, with `Its N open lanes were kept` when any did — neutral, since a
first objective may be sharpened and a goal may change; the archive says why.
After the dash comes the change itself in one of two forms, and the change
chooses — `was: "…"` or an edit script (**A near reword is an edit script**,
below). `Open lanes that left the plan: a; b` — open before, absent after. Only a
main-authored edit can make that happen, so it is the author's own act: a check
at write time and a record for the next context. No repair is spent on either: a
lost user rule is proven by the user's words, a lane is the model's own plan;
lanes are compared as they join (`sameLane`), so a respelling leaves none
behind. `Marked done without evidence: X` — done now, not done before, and no
`evidence` after inheritance. What was joined or turned away instead is said in
the same two places: `Lanes merged by name: "…" and "…"`, `Re-sent as standing:
…` with a rewording's way out, `Restored on the user's newer words: "…"`, and
`Objective kept; the compactor proposed: "…" — stage an edit if the user changed
the goal.` Two boundary conditions are deterministic from the committed
state and are named in the same places as `State at the cut: …`: open lanes and
none active, or an active lane and `next` empty — the lane is finished but
unmarked, it waits on the user or on background work, or a compactor trimmed the
steps. Not a validation failure: refusing it would force filler steps onto a
lane that waits on the user. In the cut's note the sentence is a fact about the
cut that stays true, so a boundary a compactor wrote is disclosed to the next
context. It is never a standing line in the rendered state: that block is a
snapshot at the last cut, an order in it goes stale as soon as work moves, and
only another cut could clear it.

**A near reword is an edit script; a far one is the old wording.** Whoever reads
`Objective reworded` already holds the new wording — the author sent it a moment
ago, and after the cut it is the state's first line — so a near paraphrase
printed whole, `was: "…"`, has them compare two sentences to find the word that
moved. 0.59–0.61 wrote the note 83 times, 23.5K chars in the call results and
again in the cut's notes; most were near paraphrases, many a progress
annotation. So the change is printed as what it is. Both wordings are
flattened — case kept — and cut into words (letters, digits and `_`), compared
by their lowercase keys, left to right over their longest common subsequence;
each run where they differ is quoted as it is written, from its first word to
its last: `"old" → "new"` for words replaced, `lost "…"` for words gone,
`gained "…"` for words added, the hunks joined by `; ` under the lead-in
`edits:`, which keeps a sentence-shaped hunk from reading as the whole old
objective. Case, spacing and marks — a closing one cut, the rest never
compared — are below the comparison, so a change in them alone has no run. The
script is printed when it is shorter than
`was: "…"` as printed — the hunks against the old wording with its `was: ` and
quotes, a tie to the old wording — and not when a hunk holds a straight quote,
which would end its quotation early. Otherwise — a restructuring, a short
objective, a mark alone — the old wording is printed whole. On the 82 pairs with
both wordings recorded, the rule keeps 67 as scripts and brings what follows
the dash from 23.5K to 9.4K chars. The form says how much text changed, not how
much it matters: one gained `not` is material, and the script names it. A
fragment an objective quotes twice leaves it to the new wording to say which one
moved; the exact old text stays in the record (`ocq show`).

**150 words is a target, said as one; past twice it is counted, and kept as
sent.** The note the next context shows is measured — its body past the Title
line, the archive a main-authored edit sent or the compactor's: on the chains
behind this design the median main-authored note was 150 words, a tenth past
245, three in a hundred past 300. A main-authored staged edit whose note is 300
words or more — twice the target, the ninety-seventh percentile — is told its
count in the tool's result (`Archive note: 412 words, at least twice the
150-word target — kept as sent, and the next context shows it whole.`), and the
line asks for nothing. Nothing is refused and nothing is trimmed: a refusal
would cost the staged state or a regeneration to save reader tokens, and a
count at 150 would fire on half of all notes. The compactor's handoff is not
reported: no one can act on it.

Until 0.62.0 the line asked for the note to be cut and re-staged in the same
step, and the ask was a measured loss. In the traffic since 0.59.0 it stood on
47 of 612 staged calls and 26 of them were re-staged — 55%, against 0.6% of
the calls that carried no note: none refused, none chained to a third call,
the working state unchanged in 20, the note 378 words before and 145 after. A
re-stage is a step — about 3.4K uncached input, 36K cache read, and the edit's
846 tokens of the model's own output — spent on a note the round then reads
cached: 233 words is some 300 tokens a step, 5K over a median round of 18
steps and 17K over the longest of 57 — under 2K input-equivalents, at list
prices, where the step costs about 12K. A re-stage would break even only for a
note past 1,600 words in that longest round — at the ceiling, where the size
refusal asks already (the note's own since 0.65.0, the state's with the note
inside it before) — and only if the cut lost nothing, which
nothing measured. The line names no act, either to ask or to forbid: naming a
re-send has been over-read wherever copy did it, and the author's next tool
call is the cut, so it has no later note of its own to write. What a note
holds is the field's description's to say, and it does — target 150 words of
conclusions, not a copy of the working state.

Each checkpoint record carries the user sources of its span (`users`), written
when a handoff is saved and when a native cut is adopted, and memory resolution
accumulates them along the chain: a rule quoted from a message that has since
left the context stays provable. Records written before a record carried its
sources are completed lazily. Only when a rule is refused against the recorded
chain, and only while that chain is incomplete, are the archived rows read once;
the result is cached per session under `users-backfill` and placed ahead of the
recorded sources, so a later match still wins. Nothing is scanned while every
rule resolves or none is proposed, and an unreadable cache is rebuilt rather
than trusted.

Refusals are disclosed where they happen: a main edit reports them in its tool
result (`Dropped from the edit: …`); a compactor handoff by a warning and by the
cut's note in the summary it leaves behind (`Last cut: Dropped at the cut: …`),
because a user instruction may be leaving the working state and a warning row
never reaches the model. A generated handoff that dropped a `lost` rule spends
the repair on it: the first attempt is sent back once, *by the generator that
proposed the rule* — any other failure of that attempt hands the remaining one to
the main model — naming each entry and asking for a quote copied verbatim from
one message, or its removal; one dropped at the second attempt stands as
dropped. Both warnings are said once, by the handoff that stands, for every
attempt: what an earlier attempt lost stays refused, and stays in the note,
unless the standing handoff settled that entry — a rule of its wording admitted,
the rule retired. Nothing else an earlier attempt refused carries. An entry whose
quote is in the prompt being admitted is
the one exception: `queued` is the prompt that resumed the deferred marker, the
same text the compactor was shown as `Data.queued`, and no row of this cut.
Such an entry is dropped and named in the cut's note as waiting for that
message, with no warning, because the user's own words reach the next model by
themselves; the next cut holds that message as a row and proves the same
proposal. The live session database that motivated per-item judgement held 198
`checkpoint_now` calls over ten days, 92 of them refused whole: 48 for a
constraint entry that was not a quote from new user text — in those calls 226 of
the 325 entries were re-sends of standing rules, 83 of them cut down or merged,
and 73 were paraphrases — plus 11 for references to unavailable episodes, 12 for
archive notes without a title, 5 for first seeds missing a field, 7 for guards,
cooldowns and one invalid retirement, and 9 whose input the host could not
parse. In the session with the most calls the compactor also fell back to
native twice, once on that constraint refusal and once on a missing field: the
two whole-handoff failures that per-item judgement and carry-forward now admit.
That is an observation of one installation, not a benchmark.

Per-item judgement exposed the next loss in a later sample from the same
installation: ten refused results over three days, every dropped rule either a
paraphrase or a fragment of a standing rule or a real rule whose source message
predated the last cut, because the corpus was the new cut's user rows matched
exactly; and seventeen calls turned away as already pending, each carrying an
edit written for nothing. The archived corpus, the loose location and re-staging
answer those three. Main-authored states in that sample were never bounded —
the 52 edits that came in above the then-~1k target carried about 111k output
tokens between them — which is why the
result now returns counts and size instead of only a kept-whole note. A later
sample — 4,997 calls on 0.35.0 to 0.42.0, 4,226 admitted, 3,696 with a parsed
size: p50 1,416, p90 1,835, p99 1,973 — settled the target's fate: its note
stood on 76.7% of all results, and of the 16 ceiling refusals that followed a
staging result, 14 started from a state already past three quarters of the
budget, its distance printed on that result. The note was a constant and the
distance alone stopped nothing, so 0.43.0 drops the target — under the ceiling a
size is a fact — and the zone line moved to where the next edit's author reads
it: the cut's note names the distance and the heaviest sections. A third
review of the same dump took the rules out of that line (0.43.1): it rode
every cut of the long sessions at a fixed weight — ~553 through one session's
eleven refusals — and its levers named a pair in none of eighteen. The same
caveat applies.

Verbatim-only rules exposed the next loss in a third sample: 41 sessions, 25
with constraints, 145 entries and about 3.3k tokens between them, up to 817 in
one session — task steps, facts, one-off feedback quoted whole, a list and its
translation, 97-token sentences, near-duplicates differing by one word. Three
structural causes: a verbatim quote cannot be shortened, persist-unresent gave a
wrongly admitted entry no exit, and nothing made the author classify standing
against task. Hence the formulated rule with its proof kept beside it, the main
model's `replaces`, and the size nudge in the digest. The same caveat applies.

The formulated rule exposed the next loss in a fourth sample, one 358-episode
session with 271 `checkpoint_now` calls carrying 2,684 rule entries: the main
model re-sent its whole standing list on nearly every call, reworded from memory
and proved by each rule's own text. Every duplicate in its chain was admitted by
a main edit — reworded re-sends, and one false proof, a netlist rule pinned to
the user's opening sentence by loose location; 762 entries were refused, mostly
as `quote not found in a user message`; and a proper gather failed on a trailing
period. Hence the reworded re-send, the strict location of a quote that echoes a
rule, the resolved gather and retirement targets, and the re-sent count and
near-duplicate pairs in the digest. Replaying the 271 calls through the new
parser reports 2,395 entries as re-sent, refuses 260 and admits 25, where the
old one admitted 39. The same caveat applies.

A fifth look at the same corpus (mine.out, mine2.out, mine4.out) found where the
re-sends come from: 1,445 checkpoints re-sent kept rules — 11,438 rule
instances, 54% of all rule instances sent, ~453K output tokens — and 1,322 of
them (91%) were the first checkpoint after a cut, 36% of all first-after-cut
checkpoints, a mean of 2.8 re-sent of 5.0 rules sent. There the model reads the
kept rules under a bare `User constraints:` heading, in the list format it must
re-send whole, while the additions-only contract lived only in the tool
description; copying the list back is the safe reading under both. Hence, since
0.36.0, the heading says `already kept across cuts — send only new rules`, the
field's description says the same, and the tool description names
`constraints` as the exception to `lists replace`. The measure is the share of
first-after-cut checkpoints that still re-send, read with mine4.mjs on
checkpoints authored after the install.

The wording took the re-sends from 36–52% to about a tenth and no further: 32
of 312 calls on 0.46.0–0.47.0, 116 of the 135 bare strings since 0.46.0 being
kept rules copied back. The model's own recorded reason for one: "The
constraints list replaces, so I must re-send all of them." Within a context the
note teaches — 17 of 18 comply afterwards — and a cut wipes the lesson, so the
residual is the first checkpoint after a cut. There the model writes the
`working` field by field from what the summary shows it, and a field named like
the summary's list of rules has a current value to copy. Every sentence that
could say otherwise already said it; so, since 0.51.0, the name says it. An edit
takes new rules as `addRules`, the verb-named sibling of `retire`; `constraints`
stays as its alias, its entries read first when both are sent; the heading reads
`Kept user rules (carry over unsent — addRules takes only rules not listed
here)`; the tool description says `lists replace; for rules, omission drops
none`; and the digest states `11 kept rules (none new)` when no rule entry was
sent — a fact, never a reproach, since a reproach invites the very re-send.
Content attraction is evidenced (arXiv 2611.30624 §5.4); delta-naming is not,
so the field's description leads and the name is the second signal at the first
call after a cut. An object-only schema was weighed and withdrawn: until 0.40.0
it made the host refuse whole calls. The measure is the `note: standing rules
re-sent, already kept` row of `ocq health` per 100 calls by build, 0.51.0
against 0.46.0–0.47.0 — about 10, target under 5.

The formulated rule's drops exposed the next loss across the whole local
database: 3,374 checkpoint records, 25 cuts with drops, 60 dropped entries. Nine
rule texts do locate in a user message (two exactly, seven loosely only) — real
rules lost for want of a locator — and 51 do not: 21 echo one standing rule
(re-send noise, no loss) and 30 echo none, real rules sent with a paraphrased
quote (one cut, 11 entries), none at all (another, 6) or a translation, lost at
the cut with no repair spent on them. Of 31 head duplicate pairs, 29 share a
proof message, one-word synonym swaps. Hence the rule's own words as its
locator, the negation guard on it, the scope-word guard on the same-proof
extension, the repair for lost rules, the ranking of candidates and the warnings
said once. The same caveat applies.

The author keeps only information needed for the next decision or action, an
unresolved uncertainty, or expensive rediscovery. Host/project instructions stay
in their authoritative sources. Archive notes are the cut's written conclusions and search cues — what was worked
out and why, what was ruled out, what is still unsure — not a second
working-state copy. The working state renders its fields in the order they are
needed — the objective, the lanes, the rules, the state, the steps, the
references — and an empty section is absent, the lanes' block included. The
latest note's body rides with the working state into the
next context, headed by its episode id alone: the Title line labels the catalog
entry, not a conclusion. A pointer alone did not work — across ten sessions the
latest note was fetched after under a tenth of cuts, while the findings that
mattered were written there. Older notes wait behind the pointer.
Gate notices and reminders ask for normal work
or direct authorship, never a preliminary summary for a compactor that already
has the data — and they always send the model back to work: they state when the
cut lands, and never ask it to decide in that reply or end its turn first.

The prompt asks for English: the archive note and every working field, whatever
the user's language — quotes verbatim, a term that is not English in backticks —
while `replyLanguage` carries the user's language for the reply and for `recall`
queries. A limited prose check judges the note and the prose fields a handoff
sent — the objective, the lanes, the rules that are not their own quote, the
state, the steps and the references — on the settled state, so text carried
unchanged from the prior one never counts, a rule that is its own quote is the
user's pinned words, code spans and path-like tokens are evidence rather than
prose, and only a preponderance of non-Latin letters counts — Cyrillic, Greek or
Arabic drift is drift too. No user message authorizes another language, so the
archive is never asked to anchor a note. A drifting note or field is never fatal:
a main edit is refused by name and nothing is staged; a generated handoff is
repaired once, then its note is reduced to the episode's name (`Title: E12`) and
the drifting fields kept and named, rather than dropping the cut to native
compaction for a label. It is not a general language detector. The parser does
not prove semantic completeness.

A main-authored working state has no size target: `memory.budget`
(default 2,000) is a ceiling, and the compactor's prompt asks it for at most
about 1,000 estimated tokens — the lesser of 1,000 and 60% of the budget — as an
aim, not a quota. Count all rendered
headings, references and gap disclosure — the state its
author writes. The kept rules are counted apart: their block, heading included,
weighs on its own (`rulesWeight`), and the same ceiling holds over it as a
finding, never a refusal, since only the user's words retire a rule. Before
0.56.0 the ceiling judged the whole block, rules and all, and a ceiling over a
weight the author cannot move refuses on it every time: of 19 states refused for
size on the live store, 16 fit the ceiling on their own content, while 17 kept
rules rendered at ~540 tokens, 27% of the ceiling. The author read `~2177
tokens, above the 2000 ceiling by ~177` having written ~1637, so its count never
reconciled and each retry overshot by roughly the rules' weight — 19 incidents,
~1,750 tokens wasted each plus ~860 for the re-send. Ruled out: raising the
budget for everyone (it loosens the author's discipline for no reason),
spilling or truncating an authored edit (the author owns the state), a per-step
injection of rules (the same per-step cost through a new path), and refusing an
admission that would cross the ceiling (which rules stand is the user's call,
and a refusal makes the author choose). The block's bound became `2 × budget +
rules` with 0.65.0 — 4,000 at the default, 6,000 only for a user holding ~60
standing rules; `budget + rules` before, the note inside the state's ceiling —
written once per cut and read at cache-read price after. A working
state sets `metadata.keepID: null`, so OpenCode keeps no verbatim recent tail
beside it; a staged cut applied at its call-time boundary instead names the row
after it, keeping that newer work live, and archives it for the next episode. System instructions, tool schemas, and
later conversation are **additional**.

**The archive note is a second document under the same ceiling, counted apart
since 0.65.0.** The note — the cut's conclusions, its heading included — is
measured on the block it renders (`note`) and judged against the whole ceiling
on its own, as the state is on its own (`size`); neither is subtracted from
the other, and a note never triggers or blocks a spill. Through 0.64.0 it rode
inside the state's size and stood among its sections, a lever of the state's
overshoot: the ceiling restrains what the author writes, and the note is the
author's text. Measured on the live store, what that refused was the state. Of
101 size refusals of edits carrying a note since 12-20, 67 (66%) held a state
that fit the ceiling on its own content; the refused edits were 2,150 tokens at
the median, 150 over the ceiling, and 10 of the 11 notes past 500 words were
among them. A refusal costs a round and half the note — the 56 whose repair
named it cost 109K refused tokens and cut the note from 312 to 198 words on the
retry (the 150-word paragraph above prices that re-send) — while the note on
its own almost never reaches the ceiling: over 6,826 staged notes the median
was 280 tokens, p99 867, p99.9 1,694, and one crossed 2,000. Ruled out: a lower
ceiling for the note (a second number to reconcile, for one refusal in 6,826
notes) and leaving the note as the state's lever (the loss above). The kept
rules' precedent is not this: they ride apart because they are the user's
words, which no author may cut; the note rides apart in the count only, and is
judged — on its own block, by its author's one lever — against the same
ceiling.

Lanes live in that block and nowhere else, which is the whole of their cost. The
working state rides the request as the checkpoint summary, first in the history,
and changes only at cuts: within an episode it is a cached prefix, written once
at the cut and read at cache-read price by every later request, so a lane list is
a few dozen tokens paid once per cut, inside the budget — not a per-step
cost. A plan tool updated between cuts — the flat `pending | in_progress |
completed` list other harnesses keep in a head block — re-stamps that prefix at
each update (Claude Code #68140 measured 16.7M tokens of cache writes in 14
minutes against one), on a cadence the plugin cannot price and the model cannot
see; reminders fired against a maintained list cause performative churn
(Claude Code #56415, #40573); and the list is still lost at the cut (Codex
#38931, Claude Code #8544, #979). Between cuts the live conversation already
holds the plan. The always-on set — the `recall` and `checkpoint_now`
descriptions and the schema — moved from 998 to 1,135 estimated tokens and its cap
from 1,000 to 1,150 with lanes, 1,216 with 0.36.0, 1,220 with 0.39.0 — the cap
itself: a size-refused edit is now a base the next call continues on, and the
terms of that carry stayed in the refusal — and 1,228 with 0.40.0, the cap 1,230:
eight tokens for the constraint union, which ends a host refusal measured on 1.66%
of checkpoint calls — and 1,220 with 0.43.0, the cap 1,220: the ~1k aim left the
description, since no size under the ceiling is a finding — and 1,232 with
0.45.0, the cap 1,240: twelve for the archive's *required unless an earlier
edit of this round carries one*, since a retry over a size-refused edit sends
the state alone — and 1,240 with 0.45.1, the cap unchanged: eight for *since
the last cut*, since a cut that lands mid-round ends the base — and 1,240 with
0.46.0, the cap itself: the spill is not said in the description, since the
author need do nothing about it up front — the result sentence and the state's
pointer say it — and an advertised spill invites long items. With 0.53.0 the
measure takes in the recall input schema, always-on like the rest: 1,415, the
cap 1,420.
Every policy sentence that can wait
lives where it costs
nothing until used (the compactor prompt, the digest, the validator's messages,
the idle notice). A future plan-tool proposal re-reads this paragraph first.
For a **valid main-authored edit**, the result states the digest of counts,
size and pinned rules whatever the size — a fact, never a finding — and the edit
commits whole: no truncation and no generation merely to
shrink it — with one exception, the **spill**. The ceiling is the author's own
size, the kept rules apart (above) — and, since 0.65.0, the archive note's on
its own block: judged first, so a note over it refuses the edit whatever a
spill could do for the state, and no spill is written for a refused edit. Past the ceiling, an edit whose
weight is its `state` moves the fewest of its longest items that land the
rendered state, pointer included, under the ceiling less 100 — room for the
estimate and for the cut's own measure — while its State block keeps 150, so a
spill has not emptied the state to save an edit whose weight sits elsewhere;
one item alone cannot spill, and the pointer's own weight is counted, so a
state of many small items plans against it. The items are appended verbatim to
the session's file, `<data>/opencode/nextdcp/spill/<session>.md` — `<data>` is
XDG's data home, else `~/.local/share` (`~/Library/Application Support` on
macOS) — as one `## <minute UTC> — N items` batch, its gists then its items
numbered; the directory is 0700 and the file 0600, a state holding the user's
words and their paths; never deleted. The state keeps a pointer, `{file,
batches}` — the latest three batches, each by its minute and gists — which
renders after the lists and before the conclusions as `Spilled state (…)`, to
read when a decision needs an item. The input schema has no such field: the
tool writes the pointer, a generated handoff carries the base's, and a pointer
to another file carries nothing — so a fork keeps its parent's pointer until
its own first spill names the child's file alone. The write happens for an
edit that stages, before its proposal is held: a failed write refuses the edit
as it stood, with the sizes before the spill, and no refused edit leaves a
batch behind. With no plan, the edit is not admitted, with the overshoot of
the edit as sent, how much to
cut — at least that much, more rather than less — its heaviest sections, at
most three, each of at least a
twentieth of the ceiling, never the rules — and the repair named (move
reference detail into a file, then send the one field the refusal names — the
heaviest of the state, the steps or the lanes — alone at the
size it lands, no less than 100 tokens for a list, or the
heavy ones together when no one lands there, or the changed fields shorter
or empty when no lever covers it, over the
refused edit, or send `{}` for compactor generation; a refused re-stage over
a staged edit says instead that the earlier staging stands and its cut lands at
the next step, and over a bare boundary it offers the retry as the next
step's only call, which lands no bare boundary's cut). The archive note is no
lever of the state's: its weight is its own, under the same ceiling. Over that
ceiling alone — the state fitting — the edit is refused by its own refusal,
which names the note's overshoot and that the state fits (`the archive note is
~2100 tokens, above the 2000 ceiling on its own by ~100 — the working state
fits (~900 tokens)`), its one lever (`keep the cut's conclusions — what you
concluded and why, what is ruled out, what is still unsure — at its 150-word
target`) and the same three tails; where a base is kept, the repair is the
archive alone at its landing, by the state's rule on the note's own overshoot
(`send the archive alone at ~1800 tokens or less (now ~2100), leaving the other
fields out — they carry from this edit: {"archive":"Title: <name>\n…"}`).
Over both, one refusal: the state's, with the note's overshoot beside its own
(`above the 2000 ceiling by ~160, and the archive note ~2400, above it on its
own by ~400`), the note carried to its target in the state's clause, and one
call repairing both — `send state and the archive alone — state at ~1140
tokens or less (now ~1500), the archive at ~1800 tokens or less (now ~2400) —
leaving the other fields out — they carry from this edit:
{"working":{"state":[…]},"archive":"Title: <name>\n…"}`; with no lever, both
re-sent shorter (`re-send the changed fields and the archive alone, both
shorter`);
a staged edit that revalidates over the ceiling at the cut is
refused with the overshoot alone — the state's, or the archive note's — its text reaches the next context beside a
state generated in its place, where section advice would be stale — and the
compactor regenerates once, its repair prompt naming the same sections with the
rules kept whole and no retry clause, or the note with its one lever: a second
failure there is accepted over
the ceiling. A staged edit that gave way may have written a spill batch no state
points at: the cut's note then ends `this state was generated at the cut; its
batch <minute> in <file> is unreferenced`, since the file holds the items
verbatim. Past three quarters of the ceiling, every size named to the
model — the digest and the cut's note — names the headroom too, measured on the
author's own size, and the cut's
note, for either author, the heavy sections the next edit's author can shorten,
by weight alone — the refusal's `heaviest:` line likewise, the rules left out
and no lever, since the note rides every cut of a long session and there the
rules led it at a weight that never moved (0.43.1) — so the next edit's author
can aim a
cut before it overshoots; the rules' own weight rides both apart (`; kept rules
~540, counted apart`, `, the kept rules ~540 counted apart`), and alone over the
ceiling they are their own entry in the note, at any size and for either author,
with the two levers and a warning row to the user — never a refusal, for the
cut lands; since 0.65.0 the archive note's weight rides both apart in the same
way (`; archive note ~300, counted apart`, `, the archive note ~300 counted
apart`), with its own headroom past three quarters, and alone over the ceiling
it is its own entry at any state size — `The working state is ~900 tokens, the
archive note ~2100 counted apart, ~100 over the 2000 ceiling on its own: keep
the cut's conclusions — what you concluded and why, what is ruled out, what is
still unsure — at its 150-word target` — since that is the shape an over-long
note lands in: a compactor's handoff stands over it, and the next edit is the
one to shorten it. Over both, one clause, the note riding the state's as in the
refusal — `~160 over the 2000 ceiling, the archive note ~2400 counted apart,
~400 over the 2000 ceiling on its own: cut at least ~160, more rather than
less, and the archive note to its 150-word target; heaviest: …`;
a generated state that stands over the ceiling carries the cut clause there as
well. For **compactor
generation**, when neither attempt stands the valid candidates are ranked — in
budget and in English before one that is not, then the one that
dropped the fewest lost rules, then the shortest — and the best commits, with a
warning that names the choice. Since 0.65.0 a candidate is in budget when each
of its two documents is, and the shortest by both together; an attempt's
failure is the state's (`Working state exceeds its budget (…)`) or the note's
own (`Archive note exceeds its ceiling (~2400 > 2000 estimated tokens, counted
apart from the working state): keep the cut's conclusions … ; nothing was
truncated`), the state's first when both are over — and the warning names
either that stands over (`The archive note exceeded its ceiling (2400 > 2000
estimated tokens, counted apart); accepted …`). Never slice
constraints to meet the budget. When no valid handoff exists, or essential
checkpoint saving fails, leave `event.result` unset and disclose native fallback
as an unbounded exception.

Save the structured checkpoint and its archive note before returning
`{ summary, metadata: { nextdcp: { version: 2, build, author: "main" | "compactor", model? } } }`:
`model` names the stateless model that generated the state, when one did, and
the record carries it as `generator`. `build` names the nextdcp build that
wrote the record, and the record carries it too, since `ocq state` reads
records and a row's metadata dies with its row; `version` is the record format,
not the build. A record without `build` predates 0.35.0. The record also carries `note`, what the
cut itself found — the state's size (its author's own, the kept rules and the
archive note apart),
its distance to the ceiling and its
heaviest sections the author can shorten once past three quarters of it,
whichever author wrote it, the kept rules' weight with theirs, the archive
note's with its own distance, and kept rules or the archive note
alone over the ceiling,
entries dropped at the cut, what the cut
did to the objective and the lanes and the lane boundary it left (section 4), a
staged edit left unused, a note reduced. The summary ends with it (`Last cut: …`), so
the next model hears what a warning row never tells it, and a re-render from the
record alone reproduces the stored summary byte for byte. OpenCode renders the
checkpoint wrapper plus whatever `keepID` keeps live. A repeated hook with the
same committed boundary renders that saved handoff without another model request.

The live handoff contains current work and the last cut's conclusions, not an
episode directory. One pointer gives `recall id=catalog` / `recall(query)`.
Older notes and old originals are fetched only when needed. Summaries remain lossy;
recoverability depends on successful archive writes and use of recall.

## Scheduling: capacity first, preferences second

### Three meters

- **Retained conversation (automatic mode):** the latest completed summary and
  native `metadata.recent` tail plus persisted rows after that checkpoint,
  reasoning included, excluding older archived rows. This meter schedules
  the overdue-checkpoint safeguard. Replaying hosts (GLM) carry reasoning in
  every later request, so it is genuine retained growth; `usageScale` absorbs
  hosts that strip it.
- **New durable growth:** persisted rows after the completed checkpoint. Count
  user text/skills/attachments, retained assistant text/reasoning/tool data,
  shell output, and relevant injected text; exclude the retained
  checkpoint/tail. It schedules explicit `budget`/`idle` overrides, gives every
  admission its identity, and prevents zero-growth recompaction loops.
- **Complete request projection:** assembled hook messages, system parts, and
  serialized tool definitions, including checkpoint/tail, skills, shell, and
  media. This meter requests capacity recovery before honoring any soft hold.

Returned evidence — successful tool results except `question`/`checkpoint_now`,
plus foreground shell output — is a mechanical subset of durable growth. It
buys temporary room until it ages out and is excluded from baseline learning; it is not
a claim that every result is necessary.

Text estimates use chars/4 with Han/kana/hangul near one token per character;
media has fixed estimates. `usageScale` applies the median of up to three usable
provider-input-growth/estimated-growth ratios. Samples exclude checkpoint/model
boundaries and implausible ratios. Cache accounting and provider behavior remain
assumptions to validate against traces, not exact tokenization.

On each eligible context build, before any held-round or low-growth return:

```text
reserve = explicit hook maxTokens, else advertised output, else 8192
capacity = max(0, min(contextWindow - reserve, separateInputLimit) - 1024)
```

If the calibrated complete projection exceeds capacity and there is new growth,
clear the soft hold/gate and request compaction. Running compaction and staged
reverts are left alone. Unknown windows disable this plugin capacity check and
automatic soft budget; explicit soft thresholds still work. Native recovery is
unchanged. This is a queued recovery request, not a guarantee that every provider
request fits: fixed instructions/tool schemas, later hook/transport changes, and
estimation error can still dominate.

### Soft scheduling, guidance and the gate

Automatic mode compares the retained conversation with a **live threshold**:
the adaptive baseline plus a temporary fresh-evidence allowance. An explicit
`budget` overrides it with a new-durable-growth threshold; `false` disables soft
gates and reminders. An explicit `idle` independently overrides/disables the
next-prompt path. Neither disables manual compaction or the known-window
capacity check.

- **Fresh-evidence room:** returned evidence after the checkpoint and since the
  last successful turn end (an `idle` row whose outcome is not `interrupted` or
  `failed`) earns weight 1 for 12 assistant steps of age, then declines
  linearly to 0 at step 28. Interruptions, failures and steering continue the
  same work, so they do not reset it. Ages are per result, so later reads never
  rejuvenate older ones. `allowance = min(1.5 × weighted, capacity − requestOverhead − baseline)`,
  where overhead is the projected request minus the retained conversation, so
  instructions, schemas, output reserve and margin stay out of reach. The
  allowance applies on the very build carrying the results, clears an open gate
  that is no longer crossed (so round end cannot repay it), and is
  diagnostic-only in `/memory`.
- **Pause reminders (automatic, tail placement only, mid-round only):** a pause
  is the latest assistant step being a successful step of the model's own work
  that keeps working: it follows the model's own previous step rather than a
  user row, calls tools (so the round continues) with no newer user row and no
  `question` call pending a human answer, and none of its tools failed. Visible
  text is not required. Replaying a 1,208-request session with 45 cuts against
  a 47k growth floor: 63% of requests carried no visible text, so a gate of 60
  estimated tokens of text or applied edits fired its first reminder at a
  median 60k of growth (p75 92k), where any successful step gives 49k (p75
  52k), fires 41 reminders against 31, and leaves 10 credits spent carrying
  growth past the floor before the cut, against 1,023. A
  finished round is left to next-prompt scheduling: a due cut runs before the
  user's next message is admitted, carrying that message as a relevance hint,
  and needs no extra model step. A pause is suppressed when that step's own
  returned evidence plus newer input exceeds 5% of the baseline: those results
  are unseen. A reminder also requires new durable growth of at least 25% of
  the baseline since the checkpoint and since the previous reminder.
  Independently, a complete projection at or above 85% of safe
  capacity warns once per checkpoint, with the same growth floor. Delivery
  identity is (checkpoint, assistant-step count): an identical rebuild replays
  unanswered guidance; a new step marks it delivered. A cut resets spacing.
  Reminders never queue admission, and none is offered while a cut is running,
  guarded as pending or cooling down. They are omitted when they would not fit
  capacity and skipped with `notice: "system"` to avoid rewriting the
  cached prefix for optional text. Replaying this session's own 277-step history
  placed 9 reminders against 9 actual checkpoints, four of them at or within six
  steps before one; that is a sanity check, not a benchmark.
- **Mid-round crossing:** open one gate for the current round/checkpoint. Append
  a clearly automated notice at the conversation tail (provider user role), or
  a system part for `notice: "system"`. It states one thing: a compaction lands
  right after this step, and the task continues afterwards. The model's next
  step still has raw context; the following build requests the actual cut.
  Continue is the default and needs no recap — the compactor writes the state
  from actual history — and `checkpoint_now` as the step's only tool authors
  that state instead, without a second generation. No compactor summary is
  prepared during that evaluation step. A required notice that would exceed
  capacity yields to capacity recovery.
- **No later build:** a round ending with an unheld open gate repays its crossing
  as a next-prompt marker (threshold 0), so the cut runs before the user's next
  message is admitted, carrying that message as a relevance hint; without the
  next-prompt machinery it requests compaction directly. A subagent's round
  end is scheduled the same way: its report is already delivered, so a cut
  made there would be read by nobody; a follow-up to that session resumes the
  marker, and a session that ends there reads no cut.
  Without a live round, an eligible crossing requests compaction silently. For
  explicit budgets only, a recent tool failure postpones the soft decision during
  diagnosis; never capacity recovery or the automatic safeguard. Guards/cooldowns
  suppress repeated admission.
- **Successful-turn scheduling:** include final retained output, then persist only
  `{ checkpoint, after, tokens, threshold }` when due, comparing the automatic
  baseline (the successful turn end has reset evidence credit) or the explicit threshold. No idle
  summary request. A staged cut that closed the round takes precedence: its
  marker keeps the hold, and that cut reuses the staged boundary and its edit.
  The next prompt hook verifies that exact branch/boundary, recomputes new
  growth for admission identity, and awaits compaction admission, not
  generation, before admitting the new message. The first 2,000 characters of
  the trimmed message become labeled relevance evidence — never a user row, so
  they can neither add nor retire a constraint. Reopening alone does nothing.
- **`checkpoint_now`:** refuse a staged revert or a round that is not active, and
  report an already running cut or one already staged. The call **stages the cut
  at its own step boundary** instead of requesting compaction; its result says
  **Prepared** and asks for the next tool call, because in the sample above the
  round ended, with no further tool call, within two steps after 10 of 106 such
  results. Tool work that continues the round applies it there, with newer work
  riding live beside the summary (`keepID`) — except over a bare boundary,
  where a step calling `checkpoint_now` alone is no such work: the retry of a
  size-refused edit must reach its base before that cut, while a staged
  edit's cut lands there whatever the step calls. A final reply keeps the staging:
  the cut lands at the user's next message, at the staged boundary and with its
  edit, and the final reply and the new message ride live beside the summary —
  unless it stopped the turn by accident (**idle backstop**): a plain text step
  right after the call, no question in it, while the staged state still lists
  next steps or an open lane and nothing runs in the background. Across one
  installation 22 of 1,070 calls in 21 sessions ended that way, 21 with next
  steps open — measured before lanes existed. With no step listed the notice
  asks for the next lane to be opened — its `doneWhen`, then its steps — and it
  still allows ending the turn when the user's input is needed, so a lane that
  waits on the user costs one round at most. The host's
  `experimental.idle` hook runs between turns, before the execution completes,
  and input admitted inside it runs in that same execution: there the plugin
  sends one synthetic follow-up notice — labeled automated, never a user's words
  and never a user row, so it neither adds nor retires a constraint — and the
  runner continues; the next tool call lands the cut as above. Once per staged
  boundary, at most twice per execution: two hooks of one boundary send one
  notice, since the first to finish its read resumes it and the other finds it
  resumed. A notice the host refused delivered nothing, so it spends no attempt:
  the boundary may be continued at a later idle, and the miss is warned. New
  input, a question in the reply, a `question` call, background work (its own
  notice wakes the session again), a subagent reporting to its parent, or a hold
  re-staged, applied or consumed while the rows were read rules it out. A failed
  or interrupted round applies it as continued work. An open gate is only
  a schedule: the call answers it, staging the edit normally and clearing the
  gate. No once-per-round restriction; a completed cut moves the boundary,
  permitting another edit. Pending, duplicate-boundary and cooldown safeguards
  apply at staging; a concurrent duplicate of the same publication shares the
  staging, while a later call in the round continues on the earlier edit — a
  re-stage over a staging, a changed-fields retry over a size-refused one, each
  carrying the recorded steps; a second checkpoint call of the same step is
  refused by name, and `{}` never replaces a staged edit;
  a refused apply is explicit and re-stageable.
- **The staging's record** (0.64.0): a staging survives a plugin reload. It is
  written to `sessions/<id>/staged-cut` before the call is answered, and every
  hook of a fresh instance — context, compaction, round end, idle, prompt,
  `checkpoint_now`, and a memory status that would otherwise say idle — reads
  the record once and puts back the hold before it reads one. It is judged
  where it lands: a staged revert, a cut landed since (this plugin's or a
  native one), or a boundary that left the transcript together with its round
  makes it stale — removed, restoring nothing. The record goes with its hold:
  removed where the hold is consumed, refused or replaced, kept when the
  refusal is an unloading instance's, and never imported by a fork. A malformed
  record is dropped once; a read that failed is read again at the next hook.
  The window a reload leaves open is the cut itself: the record is removed
  where the hold is consumed, not after the commit, so it cannot re-arm the
  instance that replaces this one mid-cut — and a cut that fails or is
  interrupted from there loses the staging, as before 0.64.0.

All admission paths share one session guard. Context hooks never await the
runner's compaction; prompt hooks share its admission promise. The guard clears
on outcome/rejection, a verified successful execution without running compaction,
or a three-minute timeout. A failed cut imposes a three-minute retry cooldown.
Gate, explicit-budget spike, manual-checkpoint, and capacity counts are telemetry, not controller
inputs; reminders are visible only as the last in-memory decision. Model-window lookups are cached per provider/model.

Admission returns an explicit `requested`, `already-pending`, `not-admitted`, or
`failed` outcome and resolves it for a refused request too. Concurrent callers
share the admission result, including a failure; guards, cooldowns and duplicate
attempts are not successful new requests. A round end, idle pass or prompt hook
whose step fails with scheduled work undone warns whatever the debug flag: what is
undone, and what follows — a staged cut stays staged, the next build re-measures
a crossing it did not repay, a prompt is admitted unchanged, a marker not saved
admits the next prompt without a cut. The one silent case is a deleted or
disposed session, whose cancelled work was wanted gone.
Only accepted early requests count. A refused/failed edit is not staged for a
future cut. No tool waits for the cut that needs its own step to finish.
Host outcome events, not saved/prepared handoffs, establish completion separately.

### Read-only accounting

`/memory` is a TUI dialog backed by the portable `nextdcp.memory.get({ sessionID })`
RPC. It is not another model-visible tool or a source of automatic prompt text.
It reads the session and saved metadata directly, without invoking ownership
saves, archive adoption/inheritance, scheduling hooks, model generation or writes.
The TUI calls through `src/session-rpc.ts`, as `/method` and `/compact-model` do:
it resolves the session's Location and reads the current client per attempt, and
retries only `rpc.unavailable` during cold plugin registration — at most five
times, with abortable backoff. The native dialog bounds its scroll viewport to
terminal height,
supports keyboard/wheel scrolling, and releases resize/focus resources on close.

Show current summary and native `metadata.recent` characters/estimated tokens,
new durable row growth, retained total, calibration and threshold scope. In
automatic mode show the live threshold, its adaptive baseline, the temporary
evidence allowance recomputed only for the same model, checkpoint and round as
the last build, and the baseline bounds. Retain only numeric counts
for the last context-hook projection: messages, system parts, serialized tool
definitions, total, output reserve, safety margin and known capacity limits.
Include this plugin's gate notice in those counts. The projection is a timestamped
observation at this hook, not a reconstruction of a future or final wire request.
Row estimates are not added again to the message total. Raw latest provider
input/cache/output/reasoning counters are a separate measurement with its source ID.

Last decision/hold and completed/failed cut reasons are small in-memory diagnostics.
Show saved checkpoint authorship when known; do not infer generation from admission.
Reload discards them and the request observation; missing values stay unavailable,
and an older checkpoint's request snapshot is labeled stale. Host checkpoint rows
can still establish a recorded outcome without inventing its trigger. No summary
text or prompt bodies are copied into diagnostic state; no extra model request,
tail tuning, or durable telemetry namespace is added.

### Adaptive baseline

Persist learned entries per **main model and actual project**, versioned so
older growth/demand budgets reseed instead of masquerading as this policy. A
committed custom handoff closes a cycle; ordinary subagents and unknown windows
do not train it. Recall frequency is not a control signal.

For context window `W`, output reserve `O` (fallback 8,192) and separate input
limit `I`:

```text
capacity = max(1, floor(min(W - O, I) - 1024))
start    = min(capacity, W / 2, 200000)
floor    = ceil(0.75 * start)          ceiling = min(capacity, floor(1.5 * start))
routine  = durable - returnedEvidence  (per committed cycle)
target   = retainedAtCycleStart + 28 * EMA(routine / assistantSteps)
next     = clamp(target, max(floor, ceil(0.8 * prev)), min(ceiling, floor(1.5 * prev)))
```

EMAs are half-weight; observed span feeds only the short-cycle diagnostic,
which refers to the upper policy bound, never physical window exhaustion. A
changed window can force an immediate clamp. Excluding returned evidence keeps
one read-heavy cycle from permanently raising the threshold for ordinary work;
such reads get temporary fresh-evidence room instead. Neither 200k, 28 steps nor the step
limits are benchmarked quality or cost optima, and the baseline is a fallback,
not a checkpoint cadence. Storage failures report and fall back to defaults.

### Explicit-budget spike hold

Only for an explicit positive `budget`: at a soft crossing in a live round, if
the last ten assistant steps' durable growth rate is at least twice the learned
rate, hold soft compaction for that round. It requires a learned rate and a
known window; **complete capacity is rechecked on every eligible build before
the hold**. The hold is in memory — no record, unlike a staged cut's — and
expires on success, failure, interruption or plugin reload; it writes no idle
catch-up marker. The automatic safeguard never uses it.

## The work method

An optional block of guidance, on by default for new conversations, so that a
rough prompt reaches a finished result without a second round of supervision:
judge the request before building, ask what only the user can settle,
challenge the user, the agents and itself in the right balance, research →
design → implement, finish verified. It is guidance in the conversation's
instructions, not a hook that blocks: nothing here is enforced by code, and
the user's explicit instructions override it. The text is `METHOD_PROMPT` in
`src/prompts.ts`; `src/method.ts` arms and toggles it, `src/method-rpc.ts` is
the toggle's RPC schema and `src/method-toggle.ts` its TUI command.

### Carrier: one instruction entry

The method is one session instruction entry, key `nextdcp.method`, written
through `ctx.session.instructions.entry` (`put`, `remove`, `list`). The host
renders it as a stable `<context key="nextdcp.method">` block in the session
instructions: part of the cached prefix, re-read from the database at every
step, carried across compaction, inherited by a fork, and removed by a flag the
host keeps on the entry's row — rendered once as "no longer applies" and
restored, as a change, by the next put. It costs nothing per request beyond
its tokens in the prefix.

The entry is the state. nextdcp keeps no separate armed flag: a session has
the method when the entry is present and not removed, whichever process,
reload or toggle wrote it.

### Arming: the prompt hook, main sessions only

Each session is judged once per plugin lifetime (an in-memory set of the
session ids already judged, so a long conversation is not re-read at every
prompt). The prompt hook runs before the admitted message is stored, so the
session's rows at hook time describe the conversation so far. The judgment,
in the cheapest order that can end it:

1. The entry is present — on, however the conversation started (written by a
   toggle, or by an earlier load of the plugin). Done.
2. `parentID` without `fork` — a subagent session. It gets no method: the
   host creates subagents without the parent's entries, a subagent has no
   user to ask, and its prompt is written by a model that already carries
   the method. Done.
3. The `method` option is `false` — off, and the conversation's rows are not
   read at all. Done.
4. User rows exist — an existing conversation, which stays as it is. Done.
5. No user row at all — the conversation starts here: the entry is put and
   the session marked fresh.

The option is read before the rows because a long conversation's rows are the
one expensive read of the judgment, and with the option off they could only
end it the same way. A fork inherits the entry as it inherits every entry and
is never fresh: it is caught at step 1 or 4. A failed read or write is said
once (`dropped`, whatever the debug flag) and the prompt is admitted
unchanged; the session counts as judged either way, so one failure costs one
warning.

The option governs arming alone. `method: false` leaves a new conversation
without the entry; `/method` works whatever the option says, and a session
that carries the entry stays on when a later load is run with `method: false`.

### The first-step notice

An entry put at prompt-hook time is part of the same step's initial baseline,
so arming spends no "context changed" notice. The method text alone is a
standing rule, and models rarely volunteer the judgment unprompted
(2605.25284), so it is asked for explicitly once: the first build of a fresh
session appends one request-scoped tail message (`METHOD_NOTICE`) before the
carried working state — a trigger that points at the block, not a restatement
of it. It is optional like every tail notice: dropped when it does not fit,
never a system part, and consumed by that first build whether or not it fit —
so it never fires after a reload, a toggle or a cut.

### `/method`

A TUI keymap command with the slash name `method` (the picker pattern: a
client RPC to the plugin's server half) for the session on screen. It reads
the entry: present → removed, absent → put, and answers with the new state for
the toast. A subagent session is refused with a reason. No model step runs. The
call names the session's Location (`src/session-rpc.ts`): the host routes a
call that names none to its own working directory, which is not a worktree's
session, and retries only the host's `rpc.unavailable` answer while a cold
Location boots its plugins. A declared refusal is the toast; a system error or
a transport failure shows the command's generic text, which names no internal
method, and only while the session is still on screen.
A removal renders as "no longer applies" at the next build; a put
mid-conversation renders as a "changed" context notice that folds into the
baseline at the next epoch advance. A toggle never marks a session fresh:
the notice belongs to a conversation's first step alone.

### The text, part by part

**Preamble and the direct path.** The block says what it is for, then its own
off-ramp: a question, a lookup, a typo or a small fix that is cheap to
reverse gets the direct result and none of the parts. The gate is two
conditions, size and reversibility, because a one-line migration is small and
catastrophic. Every step scales to the request and one that would be busywork
is dropped, the rule Claude Code applies to its own advice: overthinking
trivial tasks wastes up to ~1953% of tokens (2509.03581), and a ritual with
no off-ramp grows without end — one framework's one-paragraph rule became
3,061 lines and its forced questions drew a user revolt.

**Understand.** A look at what the request touches comes before asking,
because the repository answers most questions itself (2502.13069). What
remains is asked in one batch, at most three questions, the recommended
option first — a ceiling with zero as the normal case, since a count limit
suppresses needed questions as well (2612.26901), and one batch keeps 86–94%
of always asking's reward at 36–73% lower cost (2610.24411). Only questions
that change what gets built are asked. A default is named only when the user
could have decided otherwise: the measured failure is silent misframing
(2605.09698), and a list of defaults is restatement.

**Challenge.** Three inputs, one rule: the request, a suggested approach and
an agent's report are evidence, not verdicts. The balance is held from both
sides. Against over-compliance: a better way that changes the result, the
cost or what is hard to undo is raised once, the concern and the
alternative, and a worse suggestion is never followed silently. Against
manufactured disagreement: silence is the default when the asked way is as
good; taste — only the user's preference at stake — is the user's and
followed silently; and the text claims nothing about what the user prefers,
because a standing duty to find fault is what "the user is not always right"
becomes in practice, and prompted self-challenge barely moves correction
anyway (2606.05976) — the independent reviewer is where the pushback comes
from. Whose call: the model's when the user delegated, favors its judgment or
cannot answer; the user's otherwise, asked once and waiting for what the
answer changes, with nothing costly to undo running before it — the test
every shipping agent applies to its own questions. A concern about what is
costly to reverse is itself the request for an explicit confirmation; given
it, the model complies and says the disagreement once. Two stop rules close
the loop: a decision the user made stands, kept in the working state so it
survives a cut, and is never re-argued; and a repeated request is not new
evidence — with nothing left to improve, the model says so and changes
nothing, since no model declined a redundant refactoring on its own, and
agents resumed editing after declaring themselves done (2610.36346). An
agent's report is re-checked where the next step depends on it; a wrong one
is fixed or re-run and surfaced only if it changes the user's decisions.

**Plan.** Research first — the repository, then online for prior art,
research, current documentation and known pitfalls — then design, implement
and verify, as the working state's lanes, each with its `doneWhen`: the plan
lives in the checkpoint, so it survives compaction and changes in one place.
It is stated in a few lines and proceeds without waiting: the questions step
is the user's veto, and approval is a mode the user opts into in Codex,
Claude Code and Cursor. The online search is said in the text and in the
reviewer's brief because models skip it in the design and plan phases, where
prior art and the current documentation would change the design. Two costs
are gated on reversibility: weighing alternatives, an instruction that costs
2.4–7.4× the reasoning tokens with no success gain (2608.01347), only where
the choice is costly to reverse; and one independent reviewer — a subagent,
about 10K tokens of startup — only for a design that removes behavior,
changes a stored format or public interface, or adds a dependency. Once per
design, given the design and the evidence but not the author's reasoning
(2608.18167, 2606.05976), with "no disagreement" a valid answer and each
disagreement settled in a line.

**Finish.** A lane is done when its `doneWhen` is verified, not asserted: run
what is claimed, re-check any agent claim built upon, verify in proportion to
what a failure costs. The last report names what remains open and what the
user should check, because after clarifying questions people review less and
accept more errors unchanged (2611.01087).

**Delegate.** A subagent carries none of this and has no user to ask, so the
parent's prompt carries the duties — goal, constraints, length cap and what
to mark unverified — and the parent verifies the report.

### What the method must not do

- Add ceremony to a small, cheaply reversible request: the judgment is
  silent, the parts run only when they apply, and a step that would be
  busywork is dropped.
- Ask what the repository, the documentation, a run or an online search can
  answer; more than three questions in a batch; or a second batch unless an
  answer opened a decision that is the user's.
- Manufacture disagreement: silence when the asked way is as good, taste
  followed silently, a settled decision never re-argued.
- Run anything costly to undo before the answer that decides it.
- Wait for plan approval, or review a design outside the gate.
- Add state: the checkpoint's lanes are the plan, and the entry is the only
  thing the method writes.

## Recall: one protocol, truthful evidence

The standing protocol lives in the `recall` tool description; there is no
per-turn observer/retriever, embedding service, topic graph, or system-prefix
rewrite. Apart from the optional gate notice, live history is left unchanged.

Provide `query`, `id`, or an episode label under `episode`; exactly one of a
read and a search. Addresses accept optional `layer` and
`page` pairs; direct parameters fill only what the address omits. A page in an
address is one page (`page 2`) or a range (`page 2-6`; any dash a model may
type for it — the page map's en dash, an em dash, a minus — reads the same).
Rendered suggestions spell the field — `recall id=…` — and a
copied marker or command word is tolerated and stripped:

```text
E57
E57 layer tools page 2
E57 layer full page 2-6
E57 layer thinking
call_<full opaque ID>
msg_<full opaque ID>
P12
catalog
catalog objective E7
catalog all
catalog E7
```

Rendered opaque IDs are full, never a fixed-length prefix that might collide.
An exact input ID wins; a unique prefix resolves; ambiguity lists distinct full
candidates. A page is a positive safe integer — alone in the structured `page`
field, whose description points a range at the address and whose refusal names
it as where a range goes; of a search, the page of its hits. The two shapes
callers reach for are taken as meant: an episode label under `id` beside a
`query` is that episode's search, and an `episode` with neither `id` nor
`query` is that episode's read, `layer` and `page` applying — 117 archived
refusals were answers about the input's shape, not the evidence. Still refused,
each saying what to do: a call or row id beside a query, and `id` and
`episode` naming different episodes beside a query. A range's first page comes
first (`page 5-3` is refused by name, and a range is never refused for its
width — the fetch cuts it), and unreasonable catalog ID ranges are rejected
before allocating a missing-ID list.

| Layer | Fetch an episode | Search |
|---|---|---|
| `conversation` (default) | Dialogue and lean tool/shell/skill/attachment tags | Dialogue homes, labeled archive notes and thinking tails |
| `tools` | Full calls, shell output, injected skill/attachment text | Call/row originals, labeled archive notes and thinking tails |
| `thinking` | Past model reasoning alone, labeled by the calls it precedes | Each step's settled tail alone, labeled; ranks tails only |
| `full` | Dialogue and tools interleaved | All homes, labeled archive notes and thinking tails, project graduated notes |

Heavy tool arguments/results live in call originals. Shell output, activated
skills, and decoded inline attachment text live in row originals. Dialogue tags
point there rather than duplicating their bodies. Archive notes are the author's
written conclusions — the most curated text in the archive — and rank at every
depth, labeled as summaries, except the latest, which already rides with the
summary. Hidden reasoning is stored with its raw row and
rendered at the thinking layer alone, as past reasoning that is unverified and
not evidence of results. Each step's head is too long and noisy to rank, so it
is echo; only its settled tail — the shortest suffix estimated at 1,000 tokens,
a whole step when it is shorter — is indexed, from the same bytes the thinking
layer fetches, so a hit's page is the page the fetch returns. A tail's score is
scaled by `THINKING_BOOST` (0.025), measured on a real archive: the first page
stays all evidence wherever evidence suffices, and tails fill it only where
evidence runs thin. Tails rank at every depth beside archive notes, below equal
evidence, labeled, and never merge with the evidence they reason about; a query
at the thinking layer ranks tails alone. Provider metadata is stored with raw
rows and never rendered.
Search indexes archived data, not what is already visible: live history, the
latest note riding with the summary, and recall-output echoes, which are excluded
from ranking while retaining fetchable text/page alignment.

BM25 ranks bounded passages, with Unicode-normalized terms and CJK unigrams and
overlapping bigrams. A word run is read in pieces of at most 1024 characters and
re-joined into one word: the engine keeps a backtrack entry per character of a
greedy run on its own stack, so an unbounded run of some millions of one
character would throw instead of search. Prefer compact weighted query coverage, whole/quoted phrases
and exact structured identifiers, including their internal punctuation. Keep
original offsets through normalization and do not form matches across recall
echoes. These are bounded ranking preferences, not new mandatory-match filters:
broader lexical evidence remains reachable. An identifier's preference is weighted
by how rarely the corpus holds it: a page carrying the rare one of two query
identifiers ranks near a page carrying both, a version string on hundreds of pages
lifts little, and one the corpus lacks altogether (a date, a typo) lifts nothing.
A hit records the query identifiers its page holds literally.
Digits a query gives only inside a longer identifier weigh nothing on a page
holding no query identifier whole; a number the query gives alone keeps its
weight everywhere.
A first results page carries at most `POINTER_LINES` pointer lines for the
query identifiers its lines do not show (a bare number is never pointed at;
shown is literal in a rendered line, so an identifier on a page whose shortened
line leaves it out keeps its pointer): where each is archived — the layer's own
home first, then tool
output, the conversation, model thinking, an archive note last — as the
fetchable address of a page holding it whole with a short excerpt
(`snippet(text, offset, 80, 320)`), or lower in this same result, whose tail
needs no fetch. The rarest identifier comes first; a merged hit stands for its
copies. Identifiers past the lines are counted, and one on no archived page is
said to be absent, so a miss at one depth never reads as a miss everywhere.
One unbounded search of every layer finds them: at the full depth it is the
page's own search, ranked once and cut for the page and for the pointer
lines alike, and at a narrower depth its own probe; only an identifier
absent from every page of the session may live in a graduated note, so only
then does the probe widen to the notes.

An optional query-only `episode: "E57"` filters by active episode provenance before
ranking. Dialogue and archive notes belong to their episode; row/call originals
carry the episodes that reference them. A scoped miss never widens silently;
graduated notes and off-chain originals have no place in that active scope.
Cached document arrays are not mutated by a per-call scope.

Return up to ten focused, deduplicated excerpts per page — four until 0.55.0 —
at most 40 ranked results: a capped result is four pages, one of ten hits or
fewer a single page. A line's width follows its rank in the result, not its
place on the page, so pages past the first are skim lists (`lineExcerpt`): the
first two lines carry the whole excerpt — 900 characters from 160 before the
match, cut on word boundaries — the next four 300 characters from 100 before
it, the rest 200 from 60 before. Every window holds the whole match, however
far it spans: a scattered multi-word match keeps its floor. A window is cut on
word boundaries like the excerpt it sits in, and its own ellipses say what it
cuts further; every line's id fetches its whole page. A result of four hits or
fewer hides nothing and keeps whole excerpts (`FULL_LINES`), and the header of
a page that shortens lines says so — `lines shorten by rank—each id fetches its
whole page`. Equal snippets, and equal matched cores of at least
eight words, collapse into one hit; so do copies of one near-identical output,
merged on their lead — the matched sentence or paragraph from the match on, at
least `TWIN_LEAD_MIN` characters and at most `TWIN_BODY_CHARS`, digits aside —
only where `TWIN_BODY_MIN` characters follow the match (a brief line under
different inputs is distinct evidence) and both pages matched the same query
identifiers. On the longest real session a status line in 685 copies is one hit
and failed edits merge per tool and error, never across errors; the accepted
false merge is one code region read across versions. Every merged copy is a
fetchable `also` address, `ALSO_SHOWN` shown and the rest counted, so a flood
never turns one hit line into a page. A shortened line is a window inside the
stored excerpt, so the dedupe keys, the `also` lists and the twins stand on the
whole excerpt still. Notes are explicitly labeled summaries,
not original quotations, and are indexed as the exact
`catalog E<n> page N` bytes they point to.

The taper follows use. A census of 1,670 stored searches and the 215 fetches
that followed a first page: a page past the first was turned ten times, so the
first page is the whole search; the fetches came from lines 1–4 in the ratio
121 : 55 : 22 : 17, 82% from the first two — depth where a page is read,
location where it only helps choose. And on 53% of searches four lines hid 90%
of a capped result: after a capped unscoped search the model stopped 83 times
and reworded 74, 72 of which capped again, against 26 scopes and 23 fetches.
The map says where; a wider page says what. Ten a page is also the default of
search APIs built for agents (Tavily, Exa). No outside evidence fixes the
widths — human result snippets run near 160 characters and paragraphs near 300
— so they rest on that fetch census, which was taken while lines 3–4 were full:
whether an answer read off a shortened line now costs a fetch is the next
census's question. Measured live before shipping on four real sessions, 80 real
queries each: a capped ten-hit page with its map is a median 5.4k characters
(p10 4.8k, p90 6.5k, at most 7.7k) and about 1.35k tokens (p90 1.6k, at most
1.9k), of which the hit lines hold about 4.6k — a full line a median 964, a
medium 368, a brief 268, a shortened one passing its width only where the match
floor holds — where four full lines took 3.6k.
Archived call/row evidence outside the active episode chain is labeled
as such, including potentially reverted work; it remains directly fetchable.
A staged cut's kept tail is no reverted work: until the next cut owns it, its
call outputs are indexed as in-chain from the cut's `kept` list, and its
dialogue — homed in an episode's conversation — is not indexed in that window;
it rides live in the context instead.

Since 0.54.0 a capped unscoped first page — strictly more than 40 matches, where
exactly 40 is complete and no longer claims truncation — ends with a map of its
matches by episode, between the hit lines and the pointer trailer. The header
then advises `scope the query to one episode` — since 0.55.0 the page that
carries the map leaves off `, or narrow it`, its lead naming the narrowing,
and a later page, without a map, keeps both: a census of 1,658
stored searches found a capped search reworded 92% of the time caps again, while
the same query scoped to one episode comes back under the cap 94% of the time —
and callers rarely knew which episode to name. `episodeMap` walks the unbounded
ranking once: a hit counts for every episode a page of it belongs to (kept page
and copies, as a scoped search filters documents by `episodes`), episodes are
listed at their first appearance, so the lines follow the hits above — at most
`EPISODE_LINES` lines, each the catalog's own line marked `comes back whole`
(≤ 40) or `still capped`; a tail counts the hits in unlisted episodes and the
hits outside every episode (graduated notes, a kept tail's originals, a
reverted branch's), which no scope reaches. The lead gives a runnable example
naming the first listed episode that comes back whole, or says none does, with
the query echoed (≤ 200 characters, on one line). Every depth now ranks the
corpus once, unbounded, and slices it: the cost is the same, the limit was
always applied last. Pages past the first and scoped searches carry no map.
Measured live before shipping, over 26 capped pages of a 500-episode session:
every page listed an episode that comes back whole (every listed line at the
default depth; at the tools depth six of eight capped again for the broadest
word, where the marker earns its place); a broad word spreads almost
uniformly — the listed episodes hold 2–8% of its matches, and the tail says
so — while a focused one puts a third to a half there; 165 scoped runs
against the listed counts returned each exactly, the verdict included; the
block is a median 1.2k characters, at most 1.34k, on the four-line pages of the
time, a median 3.7k without it. A scoped count can still differ — twins re-merge in a
smaller corpus — so the map says where the mass is, not an exact promise.

A default fetch returns up to 30,000 characters; larger originals disclose the
remaining pages, each at most 6,000 characters. An episode longer than that is
not answered with its head — the part a reader least needs, since its title
and request sit in every catalog entry. Since 0.53.0 it answers with an overview: its
archive note (the catalog entry, cut at its first page), then a page map — one
line per page naming each block that opens there, clipped, with its page range
when it runs on, and the first line starting on a page inside a longer block,
or what the page holds when none does — to pick a page or a narrower query
from before spending calls on raw pages. An explicit page fetches one page, and,
since 0.53.0, a range (`page 3-7`) fetches its pages in one call — up to five, the cap of an
unpaged read, and never past the last page; the label names the pages it
returned and says so only when the cap, not the last page, ended it. Catalog
listings page the same way. The default catalog is a
hierarchy, derived at read time and never stored: one block per **objective era**,
newest first — `Objective E612–E714 (103 episodes, 12-18 → 12-19): <the goal as
first stated>` — then one line per lane with its latest status and the span and
count of the episodes cut under it, the count of episodes no lane took, and the
address of the era's episode list. An era is a run of consecutive records whose
objective is near its predecessor's or the era's first one (Dice ≥ 1/3 over
significant words); in doubt it splits, because a false split keeps every goal
findable under its own line while a false merge hides one. A lane joins across
records as the plan joins them (`sameLane`) and never within one record, where
the plan itself keeps two apart; an episode sits under the lane that was active
at its cut, or that it closed. A native cut keeps the era it was cut in.
**The status column carries a lane's correction**, so the reader who scans
"open" first reads it before the name's end. A plan is an episode whose state
has a lanes list. An open lane the era's last plan does not name reads
`left the plan at E<n>` — n the first plan after its last — and an open lane in
the last plan of an era that is not the last reads
`open when the objective ended`, unless a later episode names a lane
`sameLane` joins, in which case it carries the plan's word: a live lane
survives a false era boundary unmarked. The plan's word sits in parentheses in
both. The mark states what the records show — the plan stopped naming this lane
— and no more: on the chain behind this design 6 of 9 marks name a rename,
split or merge the plan did not recognise under the old wording, and the words
"abandoned", "dropped" and "renamed" appear nowhere. A successor by name
nearness beyond `sameLane` was declined: it fires on every dropped lane too, and
a false `split into` is the misleading line this exists to remove.
`catalog objective E<n>` lists one era's episodes newest first under their lanes,
`catalog E<n>` gives one whole note, and `catalog all` gives the note view.
Pagination preserves surrogate pairs and exact original reconstruction.

Media returns as native file content on the page containing its label, including
direct row/call fetches, not JSON/base64 expansion. The current model must support
that media, and URI-only files must still exist. Archived inline text is decoded
for search. Immutable transcript rendering uses a bounded 8-million-character LRU,
and a checkpoint record is parsed once per session and record id — filled by a read,
written through by a save — for the eight sessions used most recently, 32 million
characters each (the largest real chain, 973 records, is 13 MB of JSON).
The search corpus is cached per session under the checkpoint, the archive serial
(every local archive, chain, fork or cut bumps it) and the write journal position
its facts were read at, LRU-evicted whole corpora at a time under a limit of a 32nd
of the memory the process may fill (the machine's total, or its cgroup's limit
where lower) in characters of document text, 160 M at least, the `indexCache`
option in place of it — and never the one in use, which is kept whatever its size,
since refusing it would rebuild it at every query. A session put out is told once,
at the rebuild it costs. A full scan streams: the store yields rows a page at a
time, an episode renders from the rows at hand once every row it lists has been
read — none is read back by key — and a row is let go when no episode still
waits for it; an original renders as its row is read, and calls stream after
the rows. A build so peaks little over the corpus it keeps, and builds run one
at a time because each is the largest allocation the plugin makes, its corpus
live from its first document to its last. The largest real archive (197 M
characters, 35,621 documents; 484 M is this machine's limit) builds in 6.5 s,
peaking 9 MB over the heap it keeps and keeping 332 MB (1.7 B/char); a kept
corpus answers in 1.4 s (0.7 s at the default layer).
A mutation outdates an entry instead of dropping it. A write journal per session,
shared across store instances and dropped with the session or the process, names
every landed archive write in order — a row archived, a call saved, a row stripped of
the output copies its calls hold, which changes nothing a corpus renders — and drops
the entries a corpus has consumed, folding the rest into its base past 100,000. The
next build applies the entries since the position it holds — a full scan when that
position no longer survives, as after a process start — carries its documents over by
id, and renders again only what a write can have changed, so a cut costs its own rows
rather than the archive, and queries arriving during a build share it.
Lexing a document is cached with it, keyed by the document object, so
repeat queries never re-tokenize the corpus; a document therefore carries every
field it will have before anything lexes it — a thinking document names its
episode when it is built, where a copy made afterwards re-lexed each one on the
first query (about 1.7 s of a cold query on the largest real archive). The lexer
walks an ASCII run by character code and lowercases it only when it holds a
capital, handing any other character to a Unicode expression: the words are
identical on every document of that archive and on 69,342 seeded random strings,
at 54–59 % of the time on the interleaved cold layers (CJK-dense text pays about
4 % more). One indexed pass over a page gathers term counts together with the
positions where a phrase or an identifier opens, by a role map per word (an
identifier longer than the 1024-unit word bound opens a literal without being a
term): 676 → 560 ms of warm search at the full layer and 164 → 137 ms at the
conversation layer, same hits.
Graduated-note caches additionally check the project's durable revision.

## Forks, lifecycle, and privacy

Fork inheritance uses the current awaited `session.hook("fork")`, after native
rows are copied and before the fork returns, with retry on first use. Match
copied checkpoints to the parent's fork-boundary history; reconstruct historical
boundaries from ordered saved cuts if needed. Copy only that branch's records,
rows, and calls into independent child storage and reserve above inherited/source
episode IDs. Commit the import marker last so partial imports are retryable.
Reconstructed checkpoints are not stored as purported original transcript rows.

A completed import survives parent deletion; an archive already lost before
import cannot be recreated. Ordinary subagents do not inherit archives. Forks do
not inherit session model overrides, deferred markers, or holds — a staged
cut's record included.

Deletion closes local admission immediately and aborts cancellable session work.
A shared per-session write fence admits the durable tombstone and drains already
admitted, non-cancellable writes before final clearing. Other plugin instances
check that tombstone under the same fence and cannot repopulate the namespace.
Owned hook/tool/model-RPC work, telemetry, and relevant writes are tracked; closed
model RPCs reject rather than report a successful no-op. Unload aborts/drains
owned work and clears caches without deleting saved data — and refuses the call
that reaches the unloading instance as unloaded, not as a closed archive:
`Not admitted: nextdcp is unloading — nothing was staged; call again once it
has reloaded`, for recall `Recall unavailable: nextdcp is unloading — call
again once it has reloaded`, for a prompt hook's admission `nextdcp is
unloading; nothing was requested`. A staging already made is saved data: the
reloaded instance restores it at its next hook, and an apply the unloading
instance refused keeps its record — its warning says the cut lands at the next
step boundary or round end once nextdcp has reloaded, and not to stage it
again — where every other refused apply clears it. A deleted session's archive
is closed for good; an unload is a reload away from the next admitted call,
and the refusal says which. Event cleanup rechecks
cancellation after asynchronous ownership resolution.

After draining, read final ownership, intentionally graduate committed notes,
then clear the session namespace. **Deletion is not complete erasure.** Graduated
notes deliberately remain under the owning project and can contain sensitive
information. This is a retention policy, not anonymization or secure deletion of
the database and backups. Raw archive storage is also sensitive and grows with
retained history; protect the OpenCode database accordingly.

Graduation deduplicates exact text against retained notes, skips subagents, and
keeps the 200 most recent notes. Reserve monotonic `P<n>` IDs before writing so
pruning and failed writes cannot recycle an address. Each fetch carries source
session and age. Notes join only full-layer queries, not the session catalog;
their recency multiplier declines from 1 to a positive 0.9 floor over 30 days,
so old matches still rank by relevance. Graduation failures report and do not
prevent raw-session cleanup.

## Model policy, deployment, and verification

`/compact-model` is a TUI picker backed by the schema-validated `nextdcp.model`
RPC. Policies are configured default (`agents.compaction.model`), main, or a
specific provider/model/variant. Read the policy once when a cut needs generation; persist it
outside the checkpoint chain. Saving validates availability but sends no model
request and never changes the session's main model. Reload preserves preferences;
revert does not change them; forks start at default. Warnings are logged, emitted
to clients, and kept in a last-ten timestamped history, not silently discarded.

Thinking variants are the host's and the user's, never nextdcp's. On 2026-12-20 a
per-step auto-selection was designed and dropped (`design/variant/`, two
adversarial reviews): no pre-request signal separates thinking from non-thinking
steps, a perfect selector's ceiling is 13.1% of wall time after tool execution,
and a mis-levelled step costs correctness where the history measures no gain.
nextdcp registers no `experimental.model.resolve` hook, so an explicit variant
always wins; *Thinking variants* in docs/models.md carries the numbers and the
`lastModel` hazard for any future auto author.

Ship TypeScript sources, not bundles. The package `exports` point at
`src/index.ts` and `src/tui.ts`, there are no runtime dependencies, and both
peers are optional because the host supplies `@opencode/plugin`, `effect` and
`@opentui/core` at run time; so a Git checkout is installable as it stands.
Nothing may build during an install — the host reifies with `ignoreScripts`,
and the package declares no build script — and the `ocq` launcher
(`bin/ocq.mjs`) strips this package's own sources itself because Node refuses
type stripping under `node_modules`. The peer range is `>=2.3.2 <3`; the
development SDK is pinned to 2.3.2. There is no older-host adapter. Node 22.18+
is the floor for the suite, the scripts and `ocq`: type stripping, the
launcher's `registerHooks` and `node:sqlite` all need it.

`ocq` binds anonymous `?` placeholders in SQL-text order. Node 22.18's
`node:sqlite` treats a numbered `?1` as a named parameter and throws
`column index out of range` for positional values, where 24 and 26 accept them.

`ocq` reads a store its own build need not have written, so it says what it
cannot show rather than print a shorter truth. Every listing is bounded (default
30) to the rows nearest the present: the first N of one ranked newest or largest
first, and the latest N of one read oldest first — up to the end `--seq` names,
as `journalctl --since --until -n` and `kubectl logs --tail` keep a closed
range — except that a start with no end (`A`, `A:`) takes the first N from
there: with a default limit its latest rows would be the listing's own, and
`--seq` would select nothing. Each notice names the end it kept and how many
rows lie past it. `state` names each stored field and each entry of a shape
this build does not read, as stored by a writer this build does not know (a
newer nextdcp or another tool) and not shown here — in the human view, the JSON
view returning the record as stored — and its exit status is unchanged: a
reader behind a newer build is not a failure. The check is structural and so is
its wording: `saveCheckpoint` validates nothing, and a test, an adapter or a
hand edit would otherwise be told to update nextdcp for nothing. A stored
non-object `working` counts as not shown (`working 1`), as a mis-shaped entry
does. `cuts` labels an author it does not know `unknown`, never `legacy`: no
build before 0.32 recorded more than `main` and `compactor`, and a record that
carries a `build` is never `legacy` — that label is for a record without either.
`cuts --json` and `state --json` name the build of each record that has one.
Not taken: a `--last` flag (one rule for every listing is the smaller
contract); anchoring a closed
`A:B` at its start as well (it has an end of its own, and the end of a range is
where its conclusions are); printing the stored author in place of the label
(the JSON view has it, and the label is one `--author` value).

`ocq health` is the view that counts instead of lists: the plugin's
`checkpoint_now` calls in every session, by the build each is laid to and how
it ended. It takes no session and no `--limit` — every row is read, since
every row is counted. What a result says is read by one module, `outcome.ts`,
which defines every phrase the reading depends on, so the writers
(`runtime.ts`, `working.ts`) and the reader cannot drift apart; it reads this
build's results and older builds' alike. A staged call's outcome is not in its
own row: the rows after it in its session tell it — a compaction landed before
a later call staged again (the plugin's cut, or the host's own, which read no
staged state and counts `native`), a later call staged first (`superseded`), or
nothing followed (`open`). Those four and the five a result states by itself
(`size`, `refused`, `pending`, `failed`, `unknown`) partition a build's calls.
A call carries no build of its own, so the store's cuts tell it: the build
that wrote the latest labelled cut at or before the call anywhere in the store
— by time, then seq, then session — `pre-0.35` where a cut of that era carries
no version, `none` before the first; a native cut is no mark, no build having
written it. A staged call answered by a compaction takes that compaction's
build instead: its cut lands right after the call and is the call's own work.
The label is what the cuts evidence at the call's time, never a claim that the
build ran it — a build that wrote no cut in the store takes its predecessor's
name. One rule, `Builds` in `health.ts`, serves this view and `ocq calls
--build a,b`, which keeps the calls laid to the named builds (`BUILD` after
`NAME`, a `build` field under `--json` and `--lines`), refuses a build the
cuts never name by naming those that exist, and narrows before `--limit` cuts
the rows, so `calls all --build 0.46.0 --limit 5` reports the build's count,
not the store's. It reads the cuts and the checkpoint calls in the listing's
one snapshot, and the calls only when `--name` admits `checkpoint_now`: about
five seconds over a 5 GB database, where the listing without `--build` takes
two and a half. `upgrades` spans each build's last cut to its successor's
first — every pair, those folded into `older` too — with the checkpoint calls
made in that stretch, which the rule lays to the older build: the newer may
have made them, the upgrade having fallen somewhere inside the stretch, and
the store does not say where. A session forked from another repeats its rows
up to the fork: a repeat is folded — the copy in the session that was not
forked stands and, among copies of one, the lowest session id — so a count is
the same whatever order the rows came in. The newest six builds are shown and
the rest as `older`, unless `--all`. A reason counts once per call however many
entries name it, and an invalid-argument failure by the fields it names, their
indices folded. `refusals`, the table above `why`, answers what refuses on a
build in one look: every call that refused, failed or staged no edit counts
once, under the first class its reason matches (`refusal()` in `outcome.ts`,
on the `why` strings — no field added to a reading). The classes in the order
they are read: `host schema`, `host input` and `not reached` — the host's,
none of them reaching the plugin —; `beside`, `no archive` and `edit schema`,
which a refusal and an edit that did not stage say with the same words, so
those read either opening; `staged stands` and `guard`, the runtime's own;
then what no class names yet, `other: <head>`, by the head of its reason. A
call has one reason of that kind, so the order of its reasons cannot move it.
Size and the pending openings count nothing: they have their columns. So a
column sums to the build's refused, failed and edit-not-staged calls — the
invariant, checked on the live store — and this table and `by build` agree by
construction. The classes change nothing else: `census` and the reasons table
keep their names. A result's text parts are joined in stored order — `ORDER BY`
inside `group_concat`, which SQLite 3.44 takes and the floor Node 22.18
(3.50.2) bundles — since an aggregate's order is arbitrary without it. Not
taken: stamping each call with its build (it would change the result text
every model reads, for one view's label); a rule by the call's own session (one
store runs one install, so the build in force is a property of the moment, and
a session with no plugin cut of its own showed `none` under a build in force);
splitting an upgrade's stretch between its two builds (the store does not say
where in it the upgrade fell); `--by model` (the calls listing
names each call's model already); `json_valid` over each payload (the host
writes these rows, and a malformed one fails loudly in every `ocq` command
rather than being counted as one more class); a per-entry unreadable row for a
drop entry (measured on the live database: 2,254 entries in 1,039 notes, all
parsed — the note-level `dropped: unreadable` remains as the backstop).

`ocq census` (`census.ts`) counts the same calls by day instead of by build:
the two tools the plugin adds, `checkpoint_now` and `recall`, over the
`--limit` days ending today (default 14) or from the first day with a call.
It is a leaf like `health` — the caller reads every row in one snapshot and
hands them over — and reuses its parts unchanged: `endings` for a staged
call's outcome, `classOf` for one that staged nothing, `fold` for the rows a
forked session repeats. A checkpoint call is classed exactly as `health`
classes it, so the two views cannot disagree about one call; the nine
classes and the cuts by author are summed per day. A recall call is counted
once it is over — a call still going has no result to read, and is not a
failure for the moment — by `classify`, which reads the first line of the
joined text parts: the result shapes `recall.ts` writes (`recall …`,
`Archive catalog`, `Historical evidence`, the `No …` and `Nothing is
archived` openings and the `recall gap.` ending) sort into `fetch`, `search`,
`overview` (an episode too long for one call, answered by its archive note
and a page map), `trunc`, `miss` and `refused`, and anything else into `refused` with the
head of the text as its reason. A page past the last opens like a read but
reads nothing, so it is `refused` too, by that head. Because that reading rests on `recall.ts`'s
wording, the drift test in `test/runtime.test.mjs` classes the harness's own
answers through `classify`: a fetch, an overview, a search, a miss and a refusal, so a
wording change that would miscount fails there first. A result that is not
`completed`, is empty, or opens on `Recall unavailable` is `error`, named as
`health` names a failure — the type first, then the head of the message.
Days are the process's own zone, so `TZ=UTC` gives UTC; a day without a call
prints a zero row, since an absent day is itself a finding. The tool's own
time is taken over the searches only (a cut search too — its cost is the
search's), at the half and the ninth decile, as the nearest value observed
rather than an interpolated one. Not taken: a cap on the `why` table (it is
sorted by count, and its length is the number of distinct reasons — the
work is to shrink the reasons, not the list).

`ocq hits` is a search where the others are listings: where phrases occur in
the text a session holds — a user message's, an assistant's text parts and
their reasoning, over both storage eras — or in every session's. Every row is
read in one pass and matched in memory, because `session_part` has no time
index: an `ORDER BY` there copies the whole text out first (half a gigabyte of
reasoning alone). What the pass costs is the read — 570 million characters,
about four seconds on the live store — whatever the phrase. Each text is gated
by one case-insensitive test over it as stored; only a text holding a phrase —
nearly none, for a phrase worth searching — is then sought per phrase, counting
non-overlapping occurrences as `grep -o` does. A word that occurs millions of
times is the other regime, where those passes alone set the time (`the`: five
seconds and 6.6 million matches; `the a I you`: nine and 59 million). The
pattern carries the folding: the `i` flag, and a phrase's whitespace as `\s+`,
so a phrase typed on one line finds itself across a line break. Nothing is
indexed into a lowercased copy of the text: flattening every row cost three
times as much there, and a copy's index is not the stored text's where a
character's lowercase has another length. One phrase per `--find`, repeated as
`grep` takes `-e`, because `calls` and `sessions` read one string after
`--grep` and a comma list would cut a phrase at its commas; of two spellings
one pattern finds the same rows by — they differ in case or in whitespace
alone — the first is kept. The context is cut around the first occurrence,
its edges moved out of a surrogate pair rather than through one, with every
occurrence inside it marked — so a row's `MATCHES` is visible in what it
shows. A forked session's repeated rows are folded by content — kind, time and
a digest of the text — since no message row carries an id to fold by (only
tool parts do), and a positional key would take a fork's own row for the
root's row it is numbered like past the fork. The sessions nothing forked from
are read first and each level of forks after, so a copy is always read behind
what it repeats, while two sessions that merely hold the same words keep them
both; a digest is taken only of a forked session's rows and of a session a
fork repeats — nearly none of a store's. `--count` reports rows and
occurrences both — one part holding a phrase twice is one row and two hits —
and takes no `--limit`, a count of a part being no count; it seeks no excerpt.
Not taken: a SQL `LIKE` gate before the read, which would spare the text of
the rows without a phrase (a rare one: about three seconds against four) —
`LIKE` stops at a NUL and folds case for ASCII alone, so staying exact takes
an `instr` guard on every row and a bypass for a non-ASCII phrase, and four
common words pay 1.4 seconds more; a search engine over the text (nothing
less answers a store several times this size); word boundaries and regular
expressions (a phrase with a comma in it is the case a literal serves, and a
substring's noise is narrowed by typing more of the phrase); session titles
(`sessions --grep` reads them); context across parts (`show <session> <seq>`
opens the whole message); leaving subagent children out (they are sessions;
`--in` narrows by kind).

A table's cell never carries a control character as stored — an escape
sequence, a C1 byte, BEL or NUL in a text would be read by the terminal as a
command — but a space in its place; `--json` keeps them, escaped.

A session's `state` opens the checkpoint chain behind the head: `--limit N`
keeps the latest N records and `--all` the whole chain, oldest first, each
block numbered `chain k of n` — the place a record has on the chain, not the
seq of its compaction row — and the warnings print once. The default and the
sweep (`state all`) keep one head per session and print no notice: the common
read is where a session stands, and `chain n` already says how much lies
behind it. The JSON view is one entry per session, `checkpoints` oldest first,
each with its compaction row's seq (null once that row is gone) and its record
as stored. The chain is what the plugin itself can inherit — parent links from
the head — so a record behind a native cut, which left none to link from, is as
unreachable here as in the session. This is the view for how lanes and rules
come to be restated across a long session. Not taken: `--seq` for `state` (a
record's place is its chain position, and a window of seqs would cut across the
gap a native fallback leaves); a default depth of 30 like the other reads.

Local activation uses content-addressed, never-overwritten release directories
— `src/`, `bin/` and a generated manifest — not the development checkout.
`release:local` typechecks and tests, then prints a URI;
it does not edit host configuration or publish to npm. Deliberately change the
URI and verify the target session's explicit Location, since server defaults can
differ from the terminal directory. Config watching applies the release without
a service restart. Rollback is by reference: an install keeps the two newest
install backups and the releases they name, and prunes the rest by that rule —
never by count or age alone, since a run must not remove the target it has just
printed. `ship` chains the cut —
bump, commit, annotated tag — with `install:local`, the push and the GitHub
release, so a release is on the host before it is published and no step waits
on being remembered; the notes file's first line, blank line and body are the
commit's subject and body, so the release's title and notes come from the
commit. `release:gh` is that last step by hand:
it refuses an existing release or a misplaced tag,
pushes a missing lightweight tag first, and takes the title and notes from the
commit unless overridden. A GitHub install follows those tags:
`opencode plugin add 'github:robindubreuil/nextdcp#semver:>=0.27.0'` stores the
range in the host configuration, which the host resolves against the tags when
it starts and every 24 hours, installs the newest match into a new generation
directory and reloads, and rejects a version that fails to load in favour of the
running one. The floor is 0.27.0 because earlier tags carry a package whose
entries point at a `dist/` a Git checkout lacks.

Tests cover pure validation/search — the rules, the lanes and what an edit did
to them among it — and controller scheduling, fallback, ownership,
fork reconstruction, and blocked-write deletion/unload races. Request fixtures
are checked against OpenCode 2.3.2 shapes but are not a replacement for the host.
Live activation, a completed custom checkpoint, and retrieval of its newly
archived dialogue/tool originals establish a narrower smoke-test result—not
live proof of every fork, fallback, or deletion path. The idle backstop was
probed once on OpenCode 2.4.4 with only the development plugin loaded: a
scripted session that stopped right after a staged checkpoint drew exactly one
synthetic notice, 13 ms after its last step, and ran its next steps in the same
execution, the cut landing at its staged boundary; the same script with no next
step drew none — both before lanes existed. A round that stops on open lanes
with no next step is covered by the suite, not yet by a live probe.

Matched task-quality/cost benchmarks and provider calibration traces remain
necessary. Include task success, constraint fidelity, recalls/re-reads, total
input/cache/output cost, repair/fallback requests, and latency. Neither schema
checks nor token reductions establish universal summary fidelity or savings.

### Source map

```text
src/
  index.ts       registration, owned event subscription and cleanup
  runtime.ts     serialized cuts, hooks/tools, scheduling and recall assembly
  lifecycle.ts   task admission, cancellation, write fence and tombstones
  store.ts       session/project persistence, imports, graduation and the archived user-source backfill
  memory.ts      cut planning, native adoption, checkpoint chains with their user sources, and rendering
  working.ts      handoff shell and parser, constraint evidence, lanes, titles and rendered size
  checkpoint.ts   direct-edit input over the same parser, evidence hashes and the staged-span fence
  spill.ts        state items too heavy for the ceiling: the plan, the gist and the session's spill file
  user-sources.ts user-row and question-answer spans; exact, folded, loose and gist location of constraint quotes
  words.ts        content stems — the stop list, the stemmer, a negation kept — for rewording and the gist lane
  estimate.ts    retained/growth/evidence/request meters and calibration
  thermostat.ts  versioned adaptive baseline bounds and +50%/−20% updates
  safeguard.ts   fresh-evidence allowance, pause detection and reminder spacing
  host.ts        host-database location; the memory this process may fill, under a cgroup limit where lower
  cli.ts         ocq, a read-only inspector for the local OpenCode session database
  outcome.ts     what a checkpoint result says — phrases, classes and reasons — as the runtime writes it and ocq reads it back
  health.ts      the build a call is laid to (Builds); ocq health: calls by build and outcome, upgrade windows, cuts by author
  census.ts      ocq census: the plugin's two tools by day — checkpoint outcomes, recall result classes and search time, reasons
  guards.ts      shared tolerant-input guards
  recall.ts      readable originals, media, pagination, addresses and BM25
  tokens.ts      text/media estimates
  time.ts        spans and positive-floor recency preference
  prompts.ts     generation contract, standing tool protocol and the work method's text
  method.ts      the work method: arming at the prompt hook and /method's server half
  method-rpc.ts  nextdcp.method RPC schema
  method-toggle.ts /method TUI command
  session-rpc.ts a session-scoped RPC call: names the session's Location, retries only the host's unavailable answer
  rpc-rejection.ts a declared RPC failure's message for a toast; `rpc.*` system errors and transport failures keep the fallback
  models.ts      policy, selected-model generation, warnings and capacity
  model-rpc.ts   nextdcp.model RPC schema
  picker.ts      /compact-model TUI picker
  memory-rpc.ts  read-only nextdcp.memory RPC schema and accounting types
  memory-view.ts /memory TUI status, no prompt or model-tool surface; the three commands call through session-rpc.ts
  memory-dialog.ts the /memory dialog widget
  tui.ts         TUI entry
test/
  support/history.ts  abbreviated current-host request fixtures, tests only
  support/question.ts question-call rows carrying the host's structured answer envelope
  fixtures/          sanitized checkpoint inputs captured from live GLM 0.17.0 calls
```
