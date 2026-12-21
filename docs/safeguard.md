# Checkpoint guidance and the overdue safeguard

Reference for nextdcp; the overview is in the [README](../README.md).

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
