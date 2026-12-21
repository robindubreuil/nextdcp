import assert from "node:assert/strict"
import test from "node:test"
import { memoryCeiling } from "../src/host.ts"
import { INDEX_CACHE_FLOOR, indexCacheLimit } from "../src/runtime.ts"

const GiB = 2 ** 30
const V2_ROOT = "/sys/fs/cgroup/memory.max", V1_ROOT = "/sys/fs/cgroup/memory/memory.limit_in_bytes"

/** A host whose cgroup files hold what `files` says, and throw where they are not mounted. */
const host = (files) => (path) => {
  if (!(path in files)) throw new Error("ENOENT: no such file or directory")
  return files[path]
}

test("the memory ceiling is the machine's total under no limit: no cgroup, an unlimited one, or none mounted", () => {
  assert.equal(memoryCeiling(16 * GiB, undefined, host({})), 16 * GiB, "no cgroup line at all")
  assert.equal(memoryCeiling(16 * GiB, "", host({})), 16 * GiB, "an empty cgroup file")
  assert.equal(memoryCeiling(16 * GiB, "0::/user.slice/opencode.service\n", host({ [V2_ROOT]: "max\n", [V1_ROOT]: "9223372036854771712\n" })), 16 * GiB, "v2 'max' and v1's unlimited are no limit")
  assert.equal(memoryCeiling(16 * GiB, "0::/\n", host({ [V2_ROOT]: "999999999999999999\n" })), 16 * GiB, "a limit past any machine is the machine's")
  assert.equal(memoryCeiling(16 * GiB, "4:memory:/docker/abc\n", host({})), 16 * GiB, "nothing mounted")
  assert.equal(memoryCeiling(16 * GiB, "4:memory:/docker/abc\n", () => { throw new Error("EACCES") }), 16 * GiB, "unreadable everywhere")
  assert.equal(memoryCeiling(16 * GiB, "0::/\n", host({ [V2_ROOT]: "garbage\n", [V1_ROOT]: "0\n" })), 16 * GiB, "an unparseable or zero limit is no limit")
})

test("cgroup v2: the limit at the path the process names, or at the root where a container mounts its own", () => {
  assert.equal(memoryCeiling(16 * GiB, "0::/system.slice/opencode.service\n", host({ [V2_ROOT]: "max\n", "/sys/fs/cgroup/system.slice/opencode.service/memory.max": " 2147483648\n" })), 2 * GiB)
  assert.equal(memoryCeiling(16 * GiB, "0::/\n", host({ [V2_ROOT]: "3221225472\n" })), 3 * GiB, "the root alone binds in a container")
  // The named path is gone or unreadable: the root still answers.
  assert.equal(memoryCeiling(16 * GiB, "0::/gone.slice/service\n", host({ [V2_ROOT]: "4294967296\n" })), 4 * GiB)
})

test("cgroup v1: the memory controller's path, the hierarchy root as the fallback, other controllers ignored", () => {
  const named = "/sys/fs/cgroup/memory/user.slice/containers/abc/memory.limit_in_bytes"
  assert.equal(memoryCeiling(16 * GiB, "3:cpu,cpuacct,memory:/user.slice/containers/abc\n", host({ [named]: "1073741824\n", [V1_ROOT]: "9223372036854771712\n" })), 1 * GiB, "the named path binds")
  assert.equal(memoryCeiling(16 * GiB, "3:memory:/user.slice/containers/abc\n", host({ [V1_ROOT]: "2147483648\n" })), 2 * GiB, "the named path missing: the root is read")
  const reads = []
  memoryCeiling(16 * GiB, "2:cpu,cpuacct:/user.slice\n5:net_cls,net_prio:/docker\n", (path) => { reads.push(path); throw new Error("ENOENT") })
  assert.deepEqual(reads, [V2_ROOT, V1_ROOT], "a line without the memory controller names no file")
  // Several lines, as a host inside a container has: the least limit wins.
  assert.equal(memoryCeiling(16 * GiB, "0::/system.slice/app.service\n4:memory:/docker/abc\n", host({
    "/sys/fs/cgroup/system.slice/app.service/memory.max": "6442450944\n", "/sys/fs/cgroup/memory/docker/abc/memory.limit_in_bytes": "3221225472\n" })), 3 * GiB)
})

test("the corpus cache limit is a 32nd of the memory the process may fill, and never under its floor", () => {
  assert.equal(INDEX_CACHE_FLOOR, 160_000_000)
  assert.equal(indexCacheLimit(2 * GiB), INDEX_CACHE_FLOOR, "a 2 GiB container keeps the floor")
  assert.equal(indexCacheLimit(4e9), INDEX_CACHE_FLOOR, "4 GB: 125 M by the rule, so the floor binds")
  assert.equal(indexCacheLimit(5.12e9), INDEX_CACHE_FLOOR, "5.12 GB is where the rule meets the floor")
  assert.equal(indexCacheLimit(5.12e9 + 32), INDEX_CACHE_FLOOR + 1, "above it the rule binds")
  assert.equal(indexCacheLimit(8e9), 250_000_000)
  assert.equal(indexCacheLimit(64e9), 2_000_000_000, "no cap")
  const machine = Math.floor(14.43 * GiB)
  assert.equal(indexCacheLimit(machine), Math.floor(machine / 32), "a 14.43 GiB machine holds about 484 M characters")
  assert.equal(Math.round(indexCacheLimit(machine) / 1e6), 484)
})
