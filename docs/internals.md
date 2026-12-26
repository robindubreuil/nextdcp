# How it works

Reference for nextdcp; the overview is in the [README](../README.md).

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
pages of at most 6,000 characters. An episode longer than that is not answered
with its head but with an overview: its archive note, then a page map — one
line per page naming the blocks that open there and the first line starting on
it — from which a page, or a range of pages (`page 3-7`, up to five in one
call), is fetched or a query narrowed. Everything recall
returns stays live for the rest of the episode. Images, PDFs, and attachments
return as native files on the page containing their attachment label, not as
JSON or base64 text. Inline text attachments are decoded and searchable. The
selected model must support the attachment's media type; URI-only files must
still exist.

Keyword search covers archived notes, transcript passages, and originals of elided
tool data. Results return up to ten focused, deduplicated excerpts per page,
with fetchable IDs/pages; a sufficient excerpt needs no follow-up fetch. A
line's width follows its rank: the first two carry the whole excerpt, the next
four and the rest a window around the match that always holds it whole, and a
line's ID fetches its whole page. At most 40 ranked hits are exposed per query.
Lightweight BM25 favors compact query
coverage, whole/quoted phrases and exact structured identifiers (paths, symbols,
error codes), without silently dropping broader lexical matches. Quoting is a
ranking preference, not a mandatory-match filter, and an identifier counts for
more the fewer archived pages hold it. Copies of one near-identical output (a
status line returned by hundreds of calls) are one hit whose `also` addresses
fetch every copy. A capped unscoped first page — strictly more than 40 matches —
ends with an episode map: the episodes at their first appearance in the unbounded
ranking, each line the catalog's own with its count and whether the same query
scoped to it comes back whole, then the hits in unlisted episodes and those
outside every episode. A first results page also says where the exact query
identifiers its lines do not show are archived — in tool output, in the
conversation, in model thinking, in an archive note, or lower in this same
result — each as a
fetchable address with a short excerpt, and names one that is on no archived
page; a bare number names nothing specific and is never pointed at. Digits a
query gives only inside a longer identifier (the `7` of `gamma-7`) weigh
nothing on a page holding no query identifier whole: matched alone, they are
another identifier's digits, a count or a date.

The archive is not scanned per query. The first query builds a session's
**corpus** — every searchable document, rendered once — and keeps it in
process memory; later queries rank it directly. On the largest real archive,
197 million characters in 35,621 documents, a build takes 6.5 seconds and a
later query 0.7 seconds at the default depth and 1.4 seconds at `full`. The
corpus retains about 330 MB of heap (1.7 bytes a character), and its build
peaks only about 10 MB above that because it streams: rows are read a page
at a time, an episode is rendered from the rows at hand once every row it
lists has been read, and each row is dropped as soon as no episode still
waits for it. Corpora are kept together up to
a 32nd of the memory the process may fill (the machine's total, or the lower
limit of the container it runs in), counted in characters of document text
and never under 160 million; the `indexCache` option replaces that figure.
Past it the least recently used corpus leaves, never the one a query is
using, which is kept whatever its size. A session that finds its corpus gone
rebuilds it at its next query and is told why once, in the log. Builds run
one at a time, so a first query can wait for another session's. A write under
another session may still evict a corpus a slower query
holds: that query finishes on the documents it holds, and the session's next
query rebuilds. Every write the
process lands under a session — a row archived, a call saved, a row stripped
of the output copies its calls hold — is noted in that session's **write
journal**, and the corpus carries the journal position it was read at. After
a cut or a revert the next query reads only what was written since and
renders again only the documents a write can have changed, carrying every
other document over; queries that arrive during a build share it. A full scan
returns only when no position survives: a first build, a deleted session, a
disposed plugin, or more than 100,000 writes since. Rendered transcripts are
kept the same way under 8 million characters and carry the same stamp, so one
is rendered again only when a write can change what it shows. A checkpoint
record is parsed once per storage — at most 32 million characters per
session, evicted the same way, and for the eight sessions used most recently
alone: a server outlives many sessions, and one put out is read again when it
returns — rather than at each read of a chain.
If the relevant episode is known, scope the query to it with `episode`, for example
`recall({ query: "requestCompact", episode: "E16", layer: "tools" })`. The two shapes callers
reach for are taken as meant: an episode label under `id` beside a `query` is that episode's
search, and an `episode` with neither `id` nor `query` is that episode's read, `layer` and
`page` applying. The `page` field is one integer; a range is written in the address itself,
`id: "E16 layer tools page 3-7"`, as the overview's rendered suggestion shows.
`recall` takes `id`, `query`, `episode`, `layer` and `page` alone, and its schema,
like `checkpoint_now`'s, is open: a key it does not take is refused by name
(`Unknown querry; recall takes id, query, episode, layer, page.`) rather than
deleted by the host without a word.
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
recall gap. Native fallbacks keep OpenCode's tail. What was in flight is the
host's to carry: under `experimental.compaction_jobs` it stores the session's
subagent sessions and running background jobs on the checkpoint row's metadata
(`subagents`, `background`) and renders them after the summary itself; nextdcp
neither writes, restates nor recalls those lists, and `ocq show` prints them as
the host's lines.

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

The prompt hook also judges the **work method**, once per session and plugin
load, before anything else and whatever the `idle` option says: a conversation
with no user row yet gets its instruction entry (`nextdcp.method`) when the
`method` option is on, and its first build carries one request-scoped tail
notice asking for the judgment; a subagent session, an existing conversation or
the option off gets nothing. The entry is the state — no flag is kept — so
`/method` only puts or removes it (`nextdcp.method` RPC, `toggle({ sessionID
})`), and a session that carries it stays on after a reload. A failed read or
write admits the prompt unchanged and is said once in the log. The design is in
[DESIGN.md](../DESIGN.md#the-work-method).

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
[Graduated notes](graduated-notes.md#graduated-notes)) and removes its archived data and gate
counters. A durable tombstone keeps session writes closed while raw cleanup is
pending. Failed clears remain journaled and retry on startup/reconnect and after
failures, with capped backoff independent of the event stream; one failing
session does not prevent other pending cleanups. Failures warn even without
debug logging. Only a successful clear marks cleanup complete, and its tombstone
remains to prevent stale instances from recreating the archive. A plugin unload
(a reload or a shutdown) closes admission without a tombstone: a checkpoint or
recall call that reaches the unloading instance is refused as `nextdcp is
unloading` and told to call again once the plugin has reloaded, where a
deleted session's is refused as a closed archive. A staged cut already made
survives the unload: its record (`staged-cut`) is restored at the reloaded
plugin's next hook and judged there, a stale one removed.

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
