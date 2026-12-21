// host.ts — facts about the host OpenCode instance, independent of any feature.

import { readFileSync } from "node:fs"
import { homedir, totalmem } from "node:os"
import { join } from "node:path"

/** The memory this process may fill, in bytes: the machine's `total`, or the limit of a
 *  cgroup it runs in where that is lower — `opencode serve` under Docker, Kubernetes or a
 *  systemd `MemoryMax`. Linux only: cgroup v2's `memory.max` and v1's
 *  `memory.limit_in_bytes`, at the path each line of `cgroup` (`/proc/self/cgroup`) names
 *  and at the root of each hierarchy too, since a container may mount its own cgroup as
 *  that root. `read` throws where nothing is mounted. A `max`, a v1 "unlimited" past any
 *  machine and an unreadable file all leave the machine's. */
export function memoryCeiling(total: number, cgroup: string | undefined, read: (path: string) => string): number {
  const files = ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"]
  // Each line is `hierarchy-ID:controllers:path`; the unified hierarchy's names no controller.
  for (const [, , controllers, path] of (cgroup ?? "").split("\n").map((line) => /^(\d+):([^:]*):(.*)$/.exec(line) ?? [])) {
    if (controllers === "") files.push(`/sys/fs/cgroup${path}/memory.max`)
    else if (controllers?.split(",").includes("memory")) files.push(`/sys/fs/cgroup/memory${path}/memory.limit_in_bytes`)
  }
  let least = total
  for (const file of files) {
    try {
      const value = Number(read(file).trim())
      if (Number.isSafeInteger(value) && value > 0 && value < least) least = value
    } catch { /* not mounted here */ }
  }
  return least
}

/** What the machine reports, lowered to the limit of the cgroup this process runs in. */
export function addressableMemory(): number {
  const total = totalmem()
  try { return memoryCeiling(total, readFileSync("/proc/self/cgroup", "utf8"), (path) => readFileSync(path, "utf8")) } catch { return total }
}

/** The user's data home: XDG's when set, else the platform's default. */
export function dataHome(): string {
  if (process.env.XDG_DATA_HOME) return process.env.XDG_DATA_HOME
  return process.platform === "darwin" ? join(homedir(), "Library", "Application Support") : join(homedir(), ".local", "share")
}

/** Default host database location, mirroring OpenCode's own resolution. */
export function defaultDatabase(): string {
  return join(dataHome(), "opencode", "opencode.db")
}
