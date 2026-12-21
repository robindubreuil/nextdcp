# Compaction model and thinking variants

Reference for nextdcp; the overview is in the [README](../README.md).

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
