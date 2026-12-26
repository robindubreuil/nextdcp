# Options

Reference for nextdcp; the overview is in the [README](../README.md).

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
| `budget` | adaptive retained-conversation safeguard | Default: the overdue-checkpoint safeguard plus pause reminders and fresh-evidence room. An explicit positive number instead sets a mid-round **new durable growth** threshold (no reminders or evidence room); `false` disables soft gates and reminders, not capacity safety. See [Checkpoint guidance](safeguard.md#checkpoint-guidance-and-the-overdue-safeguard). |
| `notice` | `tail` | Placement of gate notices: `tail` appends a request-scoped final message (no cached-prefix churn); `system` uses a system part for providers that drop trailing messages and disables optional reminders. The working state carried over a native cut always rides the tail. |
| `method` | `true` | The work method, [DESIGN.md](../DESIGN.md#the-work-method): one session instruction entry (`nextdcp.method`, about 820 tokens in the cached prefix) that has the model judge a request before building — look at what it touches, ask at most three questions only the user can settle, challenge a worse way once, research before planning, verify before claiming done. The user's explicit instructions override it; nothing is enforced by code. Each session is judged once per plugin load, at its first prompt hook and in the cheapest order: an entry already present means on; a subagent session (`parentID` without `fork`) gets none; `false` ends the judgment there, without reading the conversation; a conversation that already has a user row stays as it is; only a conversation with no user row yet is armed, and its first step carries one request-scoped notice asking for the judgment. A failed read or write admits the prompt unchanged and is said once in the log. `/method` and the `nextdcp.method` RPC's `toggle` work whatever the option says, and a session that carries the entry stays on under `method: false`. |
| `memory.budget` | `2000` | Ceiling for the working state its author writes, rendered — headings, the last cut's conclusions, references and the spill pointer included; the kept rules are counted apart and kept whole, and the same ceiling holds over them alone as a finding, never a refusal, since only the user's words retire a rule. A main-authored edit above it spills its longest state items to the session's spill file when that lands it under, and otherwise is not admitted; the refusal names the overshoot and its heaviest sections — at most three, each with the lever its author holds; under it the edit commits whole at any size, its size stated in the tool result as a fact and never a finding, without regeneration; past three quarters of the ceiling every size named to the model carries the headroom, and the cut's note names the heaviest sections the author can shorten, by weight. Kept rules alone over the ceiling are named in the result and the cut's note, and the user is warned; past about 200 tokens the result nudges the author to add only rules that outlive the task and to gather near-duplicates with `replaces`. Compactor generation aims about 1000 or less and can use one repair attempt; constraints are never truncated. |
| `debug` | `false` | Include debug diagnostics in the server log. Archive, inheritance and native-fallback warnings are logged regardless, and so is a failed step that leaves scheduled work undone — a staged cut not applied, a crossing not repaid, a deferred compaction not resumed, a continuation notice not delivered. Each says what is undone and what the next build or prompt does instead; a deleted session's cancelled work is not reported. So is each search corpus a query builds: its size, its time and whether it is kept. |
| `indexCache` | a 32nd of the machine's memory in characters, 160 million at least | How much document text the search corpora of all sessions hold together in memory, a container's memory limit counting in place of the machine's where it is lower. Past it the least recently used session's corpus is rebuilt at its next query — seconds on a large archive, and said once per session in the log — and builds run one at a time, so a first query can wait for another session's. The corpus a query is using never leaves, whatever its size. |

If the model's window is unavailable, the plugin does not guess it: the
auto soft trigger and plugin capacity checks are skipped. Explicit soft thresholds
still work; nextdcp does not disable native host overflow recovery. A separate model must
advertise enough safe input capacity. `idle: false` and `budget: false` do not
disable manual compaction or the complete-request capacity check for known windows.
