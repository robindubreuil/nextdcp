# nextdcp

nextdcp is a context-management plugin for OpenCode V2 (**v2.3.2+**). At each
compaction cut it replaces the conversation with a small task-focused working
state — objective, lanes, standing rules, verified state, unfinished work — and
archives everything the cut elided, so the model brings omitted details back on
demand with `recall`. The model can author a cut itself with `checkpoint_now`.
Around those two tools sit timely checkpoint reminders, an adaptive
overdue-checkpoint safeguard, read-only `/memory` accounting and project-lifetime
graduated notes. An optional **work method** — on for new conversations, toggled
with `/method` — has a rough prompt reach a finished result: understand, ask what
only the user can settle, research and plan, finish verified.

The host supplies `@opencode/plugin`; the declared peer range is `>=2.3.2 <3`.
`@opentui/core` (`>=0.8.4 <1`), an optional peer, draws the `/memory` viewer.
There are no additional runtime dependencies. The package ships as TypeScript
sources that the host loads directly; nothing is built. Node 22.18+ is needed for
the `ocq` command-line inspector and for the scripts in a source checkout.

## Why it helps

A native compaction summary is lossy, and the next context inherits its wording
rather than the task's state. nextdcp changes that in five ways:

- **Nothing elided is lost.** Original rows and tool calls are archived in
  OpenCode's plugin storage before the summary replaces them, and `recall` brings
  them back: transcripts, tool originals and past model reasoning, searchable by
  keyword or fetched by episode.
- **The state is the task's.** The main model writes the working state directly,
  with zero compaction-generation requests, keeping only what would change the
  next decision, risk an incorrect action or cause substantial rediscovery.
  Standing user rules are admitted only with a verbatim user quote behind them
  and survive cuts.
- **Cuts land on time.** Reminders at natural pauses, an adaptive overdue
  safeguard and a complete-request capacity check bound the conversation; fresh
  tool evidence keeps room to work with it before a cut.
- **Memory stays accountable.** `/memory` shows what the context holds and why
  the last scheduling decision was made. Deleting a session graduates its
  episode notes into a project-lifetime archive that a fresh session can recall.
- **A rough prompt still reaches a finished result.** The work method has the
  model judge the request first: look at what it touches, ask up to three
  questions only the user can settle (asking nothing is normal), challenge a
  worse way once, research before planning and verify before claiming done. It
  is guidance — your explicit instructions override it — that steps aside for a
  question or a small fix, never reaches a subagent, and turns off with `/method`.

## How it works

Compaction is the single elision boundary: the conversation runs raw through
the round, and only the compaction summary replaces it. Original rows and tool
calls are saved in OpenCode's plugin storage before the summary replaces them,
so omitted details return through `recall`.

- **Who writes the cut.** A fresh validated `checkpoint_now` edit supplies the
  replacement state and archive note directly: **zero compaction-generation
  requests**. Automatic cuts, `checkpoint_now({})`, and stale-edit fallback use
  the compactor, with **at most two generation attempts** shared across
  generation, repair and selected-model fallback.
- **What stays visible.** Only the current objective, its lanes, standing rules,
  relevant verified state, unfinished work, at most three evidence references,
  and the last cut's written conclusions. Completed work is archived, not
  appended to the handoff.
- **What was in flight.** With OpenCode's `experimental.compaction_jobs` flag on
  (recommended; see [Install](#install)), the host itself lists after each cut
  the subagent sessions and background jobs still running — read from the
  checkpoint row, not from the working state — and a step that waits on one
  names its id and what its result decides. Results arrive as
  `<background-result>` messages, with or without the plugin.
- **When a cut lands.** Complete-request capacity is checked first on every
  build. Otherwise a turn ending at or above the threshold only records that
  compaction is due; it runs before the next message is admitted, and that
  message's text reaches the working-state model as a labeled relevance hint,
  never instructions. Mid-round, reminders at natural pauses and the overdue
  safeguard decide.
- **What `recall` searches.** No topic classifier, observer model, embedding
  service, or merge request runs. A lightweight BM25 ranks archived notes,
  transcript passages and elided tool data (at most 40 hits per query, up to
  ten excerpts per page — the first two whole, the rest a window around the
  match; each ID fetches its whole page); a query's `layer` selects the depth,
  and originals
  return in pages of at most 6,000 characters — complete in one call up to
  30,000, and an episode longer than that as an overview: its archive note and
  a page map, from which a page, or a range of up to five pages, is fetched in
  one call or a query narrowed. A capped search — more than 40 matches — ends
  its first page with a map of its matches by episode, each line saying whether
  the same query scoped to that episode comes back whole. A session's
  corpus is built from its archive once and kept in memory, sized to the
  machine's memory: on the largest real archive (197 million characters) the
  first query takes about 8 seconds and later ones under a second at the
  default depth, and a write costs the next query only what it changed.
- **The work method.** One session instruction entry (`nextdcp.method`),
  written at a new conversation's first prompt and removed or put again by
  `/method`; nothing is enforced by code. Its first step carries one
  request-scoped notice asking for the judgment, and no step after that.
- **Sessions.** A working state replaces the whole cut, so OpenCode keeps no
  verbatim recent tail beside it. Forks copy their inherited checkpoint chain
  into independent storage; ordinary subagents do not inherit archives.
  Deleting a session graduates its episode notes into the project archive.

The full account — generation and repair, recall ranking, scheduling, forks,
cleanup and what is stored where — is in [docs/internals.md](docs/internals.md).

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
  "experimental": { "compaction_jobs": true },
  "plugins": ["github:robindubreuil/nextdcp#semver:>=0.27.0"]
}
```

An entry may also be `{ "package": "<spec>", "options": {} }`. If nextdcp is
already configured, for example as a local release, change that entry's package
to the spec instead of adding a second one.

**`compaction.background: false` is required.** Current OpenCode enables background
compaction by default; its held-summary path does not provide the durable cut this
plugin needs. The obsolete `experimental.background_compaction` key is not a substitute.

**`experimental.compaction_jobs: true` is recommended.** It lets the host carry
what was in flight across a cut (see **What was in flight** above); without it a
step's named id is all that carries. The flag exists since OpenCode 2.4.2 and is
read as described here in 2.6.7; release builds have it off, so it is set here or
with `OPENCODE_FLAGS=compaction_jobs`. Set the whole `experimental` object in one
place: a project `opencode.json` holding an `experimental` key replaces the
global one, key for key, so a flag set only globally is off in that project.

Add the working rules in `examples/AGENTS.md` to your global
`~/.config/opencode/AGENTS.md` or a project's `AGENTS.md`: they have the model
state conclusions visibly at decision points, apply ready edits before a
checkpoint, and say when to query the thinking layer.

Installing from a source checkout, what to do when the plugin did not load, and
publishing a release are in [docs/installation.md](docs/installation.md).

## First use

| Surface | What it is |
|---|---|
| `recall` | Tool. Brings back what cuts elided — by `id` (episode, tool call, row, graduated note or the catalog) or by keyword `query`, optionally scoped to one `episode` and a `layer`. |
| `checkpoint_now` | Tool. Stages a cut: a working state replaces the conversation, authored by the main model or written by the compactor. |
| `/memory` (**Show memory status**) | Command. Read-only snapshot of the context, the threshold, the last provider usage and the last scheduling decision. |
| `/compact-model` (**Select compaction model**) | Command. Per-session policy for the model that generates a cut. |
| `/method` (**Toggle work method**) | Command. Turns the work method on or off for the session on screen. On by default for a new conversation; off for existing conversations and subagents. |
| `ocq` | Command-line inspector. A strictly read-only view of the OpenCode session database: `ocq hits` finds where a phrase occurs in any session's text, and `ocq health` and `ocq census` count the plugin's own calls by build and by day: [docs/ocq.md](docs/ocq.md). |
| `nextdcp.memory` RPC | `get({ sessionID })` returns the same read-only status as `/memory` for a local API client. |
| `nextdcp.method` RPC | `toggle({ sessionID })` flips the session's work method and returns `{ enabled }`; a subagent session is refused with a reason. |

### Your first checkpoint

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

Send only the changed fields: omitted fields carry forward, and a changed list
replaces the old list rather than appending to it — kept rules excepted: new
ones go under `addRules`, carried ones need no re-send. Every field, and how
rules and `lanes` are admitted, is in
[docs/checkpoints.md](docs/checkpoints.md).

To read what a cut archived, `recall({ id: "E16", layer: "thinking" })` fetches
one episode's past reasoning and `recall({ query: "requestCompact", episode:
"E16", layer: "tools" })` keyword-searches its tool evidence.

## Options

All options are optional and go inside the plugin's `options` object. Token
counts are estimates, calibrated toward real tokens with the provider's own
reported usage when compared against a model's window.

| Option | Default | Meaning |
|---|---:|---|
| `idle` | adaptive baseline (or explicit `budget`) | After a successful turn at or above this threshold with new durable growth, compact on the **next prompt**, not while idle. `false` disables this path. Subagent sessions are ignored. |
| `budget` | adaptive retained-conversation safeguard | Default: the overdue-checkpoint safeguard plus pause reminders and fresh-evidence room. An explicit positive number instead sets a mid-round **new durable growth** threshold (no reminders or evidence room); `false` disables soft gates and reminders, not capacity safety. |
| `notice` | `tail` | Placement of gate notices: `tail` appends a request-scoped final message; `system` uses a system part for providers that drop trailing messages and disables optional reminders. |
| `method` | `true` | The work method for new conversations: one session instruction entry, judged once at a conversation's first prompt. `false` leaves new conversations without it. The option arms new conversations alone — an existing conversation or a subagent is left as it is — and `/method` works whatever the option says. |
| `memory.budget` | `2000` | One ceiling for the two documents a cut leaves in the context, each on its own: the working state the model writes — headings, references and the spill pointer included — and the archive note, the last cut's conclusions; the kept rules are counted apart and kept whole. Constraints are never truncated. |
| `debug` | `false` | Include debug diagnostics in the server log. Warnings are logged regardless. |
| `indexCache` | a 32nd of the machine's memory in characters, 160 million at least | How much document text the search corpora of all sessions hold together in memory, a container's limit counting where it is lower. Past it the least recently used session's corpus is rebuilt at its next query, with one warning in the log; the corpus a query is using never leaves. |

The options in full are in [docs/options.md](docs/options.md), and the automatic
threshold in [docs/safeguard.md](docs/safeguard.md#adaptive-baseline).

## Limitations

The full list is in [docs/limitations.md](docs/limitations.md). What shapes
everyday use:

- `compaction.background: false` is required; unsupported background preparation
  is refused with an explicit warning.
- Constraints are never truncated to make the memory budget pass. When
  generation is required the plugin gets at most two attempts; native
  compaction takes over only when no valid handoff was produced.
- Validation proves a standing rule's source, not its wording, and cannot prove
  semantic completeness or that a retirement is justified.
- Lanes are a snapshot at the last cut, not a live plan: between cuts the
  conversation is the truth, and `done` is its author's claim.
- The first `recall` query after a process start builds the session's corpus:
  about 8 seconds on the largest real archive (197 million characters), which
  then takes about 330 MB of memory while it is kept and about 10 MB more
  while it is built. Later queries answer from it in under a second at the
  default depth. Sessions' corpora are kept together up to a 32nd of the
  machine's memory in characters (`indexCache` replaces that): past it a
  session's corpus is rebuilt at its next query, with a warning in the log.
- **Deleting a session is not complete erasure of its summaries.** Committed
  notes deliberately survive under that project and can contain sensitive
  material.
- Summaries remain lossy; recall must be used for omitted details. Lower token
  usage does not by itself guarantee lower total cost or better task accuracy.

## Development

From a source checkout, run `npm test` with Node.js 22.18+ (native TypeScript
type stripping); nothing is built first. `npm run typecheck` checks `src/`
under `strict` mode. A green `npm test` prints no `[nextdcp]` line: its script
loads `test/support/quiet.mjs`, which holds the plugin's warnings back in each
process and prints them at exit, in one block, only when that process failed —
so on a red run the warnings of the passing files are not shown. Its script
also passes `--disable-warning=ExperimentalWarning`, because the memory view
imports `@opentui/core`, which loads FFI. Run one file directly
(`node --test test/runtime.test.mjs`) to see its warnings.

## Reference

| Page | Covers |
|---|---|
| [docs/installation.md](docs/installation.md) | Source-checkout releases, `ocq` on `PATH`, when the plugin did not load, publishing a release |
| [docs/checkpoints.md](docs/checkpoints.md) | `checkpoint_now` in full: both paths, every state field, how rules and lanes are admitted, staged cuts |
| [docs/safeguard.md](docs/safeguard.md) | Reminders at natural pauses, fresh-evidence room, the overdue gate, the adaptive baseline, the explicit-budget spike hold |
| [docs/options.md](docs/options.md) | Every option and token estimation |
| [docs/models.md](docs/models.md) | `/compact-model` and the thinking variants |
| [docs/memory-status.md](docs/memory-status.md) | `/memory` and the `nextdcp.memory` RPC |
| [docs/ocq.md](docs/ocq.md) | The `ocq` command-line inspector |
| [docs/graduated-notes.md](docs/graduated-notes.md) | Project-lifetime notes that survive session deletion |
| [docs/internals.md](docs/internals.md) | How it works, in full |
| [DESIGN.md](DESIGN.md#the-work-method) | The work method: its carrier, arming, `/method`, the text part by part and what it must not do |
| [docs/limitations.md](docs/limitations.md) | Limitations |
