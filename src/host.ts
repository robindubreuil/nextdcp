// host.ts — facts about the host OpenCode instance, independent of any feature.

import { homedir } from "node:os"
import { join } from "node:path"

/** The user's data home: XDG's when set, else the platform's default. */
export function dataHome(): string {
  if (process.env.XDG_DATA_HOME) return process.env.XDG_DATA_HOME
  return process.platform === "darwin" ? join(homedir(), "Library", "Application Support") : join(homedir(), ".local", "share")
}

/** Default host database location, mirroring OpenCode's own resolution. */
export function defaultDatabase(): string {
  return join(dataHome(), "opencode", "opencode.db")
}
