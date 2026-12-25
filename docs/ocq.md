# ocq — reading the session database

Reference for nextdcp; the overview is in the [README](../README.md).

## ocq — reading the session database

`ocq` is a strictly read-only inspector for the OpenCode session database that
ships with nextdcp. It complements the curated recall archive with raw
facts straight from the live database: which sessions exist, what each message
cost in estimated tokens, and exactly what a message stored. The database is
opened with `node:sqlite` in read-only mode and no code path writes, creates,
or moves anything.

An `install:local` release puts `ocq` on `PATH` as described in [installation.md](installation.md). A GitHub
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
ocq calls     [session|all] [--name a,b] [--status completed,error,running] [--build a,b] [--grep TEXT] [--seq A[:B]] [--limit N | --all] [--json | --lines]
ocq hits      [session|all] --find TEXT [--find TEXT] [--in user,text,reasoning] [--around N] [--count] [--seq A[:B]] [--limit N | --all] [--json | --lines]
ocq show      [session] [seq] [--part N] [--max-chars N] [--json]
ocq cuts      [session|all] [--author main,compactor,legacy,native,unknown] [--seq A[:B]] [--unread] [--limit N | --all] [--json]
ocq state     [session|all] [--limit N | --all] [--json]
ocq health    [--all] [--json]
ocq census    [--limit N | --all] [--json]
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
JSON) and `--seq`. The duration, MS, is a call's birth to its end, split
into GEN (birth to the moment the tool started: the model's generation)
and EXEC (the tool's own run), all read from the record the host keeps
beside the call — so MS is not a tool's speed, and a slow MS with a short
EXEC is time spent before the tool. A call still going is timed to the
present, so its MS and EXEC grow as long as it runs. A call the record
does not time prints `-` for all three (`null` in `--json`): a row of the
older inline era, which keeps no record, and a call whose tool never
started — one that failed on its arguments, or is not yet running — whose
wait was the step's, not a tool's.
A name matches whole and as typed, also where the database
stores it JSON-escaped (a quote or backslash in it). `calls all` sweeps every
session's the same way, newest
first, with `SESSION` first and a `session` field in `--json`, which makes
a question about one tool across the whole database one line — `ocq calls
all --name checkpoint_now --json` — for about two seconds over a 5 GB
database (`--seq` numbers one session's rows, so it is refused there).
In `--json` each call also names the model of the message that made it
(`model`), so a question can be split per model. `--json` prints the
rows as one array whatever their count; `--lines` prints the same rows
one compact object to a line, for a reader that takes a big export as
it comes (`--lines` wins when both are passed). Either is written as
it is read, a row at a time, so `ocq calls all --all` over the whole
database needs no more memory than a bounded one, and every row comes
from one snapshot of the store. `--build a,b` keeps the calls laid to one
nextdcp build, by the rule `ocq health` lays a call to a build: the
build that wrote the plugin's latest cut at or before it anywhere in
the store — `pre-0.35` where an older build left no version, `none`
before the first — so the label is what the store's cuts evidence at
the call's time, never a claim that the build ran it; a call that
staged state takes the build of the plugin's cut that answers it. The
table then carries `BUILD` after `NAME`, and `--json` and `--lines` a
`build` field. A build the store's cuts never name is refused, naming
those that exist. The rule reads the store's cuts, and its checkpoint
calls too unless `--name` admits none — about five seconds over a 5 GB
database, where the same call without `--build` takes two and a half —
and narrows before `--limit` cuts, so `ocq calls all --build 0.45.1
--limit 5` reports the build's count, not the store's.
`show <session> <seq> --part N` then prints one call's
full input and output. `show` prints a message as labeled blocks (text,
reasoning, tool input/output, compaction summary, the `subagents (N)` and
`background (N)` lists the host stores on a checkpoint row under its
`experimental.compaction_jobs` flag — one entry to a line, in the host's own
line formats — and recent transcript) with `--max-chars` clipping, so raise it
to read a long list whole, or a single part with `--part N`; `--json` returns
the message's stored JSON with its parts attached — the shape the host hands
the plugin. `--db PATH` inspects another database.

`ocq hits` finds where phrases occur in the text a session holds — a user
message's, an assistant's text parts and their reasoning, over both storage
eras — or, with `all`, in every session's, newest first: `ocq hits all
--find "my fault" --count` answers in about four seconds over a 5 GB
database, and longer only for a word that occurs millions of times (`the`
alone: five). One phrase per `--find`, repeated as `grep` takes `-e`, since a
phrase may hold commas. A phrase is read without regard to case, its
characters literally, and a run of whitespace in it matches any run of
whitespace, so it finds itself across a line break; two phrases that differ
in case or whitespace alone are one. A row is one phrase in
one part: `IN` is the kind it sits in (`--in user,text,reasoning` keeps the
kinds named), `MATCHES` the times it occurs there, and `CONTEXT` the text
around its first occurrence, each occurrence inside it between `»` and `«`,
cut at each end for length and marked `…` where cut (`--around N` sets how
many characters are kept each side; 60); `ORD` is `-` for a user message.
Every row is read in one pass and matched in memory, since sorting the
parts in SQL would copy their whole text out first. A session forked from
another repeats that session's rows, so a repeated row is listed once.
`--count` gives, per phrase, the rows holding it by kind, the rows and the
occurrences, instead of the rows themselves, and takes no `--limit`. A table
prints a control character stored in text — an escape sequence, a NUL — as a
space, never as itself; `--json` keeps it, escaped.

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
outcome as a share, one line per upgrade from one build to the next,
the calls that refused, failed or staged no edit by class and build,
every reason the calls name with its count per build, then the cuts by
author. A staged call's outcome is read from the
rows after it: `CUT` (a compaction landed before a later call staged
again), `NATIVE` (the host compacted on its own, reading no staged state),
`SUPERSEDED` (a later call staged first) or `OPEN` (nothing followed); a
call that staged nothing is `SIZE`, `REFUSED`, `PENDING`, `FAILED` or
`UNKNOWN`, and the nine partition a build's calls. A call carries no
build of its own: it is laid to the one that wrote the plugin's latest
cut at or before it anywhere in the store — `pre-0.35` where an older
build left no version — else `none`; a staged call takes the build of
the cut that answers it, its own work. `upgrades` then spans each
build's last cut to its successor's first with the calls made in that
stretch, laid to the older build above — though the newer may have made
them, the upgrade having fallen somewhere inside it. The newest six
builds are shown, the rest as `older`, unless `--all`. Rows a forked
session repeats are folded, so a count is of the calls made, not the
copies; `--limit` is refused, since every row is counted. `refusals by
class and build` is the table to read first: every call that refused,
failed or staged no edit — a staged call carrying `Edit not staged:`
included — counts once, under the first class its reason matches:
`host schema` and `host input` (the host turned the call back before the
plugin ran: invalid arguments, an input it could not parse or that was
cut short), `not reached` (a send lost on the way), `beside` (the step
could not carry a cut: another tool or a second checkpoint call in it, a
step missing from or duplicated in the transcript), `no archive`,
`edit schema`, `staged stands`, `guard`, or `other`, by the head of its
reason. A column sums to that build's refused, failed and edit-not-staged
calls; size and pending calls keep to their own columns. The reasons
table then names each: `note: state above target` (builds before 0.43.0), a refusal's head, a
failed call's error type and the fields an invalid-argument error names, or what
a dropped entry was dropped for — each reason once per call.

`ocq census` counts the same plugin's two tools — `checkpoint_now` and
`recall` — day by day over the `--limit` days ending today (default 14;
`--all`, from the first day with a call), each day the process's own (`TZ=UTC`
gives UTC) and a silent day a zero row. A checkpoint call is counted as
`health` counts it — a staged call by how it ended, one that staged nothing by
its class — beside the day's completed cuts by author. A recall call is
counted once it is over, by what its result is: `FETCH` or `SEARCH` for what
fit, `TRUNC` for a read or a search cut for size, `MISS` for an answer that
nothing matched, `REFUSED` for one about the input, `ERROR` for a failure —
beside the tool's own time over the day's searches (`P50`/`P90 MS`, a cut
search too) and the result characters (`OUT`). `WHY` lists what the calls of
the days shown blamed: a checkpoint call's reasons as `health` reads them, a
recall refusal or failure by the head of what it answered. Where `health`
answers *which build*, `census` answers *which day*: it is the view for
whether a change moved a number — fewer `SIZE` calls, faster searches, fewer
refusals — read before the change and after it.

`--limit` (default 30; 1 for a session's `state`; 14 days for `census`) keeps
the rows nearest the
present: the first N of a listing ranked newest or largest first (`sessions`,
`calls all`, `hits all`, `cuts all`, `state all`), and the latest N of one
read oldest first (`messages`, a session's `calls`, a session's `hits`, a
session's cuts, a session's `state`), up to the end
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
