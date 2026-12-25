// The two lists the host stores on a checkpoint row's metadata when its
// experimental.compaction_jobs flag is on: this session's direct subagent sessions and
// its background jobs still running, each as it stood when the checkpoint was written.
// The host renders both into the model's context in fixed line formats (read from its
// 2.6.7 build), and ocq show prints the same lines, so what a reader sees is what the
// model saw.

import { object } from "./guards.ts"

const compactJson = (input: unknown) => JSON.stringify(input) ?? "undefined"

/** The entry's `key` as the host prints it: a string as is, anything else as JSON. */
const field = (entry: Record<string, unknown>, key: string) => {
  const value = entry[key]
  return typeof value === "string" ? value : compactJson(value)
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

/** `- id (agent, status): title` — the agent and the title only when the row has them. */
export function subagentLine(entry: unknown): string {
  if (!object(entry)) return compactJson(entry)
  const inner = [entry.agent, entry.status].filter(Boolean).join(", ")
  const line = `- ${field(entry, "id")} (${inner})`
  return typeof entry.title === "string" && entry.title ? `${line}: ${entry.title}` : line
}

/** By kind: a Code Mode script, a shell command, an image or video job, a subagent's
 *  own background work; an entry of any other kind prints as JSON. */
export function backgroundLine(entry: unknown): string {
  if (!object(entry)) return compactJson(entry)
  switch (entry.kind) {
    case "codemode": return `- Code Mode script (${field(entry, "jobID")})`
    case "shell": return `- shell (${field(entry, "shellID")}): ${oneLine(field(entry, "command"))}`
    case "image": return `- image (${field(entry, "model")}): ${field(entry, "path")}`
    case "video": return `- video (${field(entry, "path")})`
    case "subagent": return `- subagent (${field(entry, "agent")}, sessionID: ${field(entry, "childSessionID")}): ${oneLine(field(entry, "description"))}`
    default: return compactJson(entry)
  }
}

/** A `subagents (N)` block and a `background (N)` block for the lists `metadata` holds;
 *  a list that is absent or empty, as the host leaves it with nothing in flight, gives none. */
export function inflightBlocks(metadata: Record<string, unknown> | undefined): { label: string; body: string }[] {
  const blocks: { label: string; body: string }[] = []
  for (const [key, line] of [["subagents", subagentLine], ["background", backgroundLine]] as const) {
    const list = metadata?.[key]
    if (!Array.isArray(list) || list.length === 0) continue
    blocks.push({ label: `${key} (${list.length})`, body: list.map((entry) => line(entry)).join("\n") })
  }
  return blocks
}
