# Graduated notes

Reference for nextdcp; the overview is in the [README](../README.md).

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
