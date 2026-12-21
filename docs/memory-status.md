# Memory status

Reference for nextdcp; the overview is in the [README](../README.md).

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
