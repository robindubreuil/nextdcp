# nextdcp

Task-focused working memory, on-demand `recall`, model-directed
`checkpoint_now` with timely reminders, an adaptive overdue-checkpoint
safeguard, read-only `/memory` accounting and project-lifetime graduated
notes in OpenCode V2 (**v2.3.2+**). The host supplies
`@opencode/plugin`; the declared
peer range is `>=2.3.2 <3`. There are no additional runtime dependencies. The
package ships as TypeScript sources that the host loads directly; nothing is
built. Node 22.18+ is needed for the `ocq` command-line inspector and for the
scripts in a source checkout.

## Install

**From GitHub, following releases.** Keep the quotes: the shell would otherwise
read `>` as a redirect.

```sh
opencode plugin add 'github:robindubreuil/nextdcp#semver:>=0.27.0'
```

OpenCode installs the newest release tag in that range, records the spec in its
global configuration, and keeps following it: when it starts, and every 24
hours, it looks for a newer tag, installs it by itself and reloads the plugin.
A new version that fails to load is dropped in favour of the running one.
Pre-releases are never picked, and nothing older than 0.27.0 is, because earlier
tags point at built files a Git checkout does not contain. A spec without a
range — a bare `github:robindubreuil/nextdcp`, a tag or a commit hash — stays
pinned instead. `opencode plugin check` and `opencode plugin update` show and
apply a pending release without waiting. `plugin add` does not set the
compaction option described below, so complete the configuration by hand:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "compaction": { "background": false },
  "plugins": ["github:robindubreuil/nextdcp#semver:>=0.27.0"]
}
```

An entry may also be `{ "package": "<spec>", "options": {} }`. If nextdcp is
already configured, for example as a local release, change that entry's package
to the spec instead of adding a second one.

**`compaction.background: false` is required.** Current OpenCode enables background
compaction by default; its held-summary path does not provide the durable cut this
plugin needs. The obsolete `experimental.background_compaction` key is not a substitute.

**From a source checkout.** With Node 22.18+, run `npm ci` then
`npm run release:local`. Its prerequisite typechecks and runs the tests, then it
copies the shipped `src/` and `bin/` to a content-addressed release under the
user's application-data directory: `%LOCALAPPDATA%/opencode/nextdcp/releases/`
on Windows, `~/Library/Application Support/opencode/nextdcp/releases/` on
macOS, and `$XDG_DATA_HOME/opencode/nextdcp/releases/` (or `~/.local/share/…`)
on Linux. `npm run install:local` does the same and then switches OpenCode to
that release: the configuration gets a dated `*.bak-nextdcp-install-*` copy
beside it, only the nextdcp entry's package string changes — a GitHub spec is
replaced the same way — and the previous one is printed as the rollback. With
no nextdcp entry to replace it refuses and prints the one to add. To switch by
hand, put the printed absolute file URI in place of the configured package,
preserving the other settings:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "compaction": { "background": false },
  "plugins": [
    { "package": "file:///path/to/opencode/nextdcp/releases/<version>-<digest>", "options": {} }
  ]
}
```

Use the actual URI printed by the release script, not the example digest. Do
not run nextdcp alongside another context-management plugin (such as
`opencode-dcp`) in the same session. Since 0.20.0 the release also carries the
`ocq` command-line inspector; `install:local` symlinks it into
`$XDG_BIN_HOME` (or `~/.local/bin`) and removes the link again when rolling
back to a release without it. It never touches an `ocq` that is not its own
symlink, and names the path when it finds one — a link into a checkout, say,
is left pointing there. **Do not point a live installation at a development checkout**: the
host loads these sources directly, so an edit goes live at the next reload.
Release, deliberately change the configured package, and verify it in the
target session. The release script never overwrites an existing release or
edits OpenCode configuration; the previous package is a rollback. `npm pack`
packs the same `src/`, `bin/`, README and LICENSE without a build; no registry
release is assumed. Use `/reload` to force a reload, then check
`opencode api get /api/plugin` for
an active `nextdcp`. The TUI part is discovered from the same directory; no
separate terminal configuration is needed unless terminal plugins were disabled.
Inspect the project's explicit Location: the server's default directory may differ
from the terminal's. A local API client can pass `{ location: { directory: projectPath } }`.

**Not loaded?** A session without the plugin has no `recall` or `checkpoint_now` tool, and
nothing of nextdcp runs to say so. In the terminal the host shows a toast, `Plugin failed:
<spec>` with `Run /plugins to view details.`, and its status bar reads `1 plugin failed`;
`/plugins` lists the failure. A server started with `opencode serve` writes a `WARN` line,
`failed to load plugin` with the configured target, to
`$XDG_DATA_HOME/opencode/log/opencode.log` (`~/.local/share/opencode/log/opencode.log` by
default). Repair the entry or the source and reload. A `file:` entry also logs
`failed to check plugin update` whenever the host loads it: that one is harmless, since
update checks cover registry and Git packages only.

Add the working rules in `examples/AGENTS.md` to your global
`~/.config/opencode/AGENTS.md` or a project's `AGENTS.md`: they have the model
state conclusions visibly at decision points, apply ready edits before a
checkpoint, and say when to query the thinking layer.

To publish a version on GitHub, run `npm run release:gh -- --commit <sha>` (default
`HEAD`). The version comes from that commit's `package.json`. The title is the
commit subject, which must start with `<version>: `, and the notes are `# nextdcp
<version>` over `## What's changed` and the commit body; `--title` and
`--notes-file` replace either. It refuses an existing release or a tag pointing
elsewhere, pushes a missing lightweight tag, and marks the release Latest unless
`--no-latest` is given, so backfill older versions first. Every `v<version>`
tag it pushes is what GitHub installs following the range pick up next.

## ocq — reading the session database

`ocq` is a strictly read-only inspector for the OpenCode session database that
ships with nextdcp. It complements the curated recall archive with raw
facts straight from the live database: which sessions exist, what each message
cost in estimated tokens, and exactly what a message stored. The database is
opened with `node:sqlite` in read-only mode and no code path writes, creates,
or moves anything.

An `install:local` release puts `ocq` on `PATH` as described above. A GitHub
plugin install keeps its files to itself, so for the command alone run
`npm install -g 'github:robindubreuil/nextdcp#semver:>=0.27.0'`; it needs Node
22.18+ on `PATH`, and re-running it installs the newest tag in the range;
`ocq --version` names the build on `PATH`, the nextdcp version it ships with.
A system-wide Node keeps npm's global prefix to itself (`npm config get
prefix`): where that directory is not yours to write to, add `--prefix
~/.local` and keep `~/.local/bin` on `PATH`. The command and the plugin
update separately: starting opencode re-resolves the range and the server
loads what was resolved, while `/reload` loads the previous resolution again.

```
ocq sessions  [--sort date|tokens|cost] [--grep TEXT] [--tool NAME] [--limit N | --all] [--json]
ocq messages  [session] [--type user,assistant,...] [--seq A[:B]] [--limit N | --all] [--json]
ocq calls     [session|all] [--name a,b] [--status completed,error,running] [--grep TEXT] [--seq A[:B]] [--limit N | --all] [--json | --lines]
ocq show      [session] [seq] [--part N] [--max-chars N] [--json]
ocq cuts      [session|all] [--author main,compactor,legacy,native,unknown] [--seq A[:B]] [--unread] [--limit N | --all] [--json]
ocq state     [session|all] [--limit N | --all] [--json]
ocq health    [--all] [--json]
ocq --version
```

`<session>` is a full or shortened `ses_` id, a slug, or a unique prefix of
either; an ambiguous prefix lists the candidates instead of guessing. It is
optional: inside an OpenCode session (`OPENCODE_SESSION_ID` set) the current
session is used, so `ocq state` with no argument shows where you stand.
`sessions` ranks by recency, total stored token columns, or cost — sessions
equal on the sort's key come out by id, so a listing reads the same on every
run — greps titles and slugs, and with `--tool NAME` lists only the sessions
that called that tool, each with a `CALLS` count over both storage eras.
`messages` walks one conversation with
per-message part counts, first-token and streaming timings, and `EST` —
nextdcp's chars/4 estimator run over the stored rows, including compaction
summaries, so the numbers match what live metering would have counted.
Providers do not store per-message usage in the database, so estimates are
the honest ceiling available. `calls` lists one session's tool calls in
order with status, duration, estimated in/out tokens and the call's input,
filtered in SQL by `--name`, `--status`, `--grep` (over the call's stored
JSON) and `--seq`. A name matches whole and as typed, also where the database
stores it JSON-escaped (a quote or backslash in it). `calls all` sweeps every
session's the same way, newest
first, with `SESSION` first and a `session` field in `--json`, which makes
a question about one tool across the whole database one line — `ocq calls
all --name checkpoint_now --json` — for two to three seconds over a 5 GB
database (`--seq` numbers one session's rows, so it is refused there).
In `--json` each call also names the model of the message that made it
(`model`), so a question can be split per model. `--json` prints the
rows as one array whatever their count; `--lines` prints the same rows
one compact object to a line, for a reader that takes a big export as
it comes (`--lines` wins when both are passed). Either is written as
it is read, a row at a time, so `ocq calls all --all` over the whole
database needs no more memory than a bounded one, and every row comes
from one snapshot of the store.
`show <session> <seq> --part N` then prints one call's
full input and output. `show` prints a message as labeled blocks (text,
reasoning, tool input/output, compaction summary and recent transcript) with
`--max-chars` clipping, or a single part with `--part N`; `--json` returns
the message's stored JSON with its parts attached — the shape the host hands
the plugin. `--db PATH` inspects another database.

Since 2026-11-25 OpenCode stores an assistant message's parts as
`session_part` rows; older messages keep them inline in the message JSON.
`ocq` reads both alike and re-attaches the parts, so a message, its part
count, its estimate and its calls come out the same whichever era wrote it.

`ocq cuts` lists every compaction row with its author — `main` (the session
model wrote the state), `compactor` (a selected compaction model, named in
`MODEL`), `legacy` (a record with neither an author nor a build — an older nextdcp build),
`native`
(the host compacted on its own: the fallback nextdcp reports as a warning,
and the one to look for first) or `unknown` (one this ocq does not know: a
newer nextdcp build's — update nextdcp) — with the row's status, estimated
size and summary; `--author`
and `--seq` narrow the list. `FLAGS` marks a cut made in a subagent's
session (`sub`) and one that `--unread` keeps: a cut no later row read — no
user message and no tool-calling turn came after it before a later cut
replaced it — so its summary was written for nobody. `BEFORE` is what a cut
replaced: its four nearest earlier rows, with the tools they called, nearest
last; in `--json` every cut carries `sub`, `unread` and the rows `before` and
`after` it in full, `after` ending at the first row that read or replaced it.
`ocq state` reads nextdcp's own records: the
checkpoint chain with the latest working state (objective, the reply language
when one is set, lanes, constraints — each rule with the user's words that prove
it beneath — state, next, references, and the note the last cut left), and the
fallback warnings kept per session. `--limit N` or `--all` opens the chain
behind the head — the latest N checkpoints or all of them, oldest first, each
numbered by its place, the warnings printed once — which is how to watch lanes
and rules drift over a long session; `--json` returns every checkpoint's stored
record.
`cuts all` and `state all` sweep every session, `--limit` bounding both.

`ocq health` counts the plugin's own calls — `checkpoint_now`, in every
session — instead of listing them: one row per build with each call's
outcome as a share, then every reason the calls name with its count per
build, then the cuts by author. A staged call's outcome is read from the
rows after it: `CUT` (a compaction landed before a later call staged
again), `NATIVE` (the host compacted on its own, reading no staged state),
`SUPERSEDED` (a later call staged first) or `OPEN` (nothing followed); a
call that staged nothing is `SIZE`, `REFUSED`, `PENDING`, `FAILED` or
`UNKNOWN`, and the nine partition a build's calls. A call's build is the
one that wrote the cut it landed as, else the nearest plugin cut in its
session; a session without one has `none`. The newest six builds are
shown, the rest as `older`, unless `--all`. Rows a forked session repeats
are folded, so a count is of the calls made, not the copies; `--limit` is
refused, since every row is counted. The reasons table is the one to read
first: `note: state above target` (builds before 0.43.0), a refusal's head, a
failed call's error type and the fields an invalid-argument error names, or what
a dropped entry was dropped for — each reason once per call.

`--limit` (default 30; 1 for a session's `state`) keeps the rows nearest the
present: the first N of a listing ranked newest or largest first (`sessions`,
`calls all`, `cuts all`, `state all`), and the latest N of one read oldest
first (`messages`, a session's `calls`, a session's cuts, a session's
`state`), up to the end
`--seq` names (`:B`, `A:B`). A `--seq` that names a
start and no end (`A`, `A:`) anchors there instead — the first N from that
row, where the reading goes forward — since its latest rows would be the
listing's own. `ocq state` names every stored field its own build does not
know (`unknown fields (N): …`) and every entry of a shape it cannot read, a
stored `working` that is not an object included (`not shown (N), of a shape
this build does not read: state 2, working 1`), each as stored by a writer
this build does not know — a newer nextdcp or another tool — and not shown
here, instead of printing a state that silently lacks them. The check reads the
shape, not the writer, so the notice claims no more: a test, an adapter or a
hand edit stores the same shape. `cuts --json` and `state --json` give each
record's `build` when it has one — the nextdcp version that wrote it (0.35.0 on).

## Compaction model

In a session, run **`/compact-model`** (or **Select compaction model** in the
command palette). The searchable picker includes available text models and
their variants:

| Choice | Behavior |
|---|---|
| **Use configured default** | Honor `agents.compaction.model`, otherwise use the main model. This is the initial policy. |
| **Follow main model** | Ignore the configured compaction model and follow subsequent main-model changes. |
| **Specific model** | Use this model/variant to replace working state and write the archive note in one request. |

The policy is **per session**, survives reloads, and is read once when a cut needs
generation. A fresh main-authored `checkpoint_now` edit skips generation and
does not consult this policy.
Saving it does not change the main model or send a model request. New sessions,
including forks and subagents, start with the configured default, not their
parent's override. Reverting conversation history does not revert this session
preference. To set a default for new and existing sessions using the default
policy, use OpenCode's existing configuration:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "agents": {
    "compaction": { "model": "your-provider/your-model" }
  }
}
```

Choose a model available through your own provider. A specific model uses the
complete new cut's readable text transcript plus the previous working state.
It does not load a directory of old episodes or run a separate merge. This includes complete
original tool text, not host-clipped ranges, and can be larger than the normal
request. Provider metadata and hidden reasoning are not sent as conversation
content. Separate models generally cannot reuse the main model's prompt cache.

If the transcript contains attachments/unsupported content, the selected model
is unavailable, its advertised input/context window cannot fit the estimated
request with output reserved and a safety margin, or generation fails/returns
empty, nextdcp **warns and uses the main model**. It never silently truncates the
transcript to fit. The estimate is conservative, not an exact provider tokenizer;
provider rejections also take this fallback. A failed main-model handoff falls
back to native OpenCode compaction and its configured model. Fallbacks appear in
a toast for the current TUI session, as the last fallback when opening its
picker, in the server process's stderr, and as a timestamped append-only history
(`sessions/<id>/model/warnings`, last 10) in plugin storage. There is no
automatic switch to an arbitrary provider.

Summaries are still lossy. Neither quality-neutral substitution nor lower total
cost is guaranteed; compare representative workloads before choosing a cheaper
default. Original archived data remains available through `recall`.

## Thinking variants

OpenCode has no per-task variant selection, and nextdcp adds none. A variant is a
static choice: per session in the model picker (**Ctrl+T**, `#variant`), or pinned
per agent as `provider/model#variant` in OpenCode's configuration — the root
`model` default does not retain a `#variant`. The host already serves title
generation at the lowest reasoning variant. An explicit choice always wins: the
host reads the session's model, variant included, before any fallback, and nextdcp
registers no model hook and never changes a variant.

On `zai-coding-plan`, glm-5.4, glm-5.3 and glm-5.3-flash offer `low`, `high` and
`max`; thinking cannot be turned off. `default` sends no `reasoning_effort`, which
z.ai documents as `max`, yet in this machine's history `#default` did not behave
like `#max` (a median 27 against 231 reasoning tokens per step), so expect no
equivalence. The mimo-v2.6 models declare an on/off toggle with no levels.

Why nextdcp does not select a variant per step, from the glm-5.4 steps recorded on
one machine:

- **Little to gain.** About 47% of steps at `#max` think under 200 tokens, and
  they hold 19.1% of wall time — 13.1% of the time that is not tool execution,
  which is the ceiling of a perfect selector.
- **Nothing to predict with.** The best pre-request signal, the previous step's
  tool, reaches 70% against a 47% base rate, and turns interleave thinking and
  non-thinking steps: turns that never think hold 0.3% of wall time.
- **Much to lose.** Effort is a level, not a verified cap — at `#max` steps reach
  131,071 reasoning tokens — and it moves correctness: in
  [Synthorai's GLM 5.4 run](https://synthorai.io/blog/glm-5-4-marathon-thinking) on
  short reasoning tasks, `low`, `high` and `max` scored 29, 32 and 37 of 39. A step
  given too little effort costs correctness; the seconds a lower level saves are
  not measured by any history.

Any plugin that does lower effort per step inherits one hazard: in a session with
neither a session nor an agent model, the host's fallback is the last assistant
message's model *and variant*, so a lowered step becomes the next base until
something raises it back.

## Memory status

Run **`/memory`** (or **Show memory status** in the command palette) in a
session. This read-only snapshot shows:

- Working/native summary and the **native recent tail** (none beside a working
  state), separately, in characters and estimated tokens.
- New durable growth and the retained conversation total, its calibration scale,
  and the current threshold: the adaptive baseline plus any temporary fresh
  evidence allowance (automatic mode), or the explicit growth budget.
- The last observed context build's messages, system instructions, tool definitions,
  total projected input, output reserve, margin, and known window/input ceiling.
- The last provider-reported input/cache/output/reasoning counters, separately
  from estimates, plus the last scheduling decision (including a delivered
  checkpoint reminder) and completed/failed cut.
- Recorded checkpoint authorship: main-model edit or compactor generation, when known.

The viewer fits the terminal and scrolls with **↑/↓**, **PgUp/PgDn**,
**Home/End**, or the mouse wheel; **Esc** closes it. It resizes with the terminal
and briefly retries an unavailable RPC while a cold Location loads its plugins.

The row estimates are not additive with the complete request projection: its
messages already include the summary/tail, wrappers, reasoning and injected
content. A hook projection is **not exact provider usage**; later hooks and
transport changes can affect the final request. Missing observations after a
reload are marked unavailable, and a projection from an older checkpoint is
labeled stale. Trigger reasons are in-memory diagnostics, not durable audit logs.

Status neither compacts nor writes storage, adopts archives, changes the
conversation, or sends a model request. There is no model-visible status tool,
automatic status injection, or automatic tail tuning. Reopen the command for a
fresh snapshot. The same read-only surface is available through the
`nextdcp.memory` RPC's `get({ sessionID })` method, at the session's Location.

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
  a first state its refusal ends `: send {"working":{"objective":"…"}} or {} for
  compactor generation`.
- Keep only information whose loss would change the next decision, risk an incorrect
  action, or cause substantial rediscovery. Drop completed bookkeeping and cheaply
  recoverable detail; do not copy instructions already supplied by OpenCode/`AGENTS.md`.
  `objective` is one sentence, in English, kept verbatim across cuts unless the user
  changes it or it proves wrong. `replyLanguage` is the user's language when it is
  not English — the reply and `recall` queries are written in it, the state never
  is — and the main model decides it as it decides the objective: carried when
  omitted, filled only when unset, replaced by an edit, cleared by a blank or
  `english`, and read under the objective by the next context and by `ocq state`. `next` holds executable steps at named places, never an
  unanalysed design: an unsettled approach is a `state` item marked `UNVERIFIED`, with
  the check that would settle it as the first `next` step. Reference detail that lives
  in a file (tables, payloads, geometry) is kept as its path, not copied.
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
  second for one lane, is dropped and named like an unproven rule. The tool's schema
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
- `constraints` holds only **new standing user rules** — what must still hold once
  the current task ends. Send each as `{ rule, quote, replaces? }`. `rule` is your
  formulation, one self-contained imperative of at most ~20 words, and the text the
  next context reads. `quote` is required: the user's words that state it, copied
  verbatim from one user message — including human replies to the built-in
  `question` tool — whether that message arrived since the last cut or was
  archived with an earlier checkpoint. The quote is a locator: the plugin resolves
  it to the exact span of the matching message — tolerating whitespace and
  typography drift (case, character width, quote marks, dashes, punctuation, the
  optional points of Arabic, Hebrew and Syriac, and spacing in a script written
  without spaces), and as a last resort locating its words inside the user's
  sentence — and keeps the user's text (the whole sentence on a loose match),
  pinned to that message, as the rule's proof: stored, shown by `ocq state`, never
  rendered. A quote holding no letter or digit locates nothing. A rule that gathers nothing and whose quote is missing or fails is
  proven by its **own words** where the user wrote them: the rule text goes
  through the same locator, and the user's sentence it is found in becomes the
  proof — only where that sentence agrees with the rule on whether it is negated,
  so opposite words prove nothing. A bare string is a quote alone, and
  the user's pinned words become the rule — the only shape before 0.26.0, still
  read from every older record, and one the tool's schema has admitted again since
  0.40.0: it is for restating a kept rule or sending the user's own words, never a
  rule in the model's own words, which is refused with the shape to resend.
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
  (`already kept across cuts — send only new rules`), the schema's `constraints`
  description and the tool description say it before the call is made: rules
   already kept across cuts need no re-send, and `constraints` is the one list
  omission does not replace — `lists replace; for constraints, omission drops
  none`. Before 0.40.0 the host refused a bare-string re-send outright
  (`Expected object`) and cost a round trip; since 0.40.0 the schema's
  `constraints` item is a union — the `{ rule, quote }` entry first, a bare string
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
  An unknown or surplus ID is dropped and named like an unproven rule; paths, URLs
  and call IDs belong in the archive note.
- The `archive` note is **required**: it is the cut's written conclusions — shown
  with the working state in the next context, search evidence afterwards — not a
  second copy of the working state — a
  `Title: <episode name>` first line (`标题` and either colon read the same), then
  150 words as the target on what you concluded and why, what you ruled out, and
  what is still unsure, with distinctive paths and symbols as search cues. The
  target is not a limit: a note of 300 words or more is told its count in the
  tool's result (`Archive note: 412 words, at least twice the 150-word target …`),
  where you can cut it and re-send in the same step, and nothing is refused. Your reasoning
  is not replayed after the cut, and only its settled tails are searchable —
  labeled, unverified, ranked below evidence — so this is where your conclusions
  live: an edit without a note, or with a title alone, is **not admitted** and
  nothing is staged (`{}` needs none — the compactor writes the note). An untitled
  note takes its opening line as its title. Write the note and every working field
  in English, whatever the user's language — quotes verbatim, a term that is not
  English in backticks; text carried unchanged from the prior state is never
  judged, nor a rule that is its own quote. Drift is never fatal: a main edit is
  refused by name and nothing is staged; a compactor's handoff is repaired once,
  then its note reduced to its episode name and the fields it sent kept and named
  — never a native cut for a label.
- There is **no arbitrary edit-payload cap**, and nothing is ever truncated. The
  entire merged state is measured, and no size under `memory.budget` (default 2k)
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
  `above the 2000 ceiling by ~160: cut at least ~160, more rather than less;
  heaviest: state ~900 (31 items),
  constraints ~700 (16 rules — omitting the kept ones shrinks nothing; gather
  near-duplicates with replaces ("…" ≈ "…"); retire only what the user withdrew,
  quoting their words), archive note ~400` — every section of at least a
  twentieth of the ceiling (~100 tokens at the default), heaviest first, at most
  three, the rules with the levers the main model alone holds — then the repair:
  move the detail, then send the heaviest of `state`, `next`, `lanes` and the
  archive note alone at the size it lands — `send state alone at ~540 tokens or
  less (now ~900), leaving the other fields out — they carry from this edit:
  {"working":{"state":[…]}}`: the overshoot out, then 200 tokens or half the
  overshoot more, whichever is larger, rounded down to tens, for the author's
  count against the tool's; never the rules, since the kept ones shrink nothing.
  A list lands at no less than 100 tokens, the note at no less than its
  200-token target: under that the heavy ones are named to shorten together,
  with the call that sends them and no second count; when even together they
  would leave under 100, or no field is heavy, the repair stays the plain
  re-send of the changed fields, shorter or empty — or send `{}` for compactor
  generation. A refused edit stays the round's base: the next call of the same
  round over the same checkpoint sends only what it shortened — the archive and
  the fields it leaves out carry from the refused edit, and a field it does send
  replaces its list, empty included, which is how the state shrinks. That
  call's result says `Built over the refused edit of this round: the archive and
  the omitted fields carry from it.`, compares its digest against the committed
  state and reports what the refused edit dropped. `{}`, a prompt, the round's
  end or a landed cut ends the base. A refused **re-stage** over a staged edit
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
  its lanes by status (`Lanes: 3 (1 done,
  1 active, 1 pending).`), what it did to the objective and the lanes, a spill
  when one landed, as above, each
  admitted rule, the standing rules it re-sent (`2 standing rules re-sent —
  already kept; send only new rules.`, each wording named, a rewording with the
  way out), the rules a gather replaced (`Replaced: "old", … → "new"`), lanes
  joined by name (`Lanes merged by name: "…" and "…"`) and a rule restored on the
  user's newer words. What it did to the objective and the lanes is
  said once: `Objective reworded — was: "…". Its 2 open lanes were kept.`,
  `Open lanes that left the plan: …` (only a main-authored edit can make that
  happen) and `Marked done without evidence: …`. The state no next step continues
  from is named the same way — `State at the cut: no lane is active while 2 lanes
  remain open.` or `State at the cut: an active lane lists no next step.` — where a
  re-stage fixes it, never as a refusal: a lane that waits on the user has no step
  to list. When the standing
  rules alone run past ~200 tokens it adds a nudge to keep only rules that
  outlive the task and gather near-duplicates, naming up to three pairs it found
  (`"A" ≈ "B"`): a nudge, never a cap — rules are never truncated.

Use the tool as the **only tool call in its step**. A step is staged as a whole: a
built-in file edit or write beside the call is admitted and recorded — by id, name and
the hash of its input — and judged again at the cut, where each must have completed
with the input it had, or the compactor regenerates, naming the step and the call; its
result stays recallable by id after the cut. Any other call beside the checkpoint (a
shell, a read, a still-streaming edit) or an edit that failed leaves the edit unstaged
and the compactor generates: the answer names the call and asks for the checkpoint
again as the only call of a step. Two checkpoint calls in one step stage one — the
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
author wrote it — its distance to the ceiling and the heavy sections its next
author can shorten, by weight alone (`The working state is ~1873 tokens, ~127
under the 2000 ceiling; heaviest: …`; the rules are left out, being no lever to
aim — a retire is the user's act, and a gather needs a pair only a refusal names
— and the cut clause when a generated state stands over the ceiling) — entries dropped at the cut (an unproven
rule or retirement, an unknown reference, an unreadable lane), what the cut did
to the objective and the lanes (`Objective reworded — was: "…"`, open lanes that
left the plan, a lane marked done without evidence) and the lane boundary it left
(`State at the cut: …`, as above — a fact about the cut that stays true), what
was joined instead of admitted (`Re-sent as standing: …`, `Lanes
merged by name: …`), a rule restored on the user's newer words, an objective the
compactor proposed and did not get to write (`Objective kept; the compactor
proposed: "…" — stage an edit if the user changed the goal.`), a
staged edit left unused and replaced by generation, a note reduced to its episode
name. It is stored with the checkpoint and reaches the next model with the
summary, where a warning row never does.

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
and its retirements stand. An edit refused for its size alone is a base the same
way, with nothing staged or over a bare boundary — a step calling
`checkpoint_now` alone lands no bare boundary's cut, so the retry reaches the
base as the next step's only call — until a later call stages an edit over it;
one that stages none, a regenerate or a retry whose step cannot carry the cut,
leaves it whole, and `{}`, a prompt, the round's end or a landed cut ends it.
Only a concurrent duplicate of the same call shares the staging.
A refused edit cannot leak into a later cut. Completion is observed separately
through host outcomes and `/memory`; the tool never waits for the cut that needs
its own step to finish.

## Checkpoint guidance and the overdue safeguard

`checkpoint_now` is the primary path: the model checkpoints at natural pauses.
The plugin only adds short, timely guidance, then a bounded fallback for a model
that neglects it. **Complete-request capacity is checked first on every build**;
nothing below can postpone it.

### Reminders at natural pauses

Work usually alternates between gathering (tool batches, often parallel or in
salvos), thinking, and acting, and most steps say nothing visible. A reminder is
offered mid-round when the latest completed step **paused**:

- it is a successful step of the model's own work that keeps working: it
  followed the model's own previous step rather than a user message, called
  tools, and none of them failed. Visible text and applied edits are not
  required; and
- its own results and any newer input are still unseen only in small amounts
  (at most 5% of the baseline); and
- new conversation since the checkpoint, and since the previous reminder, is
  at least 25% of the baseline, so a checkpoint would free meaningful room.

The gate is deliberately that wide: most steps carry no visible text, and
in a replayed session waiting for stated conclusions held the first reminder to
a median 60k of growth, where any successful step would have given 49k.

A reply to a user message, a steering message, or a pending `question` answer
is not a pause: human input comes first. A finished round is not one either:
if compaction is due when a turn succeeds, it runs before the next message is
admitted, carrying that message as a relevance hint, without spending an extra
full-context step.

The ~100-token notice says how much work has accumulated, names a nearby
overdue safeguard, puts ready edits first (a cut evicts the file contents they
need), and asks the model to checkpoint **only** if the raw outputs won't be
needed again, then continue with its next step; otherwise it just continues.
Preferring a directly authored `archive` + `working` skips a second
generation. Separately, when the complete projected request reaches 85% of
safe capacity, one headroom warning per checkpoint advises avoiding large new
reads and checkpointing at the next pause.

Reminders never queue a cut. They are spaced by real progress, not by hook calls
or time; an identical rebuild/retry replays one the model has not answered yet.
They are request-scoped tail messages, are omitted if they would not fit safe
capacity, and are skipped with `notice: "system"` because a system part would
rewrite the cached prefix of the whole request for an optional suggestion. They
accompany the automatic safeguard only. The thresholds are heuristics, not
measured quality boundaries; reminders state no context-rot limit.

### Fresh evidence keeps working room

Reading files, compacting them immediately, then reading them again is the
waste to avoid. Successful tool results and foreground shell output since the
last **successfully completed turn** therefore raise the live threshold on the
very build that carries them. Each result keeps full credit for 12 assistant
steps, then declines to none by step 28; later reads cannot make older results
young again. The temporary allowance is 1.5× that weighted evidence (room to
read it and work with it), capped so that baseline plus allowance never exceeds
safe input capacity minus fixed request overhead. A successful turn end resets
it, matching next-prompt scheduling; an interruption, failure or steering
message continues the same work and keeps it. It is never persisted and never
trains the baseline. Pasted user text and generated output are not tool evidence.

If fresh evidence brings an already-open gate back within the live threshold,
that gate is cancelled rather than repaid at round end.

### The overdue gate

When the retained conversation exceeds the live threshold mid-round,
compaction pauses for one evaluation step. The model receives one automated
notice — appended as the final conversation message, labeled as automated rather
than a human request (encoded with the provider's user role) — with the
estimate, threshold and share of the model window. It fixes one thing: when the
cut lands, and that the task goes on afterwards.

- **Keep working (default):** the next step still runs with full raw context; the
  cut lands right after it. Any other tool call or plain text means continue.
- **`checkpoint_now`:** author the compact state as the step's sole tool call.
  A valid edit avoids a second generation.

**No speculative compactor summary is generated.** Archiving and any required
generation begin only at the actual host cut. An open gate is a schedule, not an
admitted control: `checkpoint_now` admits and stages supplied edits normally.
A crossing with no live round, a staged revert, or compaction already running
or cooling down does not open a gate. A staged revert or running compaction is
left alone; without a live round, an eligible crossing compacts silently. A
round that ends before its next build repays the consumed crossing as a
next-prompt marker, so the cut lands with the user's next message. A gate
notice
that would itself exceed capacity yields to capacity recovery. Gate, checkpoint
and capacity outcomes are counted per session in plugin storage; deleting the
session removes them.

## Adaptive baseline

The automatic threshold meters the **retained conversation**: current summary,
native recent tail and new durable rows including reasoning — replaying hosts
(GLM) carry it in every later request, and calibration absorbs hosts that strip
it, so counting it never undercounts a replaying host. System
instructions, tool schemas and wrappers belong to the separate capacity check.
The baseline is persisted per main model under the session's actual project ID.

It starts at `min(200000, 50% of the window, safe capacity)`, normally within
150k–300k (75%–150% of the start, never above capacity). Each committed custom
handoff folds the cycle's **routine** growth per assistant step — durable growth
minus returned tool/shell evidence — and its span into half-weight EMAs. The
target is the retained conversation at the cycle's start plus 28 steps of
routine growth, clamped to the bounds; each update moves at most **+50% or −20%**,
except when a changed window forces an immediate clamp. Older unversioned
learning reseeds at the start value.

The default idle path uses the baseline (a successful turn end resets the
evidence allowance). An explicit `budget` keeps its historical meaning: a threshold on **new
durable growth**, without reminders or evidence allowance. `idle` can
independently override or disable next-prompt scheduling. Subagents and
unknown windows do not train the baseline; storage failures report and fall
back to defaults.

Neither 200k, 28 steps nor the step limits are measured quality or cost optima,
and the baseline is a fallback for overdue checkpoints, not a recommended
cadence. Matched workload benchmarks are still needed before making such claims.

## Graduated notes

Deleting a session first graduates its committed episode notes into a
project-lifetime archive (`projects/<projectID>/episodes/P<n>`): notes only,
deduplicated against retained notes by exact text, capped at the 200 most recent.
The plugin's raw session archive is cleared — the note becomes the
fetchable original. A fresh session finds them through `recall` two ways:
`recall id=P12` returns the whole note with stable provenance (source session),
and full-layer queries search the same text alongside live archive evidence.
Relative age appears on search-result labels, never in the paginated original.
A small 30-day recency preference and a positive 0.9 floor keep old notes
ranking by relevance. IDs are never recycled, including after pruning.
Graduated notes never appear in the episode catalog, and
subagent sessions never graduate.

Older unowned `project/*` records are not read, reassigned to a guessed project,
or deleted automatically by 0.14. Project notes and learned budgets now use only
the owning project's namespace; existing session archives are separate.

**Deleting a session is not complete erasure of its summaries.** Committed notes
deliberately survive under that project and can contain sensitive material.
Deletion closes the namespace with a durable tombstone, cancels and drains
in-flight owned session work/writes, graduates notes, then clears raw session storage.
Unload drains work without deleting saved data. Global lifecycle events are
routed by their Location or persisted ownership; missing ownership is not guessed.
This is not secure erasure of the database or its backups.

## Explicit-budget spike hold

This compatibility behavior applies only to an explicit positive `budget`
(new-durable-growth scheduling); the automatic safeguard uses fresh-evidence
room instead and is never postponed by a learned-rate spike or a tool error.

When an explicit-budget crossing in a live round meets both conditions:

- the last ten assistant turns grew at **twice** the model's learned per-turn
  rate, and
- the **complete projected request** still fits the model's context and any
  separate input limit after reserving output and a safety margin,

the round's soft cut is held automatically: no notice and no tool call.
Capacity is rechecked on **every build** before honoring a hold. The hold
expires when the round ends, on completion, failure, interruption, or plugin
reload, writes no deferred idle marker, and is never persisted or inherited.
Until a model has a learned rate, crossings open the gate as usual. An explicit
budget also postpones its soft cut for two minutes after a tool failure.

## Options

All options are optional and go inside the plugin's `options` object. Token
counts are estimates, not provider billing counts: text is estimated at four
characters per token, except Han, kana and hangul characters, which count as
roughly one token each. Where estimates are compared against a model's window,
they are calibrated toward real tokens using the provider's own reported usage
from recent completed requests; without such usage the raw estimate applies.

| Option | Default | Meaning |
|---|---:|---|
| `idle` | adaptive baseline (or explicit `budget`) | After a successful turn at or above this threshold with new durable growth, compact on the **next prompt**, not while idle. Automatic mode compares the retained conversation; a positive number compares new durable growth; `false` disables this path. Subagent sessions are ignored. |
| `budget` | adaptive retained-conversation safeguard | Default: the overdue-checkpoint safeguard plus pause reminders and fresh-evidence room. An explicit positive number instead sets a mid-round **new durable growth** threshold (no reminders or evidence room); `false` disables soft gates and reminders, not capacity safety. See [Checkpoint guidance](#checkpoint-guidance-and-the-overdue-safeguard). |
| `notice` | `tail` | Placement of gate notices: `tail` appends a request-scoped final message (no cached-prefix churn); `system` uses a system part for providers that drop trailing messages and disables optional reminders. The working state carried over a native cut always rides the tail. |
| `memory.budget` | `2000` | Ceiling for the complete rendered working state, including headings, the last cut's conclusions, references and the spill pointer. A main-authored edit above it spills its longest state items to the session's spill file when that lands it under, and otherwise is not admitted; the refusal names the overshoot and its heaviest sections — at most three, each with the lever its author holds; under it the edit commits whole at any size, its size stated in the tool result as a fact and never a finding, without regeneration; past three quarters of the ceiling every size named to the model carries the headroom, and the cut's note names the heaviest sections the author can shorten, by weight — the rules apart, their levers being a refusal's. Compactor generation aims about 1000 or less and can use one repair attempt; constraints are never truncated. |
| `debug` | `false` | Include debug diagnostics in the server log. Archive, inheritance and native-fallback warnings are logged regardless, and so is a failed step that leaves scheduled work undone — a staged cut not applied, a crossing not repaid, a deferred compaction not resumed, a continuation notice not delivered. Each says what is undone and what the next build or prompt does instead; a deleted session's cancelled work is not reported. |

If the model's window is unavailable, the plugin does not guess it: the
auto soft trigger and plugin capacity checks are skipped. Explicit soft thresholds
still work; nextdcp does not disable native host overflow recovery. A separate model must
advertise enough safe input capacity. `idle: false` and `budget: false` do not
disable manual compaction or the complete-request capacity check for known windows.

## How it works

Compaction is the single elision boundary: the conversation runs raw through
the round, and only the compaction summary replaces it. Original rows and tool
calls are saved in OpenCode's plugin storage before the summary replaces them,
so omitted details return through `recall`.

A fresh validated `checkpoint_now` edit supplies the replacement state and
archive note directly: **zero compaction-generation requests**. Automatic cuts,
`checkpoint_now({})`, and stale-edit fallback use the compactor: one prompt serves
every cut, and when a structured prior state is supplied it may return only the
changed fields, validated as the merged whole. **At most two generation attempts
are shared across generation, repair and selected-model fallback.**
Every retry carries its failure; a repeated hook reuses an already committed
checkpoint rather than generating again. Only the current objective, its lanes,
standing rules (each its formulation; the user's words behind it are kept as proof, never shown),
relevant verified state, unfinished work, at most three evidence references, and
the last cut's written conclusions are kept visible. Completed work is archived,
not appended to the handoff. The objective is the main model's: a compactor
handoff never rewrites a standing one, and what it proposed instead rides into
the cut's note. An
unproven constraint or retirement, or an unknown reference, is dropped and disclosed — by a
warning and in the summary's `Last cut:` note — rather than failing an otherwise valid handoff. The two warnings are said once, by the handoff that stands, for every attempt. One loss spends the repair: a proposed rule that **no user message proves and no standing rule repeats** is a user instruction on its way out, so the first attempt is sent back once — by the generator that proposed it, so the main model is not called in — to prove each rule from the user's words or leave it out. A re-send or a refused gather loses nothing and does not. One case raises no warning: an
entry quoting the user's message being admitted as the cut runs is dropped and
named in the note as waiting for that message, which reaches the next model by
itself; the next cut holds it as a row and can prove it. Inline generation already sees
the checkpoint and user text, so its prompt does
not repeat the prior state or a directory of user-message snippets. A stateless
compaction model still receives the complete prior state and readable new cut.
The validator resolves retirement quotes to user IDs without asking the model to
copy those IDs, pinning each quote to its exact source span. A native fallback's separately protected constraints are supplied
when its textual summary may have omitted them. A stateless compaction model
receives the standing rules' texts alone, never their proofs, and may neither
restate nor gather them.
No topic classifier, observer model, embedding service, or merge request runs.
Recall returns readable transcripts, with complete originals returned in one call
up to 30,000 characters and larger originals available through
pages of at most 6,000 characters. Everything recall returns stays live for the
rest of the episode. Images, PDFs, and attachments return as native files on the
page containing their attachment label, not as JSON or base64 text. Inline text
attachments are decoded and searchable. The selected model must support the
attachment's media type; URI-only files must still exist.

Keyword search covers archived notes, transcript passages, and originals of elided
tool data. Results return up to four focused, deduplicated excerpts per page,
with fetchable IDs/pages; a sufficient excerpt needs no follow-up fetch. At most
40 ranked hits are exposed per query. Lightweight BM25 favors compact query
coverage, whole/quoted phrases and exact structured identifiers (paths, symbols,
error codes), without silently dropping broader lexical matches. Quoting is a
ranking preference, not a mandatory-match filter, and an identifier counts for
more the fewer archived pages hold it. Copies of one near-identical output (a
status line returned by hundreds of calls) are one hit whose `also` addresses
fetch every copy. A first results page also says where the exact query
identifiers its hits do not hold are archived — in tool output, in the
conversation, in model thinking, in an archive note, or lower in this same
result — each as a
fetchable address with a short excerpt, and names one that is on no archived
page; a bare number names nothing specific and is never pointed at. Digits a
query gives only inside a longer identifier (the `7` of `gamma-7`) weigh
nothing on a page holding no query identifier whole: matched alone, they are
another identifier's digits, a count or a date.
If the relevant episode is known, add a query-only scope, for example
`recall({ query: "requestCompact", episode: "E16", layer: "tools" })`.
This searches only that active episode's evidence; it never silently widens a
miss to other episodes, off-chain originals or project graduated notes.
Archive-note matches — the author's written conclusions — rank at every layer as
labeled summaries and point to `catalog E<n> page N`,
whose fetch returns that note, not a different transcript. The latest note is not
indexed: it already rides with the summary, so a hit on it would only point back
at context in view. Words crossing page boundaries remain
searchable, including common CJK substrings. Rendered opaque addresses use full
IDs; unambiguous input prefixes are still accepted. Searchable tool/row originals
outside the active checkpoint chain are labeled as such (for example after a
revert), not silently presented as current-branch evidence. The rows a staged
cut keeps live beside its summary belong to the next episode, which does not
exist until the next cut: their tool outputs are searchable meanwhile and are
not labeled off-chain, while their dialogue becomes searchable only once that
cut owns it — until then it rides live in the context. A query's `layer`
selects the depth: `conversation` (default), `tools`, `thinking` (tails alone),
or `full` (everything). Provider metadata is never rendered. Past model reasoning
is fetched whole with `recall({ id: "E16", layer: "thinking" })`, which returns only
each step's reasoning, labeled by the tool calls it precedes and marked as past
reasoning, not evidence of results. Search ranks only each step's settled tail
(its last ~1,000 tokens), from those same bytes, so a thinking hit's address
fetches the page it ranks; such hits are labeled `(model thinking, unverified;
not evidence of results)`, rank below equal evidence at every depth, and never
merge with the evidence they reason about. OpenCode still controls the compaction cut. A working
state replaces the whole cut, so it sets `metadata.keepID: null` and OpenCode
keeps no verbatim recent tail beside it (the host tail walks back to the latest
user message regardless of `compaction.keep.tokens` and would duplicate the
state). A staged checkpoint applied at its call-time boundary instead keeps any
newer work live beside the summary: the cut archives it and names it as `kept`
on its pending and its record, and the next episode opens with it. A staged
cut from before 0.35.3 archived no tail, so the episode after it declares a
recall gap. Native fallbacks keep OpenCode's tail.

Ending a successful turn counts the final retained assistant reply, reasoning
and tool data,
then only records that soft-threshold compaction is due;
it does not generate a summary. If you send another prompt, compaction runs
before that message is admitted, leaving the new request verbatim after the
checkpoint. The queued message's text is passed to the working-state model as a
labeled relevance hint — evidence for what stays live, never instructions. It
is not a user row, so it can neither add nor retire a constraint: both need a
quote that resolves to a real user row or a completed `question` answer. Merely
reopening the session does nothing. The marker survives reloads and only
applies to the same conversation boundary, not a staged revert, changed branch
or subagent. Manual compaction is unchanged.

This avoids paying for a summary of a conversation you never resume. The
tradeoff is a pause when you resume and possibly a colder provider prompt cache;
the eventual summary is not guaranteed to have the same cache discount as one
generated immediately.

The separate capacity check measures the **complete hook request projection** on
every eligible build, reserves explicit requested output (or the model's output limit), honors a
separate input ceiling, and keeps a 1,024-token estimation margin. It bypasses
soft gates and holds when new growth can be compacted. Compaction cannot solve a
request dominated by fixed instructions/tool schemas; the estimate is not an
exact tokenizer, and later hooks/transport changes can affect the final request.
OpenCode's native overflow recovery remains the backstop when enabled. A
per-session compaction guard clears on completion, failure, rejected
admission, a later successful execution with no compaction running, or after
three minutes. After a failed compaction, the plugin waits three minutes before
requesting another. Model-window lookups are cached per provider and model.
Deleting a session graduates its episode notes into the project archive (see
[Graduated notes](#graduated-notes)) and removes its archived data and gate
counters. A durable tombstone keeps session writes closed while raw cleanup is
pending. Failed clears remain journaled and retry on startup/reconnect and after
failures, with capped backoff independent of the event stream; one failing
session does not prevent other pending cleanups. Failures warn even without
debug logging. Only a successful clear marks cleanup complete, and its tombstone
remains to prevent stale instances from recreating the archive.

Forks copy their inherited checkpoint chain and original rows/tool calls
into independent storage. Copied checkpoint IDs are matched against the
parent's history at the fork boundary. Historical boundaries are reconstructed
from ordered archive cuts, a staged cut's kept tail following its span, when
the parent has compacted or reverted since.
Episode IDs stay stable; new IDs cannot
collide with inherited ones. Import uses the awaited current-host fork hook,
after host rows are copied and before the fork returns, with a retry on
first use, and survives parent deletion once complete. Ordinary subagents do
not inherit archives. A parent archive already lost before import cannot be
reconstructed by the plugin.

Writes are serialized by durable key in-process across host contexts and hot reloads,
including episode counters, original tool calls, and fork imports.

Compactions archive only the new cut and its completed parent checkpoint, not
all prior history again. Fork imports are one-time copies; archive storage still
grows with the original history retained.

Archived conversation rows and complete tool data may contain sensitive
information. They are stored in the OpenCode database, so protect its access
and backups accordingly.

## Limitations

- Require `compaction.background: false` (OpenCode's default is `true`).
  Unsupported background preparation is refused with an explicit warning; a
  later native checkpoint adopted without an archived cut discloses a recall gap.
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
- The memory budget is checked against the entire rendered state. A main edit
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
- Enabling the plugin after history was already compacted cannot restore raw
  data that it never archived. Summaries remain lossy; recall must be used for
  omitted details. Lower token usage does not by itself guarantee lower total
  cost or better task accuracy.

From a source checkout, run `npm test` with Node.js 22.18+ (native TypeScript
type stripping); nothing is built first. `npm run typecheck` checks `src/`
under `strict` mode.
