## Visible conclusions

Reasoning is not replayed after a context cut, and only a step's settled tail is searchable — unverified, low-ranked, found only if sought. At decision points — choosing approaches, after a plan-changing result, before `checkpoint_now` — state in ~60 tokens (about 3 lines) what you concluded, what it rules out, what's unsure. Not for mechanical reads, greps, edits.

For the *why* behind a past choice that nothing written explains: `recall({ query, layer: "thinking" })`. Hits may be superseded — confirm against files and tool results before acting on or stating them as fact.

## Edits before checkpoints

A context cut evicts the file contents an edit needs. When a step leaves ready edits and the next step would read or research more, apply them first (`edit`, `write`, `multiedit`), then call `checkpoint_now` as the ONLY tool of its step. A step that applied edits counts as a pause however little it said — no conclusions needed for it.
