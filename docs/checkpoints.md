# Working-state checkpoints

Reference for nextdcp; the overview and a first checkpoint are in the [README](../README.md).

## Working-state checkpoints

At a natural pause — after stating conclusions, before more token-consuming
research — **apply ready edits first**: a cut evicts the file contents they need,
and a step that applied `edit`, `write` or `multiedit` counts as a pause however
little it said. Then choose one of two paths and **continue with the next tool
call**:

- **`checkpoint_now({})`** lets the compactor write the state from the conversation
  and prior state it already receives. Do not write a preliminary recap for it.
- **`checkpoint_now({ archive, working, retire })`** lets the main model author the
  compact state directly, without a second model rewriting it. `archive` is
  required — the conclusions you would otherwise only think — while `working` and
  `retire` are optional. For example:

```js
checkpoint_now({
  archive: "Title: Callback fix\nFixed the callback race in src/auth.ts; test/auth.test.mjs passes.",
  working: {
    state: ["Callback race fixed; focused auth tests pass. Full suite not yet run."],
    next: ["Run the full suite, then verify the installed release."],
  },
})
```

- The base is the **latest canonical working state**, including earlier main-authored
  edits and the compactor's. Send only the changed fields: omitted fields carry
  forward, and a changed list replaces the old list rather than appending to it.
  With no prior state, supply `objective`; the other fields then start empty. A
  blank objective counts as an omitted one — carried from the prior state — and at
  a first state its refusal ends `: add working.objective to this edit and send it
  again — the user's goal in one sentence; or send {} for compactor generation;
  your archive and working kept for this round: send {"working":{"objective":"…"}}
  alone.` (Since 0.60.0 that refusal keeps the edit it refused for its round, as
  the missing-note refusal below does, so the retry costs the objective alone and
  an archive written before it survives — through 0.59.0 it kept nothing, and both
  retries seen on 0.59.0 dropped the archive. The clause names what it kept;
  an edit that held no archive, a blank working and no retire keeps nothing, and
  its refusal ends `Nothing of this edit was kept.`)
- **A key near its field's name is read as that field, and the read is reported**
  (since 0.52.0): itself past case and blank space (`Objective`, ` Replylanguage `),
  or the one key within two edits of a field the handoff does not also send — `stte`
  as `state`, `objctive` as `objective`, a compactor's `archiv` as `archive` — at the
  root, under `working` and in a lane entry. The result and the cut's note say so
  (`Keys read as their fields: stte as state; objctive as objective.`), so a
  misspelling costs no round trip. A value that is not the field's own shape, a key
  as near two fields, or a field sent under both spellings is left for the refusal
  below to name.
- **A working field sent at the root is read under `working`, and the read is
  reported** (since 0.59.0): `{archive, state, next}` is the edit
  `{archive, working: {state, next}}` — the model filling the top-level object put
  the fields beside `archive` — and the result says `Keys read as their fields:
  next as working.next`. A field that `working` holds as well stays where it is,
  for the refusal that names both places (below).
- **A list field sent as the JSON text of its list is read as the list, and the
  read is reported** (since 0.60.0): `state: "[\"fact one\", \"fact two\"]"` —
  twice-encoded by the client or the model, as 28 calls in five sessions on
  0.59.0 were — is the two-item list `state`, and the result says `Lists read
  from text: state (2)`. The same read holds for every list field — `next`,
  `lanes`, `references`, the rules under either name — at the root or under
  `working`, and for `retire` at the root. The text must parse as a JSON list
  whole; anything else, a blank string included, stays as sent for the refusal
  that names the field, and the items are judged as the same list sent as an
  array would be.
- **An unknown key that says nothing is dropped, and named** (since 0.59.0):
  `null`, blank or `[]`, at the root, under `working` or in any entry — `Dropped
  from the edit: key "working.lannes" (blank: says nothing, and was not read as a
  field)` — and never read as the field it sits near: `lannes: []` read as `lanes`
  would clear the lanes, since an edit replaces a list. A stray with a value still
  refuses the whole edit.
- **A key the edit does not take refuses the whole edit, named with its repair**: a
  working field sent at the root beside a `working` that is no object (`state is a
  working field: send it under working; working must be an object`) or one that
  `working` holds as well (`state is sent at the root and under working: send it
  once, under working`), a
  root key sent under `working` (`archive is a root key: send it beside working, not
  under it` — unless it is the archive note, sent as `working.archive` while the
  root sends none: since 0.56.0 that is read as the root `archive` and reported
  like a misspelled key, `working.archive as archive`; a root archive beside it,
  or a value that is no note, keeps the refusal), a stray field (`unknown field objctv; working takes objective,
  replyLanguage, addRules (alias constraints), lanes, state, next, references`), and a lane's, a
  rule's or a reference's key by its place (`working.lanes[2]: unknown staus; expect lane,
  status, doneWhen, evidence`). Nothing of a refused edit is kept — its result ends
  `Nothing of this edit was kept: send it whole again.`, or over a base the round keeps
  `Nothing of this edit was kept; the earlier edit still carries — send the checkpoint
  again, in part or whole.` A refusal for size, or a step that cannot carry the cut,
  keeps the edit as the round's base, and one for a missing archive, or a first
  state's for want of an objective, keeps the edit it sent for the round (above,
  and below). Before 0.47.0 the tool's schema was closed at its two
  objects and the host deleted a key they did not list without a word: a misspelled
  `state` or a field sent at the root vanished before anything could name it.
- Keep only information whose loss would change the next decision, risk an incorrect
  action, or cause substantial rediscovery. Drop completed bookkeeping and cheaply
  recoverable detail; do not copy instructions already supplied by OpenCode/`AGENTS.md`.
  `objective` is one sentence, in English. Send it only to change it — when the
  user changes it or it proves wrong; an edit that leaves it out carries the
  standing one, as the digest's first line says, `Objective (omit to carry): …`.
  `replyLanguage` is the user's language when it is
  not English — the reply and `recall` queries are written in it, the state never
  is — and the main model decides it as it decides the objective: carried when
  omitted, filled only when unset, replaced by an edit, cleared by a blank or
  `english`, and read under the objective by the next context and by `ocq state`. `next` holds executable steps at named places, never an
  unanalysed design: an unsettled approach is a `state` item marked `UNVERIFIED`, with
  the check that would settle it as the first `next` step. A step waiting on a
  subagent or background job names its id and what its result decides: which ones
  are running is the host's to list (below), never restated in `next`. Reference
  detail that lives in a file (tables, payloads, geometry) is kept as its path, not
  copied.
- `lanes` keeps the broader goal in view across cuts: the work streams toward the
  objective — a phase, a deliverable that takes several steps, a queued request —
  each `{ lane, status, doneWhen?, evidence? }`, `status` being `pending`, `active`
  or `done`. `lane` is a short name; `doneWhen` is what makes it done, one checkable
  clause written when it opens and kept until then; `evidence` names what verified
  it once it is. Steps stay in `next`; a single-lane task needs none, and recently
  finished lanes stay as the record. The next context reads them right under the
  objective (`active: Issue 2 design — done when: …`). Each lane is admitted on its
  own: a status is read past case, separators and the usual synonyms (`completed`,
  `in_progress`, …), and one the validator does not know is pending — the safer
  error, since a lane shown done skips work; an entry without a readable name, or a
  second for one lane, is dropped and named like an unproven rule. An authored edit
  says each entry's status by name (since 0.59.0): one left out or one no table
  knows refuses the whole edit at its place (`working.lanes[0]: status is missing;
  expect pending, active or done`), never read as pending — the author is held to
  what it judged. The tool's schema
  takes objects only — a bare string is refused by the host as `Expected object` —
  while the compactor's handoff, which no schema guards, still reads one as a pending
  lane. A lane sent without `doneWhen` keeps the one it was opened with
  until done, and a done lane sent without `evidence` keeps the one it had. A lane
  is its name as the objective is read — past case, spacing and a closing mark —
  and loosely when only one lane answers: all of the shorter name's words (two at
  least) inside the longer's, or a run of three or more words ending both names,
  as a task name puts its target last (`… + stale watch status line`); a dotted
  number is one word (`0.34.4`), so two names ending in the same version stay
  two lanes. So a
  respelled resend never forks one lane into two, while siblings stay apart
  (`… on empty input` / `… on huge input`, `… for the parser` / `… for the
  store`). A **main-authored edit** replaces the list, as every list does — two
  of its entries may spell one lane two ways, and their spelling stands — and
  its result names the open lanes that left (`Open lanes that left the plan: …`).
  A **compactor** handoff only moves lanes between statuses: one it names is
  updated or added under the name it was opened with, an open one it leaves out
  is kept, a done one it leaves out is pruned; a second entry for a lane is
  dropped and named, and a respelled done lane opens a new one, since it cannot
  reopen a lane. A changed goal replaces them with the new goal's. Every loose
  match is reported: `Lanes merged by name: "…" and "…"`.
- `addRules` holds only **new standing user rules** — what must still hold once
  the current task ends. The field is named for what it takes: the kept rules are
  listed under their own heading and carry over unsent. `constraints`, its name
  until 0.50.0, is still read as its alias — both in one call make one list.
  Send each rule as `{ rule, quote, replaces? }`. `rule` is your
  formulation, one self-contained imperative of at most ~20 words, and the text the
  next context reads. `quote` is required: the user's words that state it, copied
  verbatim from one user message — including human replies to the built-in
  `question` tool — whether that message arrived since the last cut or was
  archived with an earlier checkpoint. The quote is a locator: the plugin resolves
  it to the exact span of the matching message — tolerating whitespace and
  typography drift (case, character width, quote marks, dashes, punctuation, the
  optional points of Arabic, Hebrew and Syriac, and spacing in a script written
  without spaces), and as a last resort inside the user's sentence: first its
  words — every one in order inside one window of hers, or four fifths of them in
  a window as long as the quote — then, since 0.51.0, its gist: a quote of 3 to 40
  content words (small words dropped, endings reduced, a negation kept as `not`)
  whose four fifths lie in order inside a run of her words at most twice as long;
  a negated quote needs a run that is negated too. That last lane finds a
  paraphrase, as when a subagent restates a rule of its brief in other words. The
  plugin keeps the user's text (the whole sentence on a loose or gist match),
  pinned to that message, as the rule's proof: stored, shown by `ocq state`, never
  rendered. A quote holding no letter or digit locates nothing. A rule that gathers nothing and whose quote is missing or fails is
  proven by its **own words** where the user wrote them: the rule text goes
  through the same locator, and the user's sentence it is found in becomes the
  proof — only where that sentence agrees with the rule on whether it is negated,
  so opposite words prove nothing. A bare string is a quote alone, and
  the user's pinned words become the rule — the only shape before 0.26.0, still
  read from every older record, and one the tool's schema has admitted again since
  0.40.0: it is for restating a kept rule or the user's own words, copied or
  paraphrased where the gist lane finds them, never a rule in the model's own
  words, which is dropped and named with the shape to resend.
  Standing rules persist unresent: a restatement, a
  cut-down or a merged re-send of them changes nothing, and so does a **reworded
  re-send** — a formulation that adds no significant word and drops no negation
  over a standing rule or one it gathered, at four fifths word overlap, whatever
  its proof. Under the proof that proved the rule — your quote equal to it or
  holding it — it may also cut the rule down, however far, or reword it: add one
  or two words, keep two of the rule's own, at one half word overlap. A scope
  word decides: one of `only`, `except`, `unless`, `must`, `may`, `when`,
  `before`, … added makes the entry no rewording — it stands as a new rule on
  its own proof ("…on Fridays only"); `instead`, `until` and `own` reword when
  added alone and do the same with company ("… until Friday"). A quote nested
  in a rule's wide proof is a sibling's own words: with a word added, the entry
  stands apart. The standing text always stays, but a rewording may be another
  rule in other words, so it is named wherever it lands. The result counts
  them, naming each: `N standing rules re-sent — already kept ("…" → "…"; "…"
  re-sends "…" (same proof, near wording); quote the user's words of the new
  rule to make it stand); send only new rules.` The cut's note carries the same
  fragment after `Re-sent as standing:`. The heading over the kept rules
  (`Kept user rules (carry over unsent — addRules takes only rules not listed
  here)`), the field's description (`New standing user rules only — ones the user
  stated that are not kept yet; kept rules carry over unsent, so leave them out`)
  and the tool description (`lists replace; for rules, omission drops none`) say
  it before the call is made: rules
   already kept across cuts need no re-send, and they are the one list
  omission does not replace. The digest says it again after the call — `11 kept
  rules (none new)` when the edit sent no rule entry. Before 0.40.0 the host refused a bare-string re-send outright
  (`Expected object`) and cost a round trip; since 0.40.0 the schema's
  rules item is a union — the `{ rule, quote }` entry first, a bare string
  second — so that re-send reaches the tool and is digested as already kept. To shorten one or gather
  near-duplicates, send the new formulation with
  `replaces: ["exact standing rule", …]`; a target also resolves by its text up
  to case and punctuation, or as the one standing rule it is near — several near
  ones refuse the entry and name them, and two names for one rule gather it
  once. Only a main-authored edit may gather — a compactor handoff's is refused
  by name — and a stray refuses the whole entry. A merge of several rules is its
  own proof and needs no quote; a reformulation of one proves its quote first —
  by new user words, or it is judged like any other re-send — and one rule named
  twice is a reformulation of one. A quote that repeats a standing
  rule's wording is your memory of the rule, not the user's words: it counts only
  where the user wrote exactly that. Any entry no user message proves is
  **dropped from the edit and named** — never kept on trust, never fatal. Task
  steps, facts and one-off feedback live in `state`/`next` only while that task
  is active.
- A rule leaves only through
  `retire: [{ constraint: "exact old rule", quote: "verbatim new-user evidence" }]`:
  explicit user withdrawal or correction of a misattributed rule. The rule is
  named like a `replaces` target: exactly, or as the one standing rule near the
  name. Quotes resolve only against actual new user text or completed `question`
  calls' structured human answers: an archived earlier message can admit a rule
  but never retire one. Tool prose/metadata, attachments, skill bodies and queued
  hints hold no user spans. A retirement that fails a test — malformed, not a
  current rule, several near matches, a quote no user message of this cut holds —
  is dropped and named like an unproven rule, and the rule stays. A retirement
  outlives its cut: every later record carries it, and a later handoff that
  sends the rule again has it refused and named (`retired on the user's words
  "…"; quote the user's newer words to restore it`). It stands again only on the
  user's words newer than the withdrawal — never in the handoff that retired it
  — from either author (`Restored on the user's newer words: "…"`), and then the
  retirement leaves the list. A retirement sent again for a rule already retired
  is skipped — neither refused nor repeated. Validation proves source text, not
  its intent; the author must distinguish instructions from quotations and
  temporary requirements.
- `references` keeps at most three existing episode IDs (`E12`), each with a reason.
  An unknown or surplus ID is dropped and named like an unproven rule — since
  0.59.0 a longer list is not refused by the tool's schema, so the three kept
  stand; paths, URLs and call IDs belong in the archive note.
- The `archive` note is **required**: it is the cut's written conclusions — shown
  with the working state in the next context, search evidence afterwards — not a
  second copy of the working state — a
  `Title: <episode name>` first line (`标题` and either colon read the same), then
  150 words as the target on what you concluded and why, what you ruled out, and
  what is still unsure, with distinctive paths and symbols as search cues. A note
  written with a literal `\n` and no line break of its own is read with line
  breaks and reported (`Keys read as their fields: \n in the archive as line
  breaks`, since 0.59.0); a note with a line break of its own stays as written.
  The target is not a limit: a note of 300 words or more is told its count in the
  tool's result (`Archive note: 412 words, at least twice the 150-word target —
  kept as sent, and the next context shows it whole.`) and staged as it stands;
  since 0.63.0 the line asks for nothing (until 0.62.0 it asked for a shorter
  re-send in the same step, which spent a step to save cached reader tokens —
  DESIGN.md). Your reasoning
  is not replayed after the cut, and only its settled tails are searchable —
  labeled, unverified, ranked below evidence — so this is where your conclusions
  live: an edit without a note, or with a title alone, is **not admitted** and
  nothing is staged (`{}` needs none — the compactor writes the note) — but what
  it sent is kept for the round: `Not admitted: an authored edit needs archive
  conclusions: …; your working is kept for this round: send {"archive":"…"} alone;
  {} asks the compactor to generate instead.` The next edit of that round is
  composed with it, field by field, and validated there: a field the next edit
  leaves blank — absent, `null`, empty — carries its kept twin, one it sends
  replaces it whole, and its result names what carried (`Composed with the edit
  kept from the earlier call of this round: the archive, the state and next carry
  from it.`). The kept edit is spent by the first edit that composes it,
  whatever its outcome — refused on its content, the result says `The edit kept
  from the earlier call went with this one: send it again, the archive and
  working together.` Outlived — its round ended, a cut landed — and an edit
  would have composed it, that edit is told (`Nothing carries from the edit kept
  at the refused call earlier: its round ended; send it again with your next
  edit.`), and `{}` sets it aside and says so (`The edit kept at the refused call
  earlier was not used: {} asks the compactor to generate, and nothing carries
  from it.`). A lost state update is never silent. An untitled
  note takes its opening line as its title. Write the note and every working field
  in English, whatever the user's language — quotes verbatim, a term that is not
  English in backticks; text carried unchanged from the prior state is never
  judged, nor a rule that is its own quote. Drift is never fatal: a main edit is
  refused by name and nothing is staged — over a staged edit its result adds `The
  earlier staged edit stands and its cut lands at your next step.`; a compactor's
  handoff is repaired once,
  then its note reduced to its episode name and the fields it sent kept and named
  — never a native cut for a label.
- There is **no arbitrary edit-payload cap**, and nothing is ever truncated. The
  state its author writes is measured as rendered — the kept rules apart, by
  their own weight, since they ride every cut whole and are no author's to cut;
  the archive note apart too, since 0.65.0, a second document under the same
  ceiling (below) —
  and no size under `memory.budget` (default 2k)
  is a finding: the result states it and the edit commits whole. Above the budget
  an edit whose weight is its `state` **spills** first: the fewest of its longest
  items that land the state under the ceiling move, verbatim, to the session's
  spill file — `<data>/opencode/nextdcp/spill/<session>.md`, `<data>` being
  `$XDG_DATA_HOME`, else `~/.local/share` (`~/Library/Application Support` on
  macOS); directory `0700`, file `0600`; one `## <minute UTC> — N items` batch
  per spill, its gists then its items numbered, appended and never deleted — and
  the state keeps a pointer to the latest three batches. The result says
  `Spilled 2 state items to <file>: "<gist>"; "<gist>".` Nothing else moves —
  rules, lanes, steps, references and the archive note stay whole — and the
  spill is the one exception to *commits whole*: the items are moved, never cut.
  Only when no spill lands — the weight sits outside `state`, the state is one
  item, or no removal leaves both 100 tokens of room and a State block of 150
  tokens — is the edit **not admitted**, and the refusal names the overshoot of
  the edit as sent and where to cut —
  `the merged state is ~2160 tokens (kept rules ~540, counted apart), above the
  2000 ceiling by ~160: cut at least ~160, more rather than less; heaviest:
  state ~1500 (31 items), next ~260` — the size the author's own, the rules
  named apart so its count reconciles; every section of at least
  a twentieth of the ceiling (~100 tokens at the default), heaviest first, at
  most three, and never the rules: no lever here, their levers are the result's
  to name (below) — then the repair:
  move the detail, then send the heaviest of `state`, `next` and `lanes` alone
  at the size it lands — `send state alone at ~1140 tokens or
  less (now ~1500), leaving the other fields out — they carry from this edit:
  {"working":{"state":[…]}}`: the overshoot out, then 200 tokens or half the
  overshoot more, whichever is larger, rounded down to tens, for the author's
  count against the tool's; never the rules, since the kept ones shrink nothing.
  A list lands at no less than 100
  tokens: under that the heavy ones are named to shorten together,
  with the call that sends them and no second count; when even together they
  would leave under 100, or no field is heavy, the repair stays the plain
  re-send of the changed fields, shorter or empty — or send `{}` for compactor
  generation. **The archive note** (since 0.65.0) is a second document under
  the same `memory.budget`, judged on its own rendered block, heading included
  — never a lever of the state's, and never a reason to spill or not to spill.
  Over the ceiling alone, the state fitting, the edit is **not admitted**:
  `the archive note is ~2100 tokens, above the 2000 ceiling on its own by ~100 —
  the working state fits (~900 tokens): keep the cut's conclusions — what you
  concluded and why, what is ruled out, what is still unsure — at its 150-word
  target, then send the archive alone at ~1800 tokens or less (now ~2100),
  leaving the other fields out — they carry from this edit:
  {"archive":"Title: <name>\n…"} — or send {} for compactor generation`:
  the state's rule for a landing, on the note's own overshoot, and the same
  three tails — over a staged edit the earlier staging stands, over a bare
  boundary the retry is the next step's only call. Over both, one refusal
  names both overshoots — `above the 2000 ceiling by ~160, and the archive note
  ~2400, above it on its own by ~400` — carries the note to its target in the
  state's clause, and one call repairs both: `send state and the archive alone
  — state at ~1140 tokens or less (now ~1500), the archive at ~1800 tokens or
  less (now ~2400) — leaving the other fields out — they carry from this edit:
  {"working":{"state":[…]},"archive":"Title: <name>\n…"}`; with no lever,
  `re-send the changed fields and the archive alone, both shorter`. The
  150-word target is not this ceiling: a note between the two is kept as sent
  and told its count (above). A refused edit stays the round's base: the next call of the same
  round over the same checkpoint sends only what it shortened — the archive and
  the fields it leaves out carry from the refused edit, and a field it does send
  replaces its list, empty included, which is how the state shrinks. That
  call's result names what it carries — `Built over the refused edit of this round:
  the archive and the state carry from it.`, the archive's age in steps once two or
  more separate the calls (`the archive (written 2 steps ago)`), or `nothing of it
  carries` when the retry re-sent all —, compares its digest against the committed
  state and reports what the refused edit dropped. `{}`, the round's end or a
  landed cut ends the base; a prompt does not (since 0.60.0) — it only resumes a
  deferred compaction, so a message queued while the round still runs leaves the
  base for its retry. A refused **re-stage** over a staged edit
  keeps the earlier staging instead: its cut lands at the next step and the
  refusal says so, since a re-stage cannot be retried. Over a **bare boundary**
  the base is kept and the retry is offered as the next step's only call: a
  step calling `checkpoint_now` alone lands no bare boundary's cut. The
  compactor's repair prompt names the same sections with the rules **kept
  whole** — a generated gather is refused by name — and without the retry
  clause: a second failure there is accepted over the ceiling, never refused, and
  the next context is told how far over. The result
  reports what the edit became — item counts, estimated size (past three quarters
  of the ceiling with its headroom: `~1873 tokens, ~127 under the 2000 ceiling`),
  the kept rules by their own weight, apart from that size (`; kept rules ~540,
  counted apart`), the archive note's too (`; archive note ~300, counted
  apart`, its own headroom past three quarters of the ceiling),
  its lanes by status (`Lanes: 3 (1 done,
  1 active, 1 pending).`), what it did to the objective and the lanes, a spill
  when one landed, as above, each
  admitted rule, the rules as a count (`11 kept rules`, `(none new)` when the
  edit sent no rule entry), the standing rules it re-sent (`2 standing rules re-sent —
  already kept; send only new rules.`, each wording named, a rewording with the
  way out), the rules a gather replaced (`Replaced: "old", … → "new"`), lanes
  joined by name (`Lanes merged by name: "…" and "…"`) and a rule restored on the
  user's newer words. What it did to the objective and the lanes is
  said once: `Objective reworded — was: "…". Its 2 open lanes were kept.`,
  `Open lanes that left the plan: …` (only a main-authored edit can make that
  happen) and `Marked done without evidence: …`. A near reword prints the words
  that moved in place of `was: "…"` when that is the shorter form — `Objective
  reworded — edits: "old" → "new"; lost "…"; gained "…"` — since the reader
  holds the new wording already. The state no next step continues
  from is named the same way — `State at the cut: no lane is active while 2 lanes
  remain open.` or `State at the cut: an active lane lists no next step.` — where a
  re-stage fixes it, never as a refusal: a lane that waits on the user has no step
  to list. The kept rules ride the digest apart from the size the ceiling
  judges — `; kept rules ~540, counted apart` — so the author's count reconciles
  with the block it reads. Alone past ~200 tokens, that clause nudges the author
  to add only rules that outlive the task and gather near-duplicates, naming up
  to three pairs it found (`"A" ≈ "B"`); alone over the ceiling it says so with
  the two levers that exist (`, over the 2000 ceiling and riding whole: gather
  near-duplicates with replaces; retire only what the user withdrew, quoting
  their words`) — in the round where an admission can still be withdrawn, a
  finding and never a refusal: which rules stand is the user's call, and the
  user is warned at the cut. A nudge, never a cap — rules are never truncated,
  and never named in a refusal's heaviest line.

Use the tool as the **only tool call in its step**. A step is staged as a whole: a
built-in file edit or write beside the call is admitted and recorded — by id, name and
the hash of its input — and judged again at the cut, where each must have completed
with the input it had, or the compactor regenerates, naming the step and the call; its
result stays recallable by id after the cut. Any other call beside the checkpoint (a
shell, a read, a still-streaming edit) or an edit that failed leaves the edit unstaged
and the compactor generates: the answer names the call, asks for the checkpoint
again as the only call of a step, and says `Your edit is kept for this round` — the
edit is the round's base, as a refused-for-size edit is (above), so the re-send may
come in part: `{"working":{"state":[…]}}` alone carries the kept archive and every
field left out, and its result names what it carries (`Built over the refused edit
of this round: the archive and the objective carry from it.`). Any other tool call
before then lands the cut at the bare boundary, the compactor generating, and
takes the base with it; `{}` drops it. An edit refused on its content leaves the
base standing and says so; a second refusal of the same kind keeps the latest
edit, composed over the first. Two checkpoint calls in one step stage one — the
second is told that the other holds the staging and that its edit was not staged — and
`{}` never replaces a staged edit. At the actual cut the staged
edit is revalidated against its base and against the evidence inside its own span:
changed evidence there, or a missing observation after reload, selects compactor
regeneration instead of committing stale state; work after the boundary simply rides
live. Malformed edits are refused before admission. An uncommitted edit is transient;
a committed state and its authorship are durable.

The summary carries the working state — with a `Spilled state (…)` block after
its lists when the state points at a spill file: where the file is, and each
kept batch by its minute and gists, to read when a decision needs an item — then
**`Conclusions of the last cut
(<episode>):`** — the archive note's body, so the cut's written conclusions reach
the next context without a fetch; a note that is all title carries none — then one
pointer to everything older (`Older episodes and exact evidence: recall
id=catalog; search: recall(query).`). The catalog is a hierarchy, not a flat
list: one block per objective — a run of episodes toward one goal, newest first —
with each lane on its own line and the episodes cut under it, so a long session
reads as a few eras instead of hundreds of titles. A lane's line leads with its
status, and the status says when the plan stopped naming it: `left the plan at
E<n>` for an open lane the current objective's last plan no longer lists, `open
when the objective ended` for one left open by a finished objective — the
plan's own word in parentheses after each (`(active)`), so nothing is to be
done under that name until a plan names it again. `recall id=catalog objective
E<n>` opens one objective's episodes, `catalog E<n>` one note, `catalog all` every
note. A cut that found something ends its summary
with **`Last cut: …`**: a state past three quarters of the ceiling, whichever
author wrote it — its distance to the ceiling on the author's own size, the
kept rules by their weight, and since 0.65.0 the archive note by its own weight
(`The working state is ~1873 tokens, ~127 under the
2000 ceiling, the kept rules ~540 counted apart, the archive note ~300 counted
apart; heaviest: …`) and the heavy
sections its next
author can shorten, by weight alone — the rules and the archive note left out
of `heaviest`, being
no lever to aim: a retire is the user's act, and a gather needs a pair only the
digest's nudge names — and the cut clause when a generated state stands over
the ceiling; kept rules alone over the ceiling are their own entry, at any
state size (`The kept rules alone are ~2140 tokens, over the 2000 ceiling, and
ride whole: gather near-duplicates with replaces; retire only what the user
withdrew, quoting their words.`), and the user is warned by a notice row, since
only their words retire a rule; since 0.65.0 the archive note alone over the
ceiling is its own entry too, at any state size, with its one lever (`The
working state is ~900 tokens, the archive note ~2100 counted apart, ~100 over
the 2000 ceiling on its own: keep the cut's conclusions — what you concluded
and why, what is ruled out, what is still unsure — at its 150-word target`) —
the shape an over-long note lands in: a compactor's handoff stands over it, and
the next edit is the one to shorten it; over both, the state's clause carries
the note to its target (`~160 over the 2000 ceiling, the archive note ~2400
counted apart, ~400 over the 2000 ceiling on its own: cut at least ~160, more
rather than less, and the archive note to its 150-word target; heaviest: …`) —
entries dropped at the cut (an unproven
rule or retirement, an unknown reference, an unreadable lane), what the cut did
to the objective and the lanes (`Objective reworded — was: "…"`, or `Objective
reworded — edits: "old" → "new"` for a near reword, open lanes that
left the plan, a lane marked done without evidence) and the lane boundary it left
(`State at the cut: …`, as above — a fact about the cut that stays true), what
was joined instead of admitted (`Re-sent as standing: …`, `Lanes
merged by name: …`), a rule restored on the user's newer words, an objective the
compactor proposed and did not get to write (`Objective kept; the compactor
proposed: "…" — stage an edit if the user changed the goal.`), a
staged edit left unused and replaced by generation, a note reduced to its episode
name. It is stored with the checkpoint and reaches the next model with the
summary, where a warning row never does.

**What was in flight is the host's to carry.** With OpenCode's
`experimental.compaction_jobs` flag on (recommended; see
[Install](../README.md#install)) it renders after the summary its own two lists of
the session's direct subagent sessions and background jobs still running at the cut
— `<subagents>` and `<background-work>`, newer than the summary where the two
disagree — and nextdcp keeps no list of its own: the compactor is told not to
restate them, and an author's `next` names an id where a step waits on one. Without
the flag (the release default) that named id is all that carries. A result arrives
as a `<background-result>` message either way; `ocq show` prints a cut row's lists.

**Admission is not completion.** The tool reports **Prepared**, **Already pending**,
**Not admitted**, or **Failed**. Prepared means the cut is **staged at this step
boundary**, not yet committed: the model's next action decides when it lands. Tool
work that continues the round applies the staged cut at its call-time boundary — the
episode ends at the call itself, and newer work rides live beside the summary. That
work is archived raw at the cut, the last moment it is in hand, since OpenCode
stops listing it as rows once the cut lands; it opens the next episode. A
final reply keeps the context intact; the cut then lands at the user's next message,
still at the staged boundary and with its edit — **unless the state still lists
`next` steps or an open lane**: a turn that stops right after a staged checkpoint,
its last step a plain reply, ended by accident, so the plugin sends one synthetic
follow-up notice (never a user's words) and the work continues in the same
execution — with the first next step, or, with none listed, by opening the next
lane: its `doneWhen`, then its steps; the next tool call lands the cut. It is sent
once per staged boundary, at most twice per execution — a second idle pass of the
same boundary sends none, and one the host refused spends no attempt, so a later
idle may send it — and never for a question asked of the user, background work
still running, or a subagent reporting to its parent. The notice itself allows
ending the turn when the user's input is needed, so a lane that waits on the user
costs one round at most. A subagent's round end is
scheduled like any other: its report is already delivered, so nothing is cut
while it sits idle — only a marker is written, and a session that ends there
reads no cut; a follow-up to the same session lands it, steered by that
message. A refused apply is explicit and
immediately re-stageable. Pending, duplicate-boundary and three-minute cooldown
safeguards remain; there is **no once-per-round limit** after a successful cut moves
the boundary. A later call in the same round **re-stages** instead of being turned
away: the boundary moves to that call, omitted fields carry forward from the state
the earlier edit staged, its archive note stands when the later edit sends none,
and its retirements stand. An edit refused for its size alone, or kept by a
regenerate (its step could not carry the cut, or the evidence moved after it
was authored), is a base the same
way, with nothing staged or over a bare boundary — a step calling
`checkpoint_now` alone lands no bare boundary's cut, so the retry reaches the
base as the next step's only call, in part or whole — until a later call stages
an edit over it; one that stages none keeps it, a second regenerate refreshing
it with the composed edit, and `{}`, the round's end or a landed cut ends it.
Only a concurrent duplicate of the same call shares the staging.
A refused edit cannot leak into a later cut. Completion is observed separately
through host outcomes and `/memory`; the tool never waits for the cut that needs
its own step to finish. A plugin reload is not a refusal of the edit either: the
call that reaches the unloading instance is told `nextdcp is unloading —
nothing was staged; call again once it has reloaded`, where a deleted session's
is told its archive is closed. A staging already made survives the reload: its
record is restored at the reloaded plugin's next hook and judged there — a
revert, a cut landed since or an ended round makes it stale and nothing is
restored — and its cut then lands at the next step boundary or round end as it
would have, with the edit. Do not stage it again.
