import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { test } from "node:test"
import plugin from "../src/index.ts"

const source = new URL("../src/", import.meta.url)
const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))

/** What a module loads at run time: static imports and re-exports (never `import type`) and dynamic `import()`. */
function specifiers(text) {
  return [
    ...text.matchAll(/^[ \t]*(?:import|export)\s+(?!type\b)(?:[^;"']*\bfrom\s*)?["']([^"']+)["']/gm),
    ...text.matchAll(/\bimport\(\s*["']([^"']+)["']/g),
  ].map((match) => match[1])
}

/** An entry's transitive local modules and every non-relative specifier they name, both sorted. */
async function closure(entry) {
  const files = new Set(), packages = new Set(), pending = [new URL(entry, source)]
  while (pending.length) {
    const url = pending.pop()
    if (files.has(url.href)) continue
    files.add(url.href)
    for (const spec of specifiers(await readFile(url, "utf8"))) {
      if (spec.startsWith(".")) pending.push(new URL(spec, url))
      else packages.add(spec)
    }
  }
  return { files: [...files].sort(), packages: [...packages].sort() }
}

const packages = async (entry) => (await closure(entry)).packages.filter((spec) => !spec.startsWith("node:"))

test("each entry reaches only its host SDK and Node built-ins, and nothing in src/ is unreachable", async () => {
  assert.deepEqual(await packages("index.ts"), ["@opencode/plugin"])
  assert.deepEqual(await packages("tui.ts"), ["@opencode/plugin/tui", "@opentui/core"])
  assert.deepEqual(await packages("cli.ts"), [], "the command-line inspector needs no host package")
  assert.equal(plugin.id, "nextdcp")
  assert.equal(typeof plugin.setup, "function")
  const reached = [...new Set((await Promise.all(["index.ts", "tui.ts", "cli.ts"].map(closure))).flatMap(({ files }) => files))].sort()
  assert.deepEqual(reached, (await readdir(source)).map((name) => new URL(name, source).href).sort(), "src/ ships only what an entry loads")
})

test("the manifest ships TypeScript sources, declares no dependencies, and leaves both peers optional", () => {
  assert.equal(manifest.exports["."], "./src/index.ts")
  assert.equal(manifest.exports["./tui"], "./src/tui.ts")
  assert.equal(manifest.bin.ocq, "bin/ocq.mjs")
  assert.deepEqual(manifest.files, ["src", "bin", "README.md", "LICENSE"])
  assert.equal(manifest.dependencies, undefined)
  assert.equal(manifest.peerDependencies["@opencode/plugin"], ">=2.3.2 <3")
  assert.equal(manifest.peerDependencies["@opentui/core"], ">=0.8.4 <1")
  assert.deepEqual(manifest.peerDependenciesMeta, { "@opencode/plugin": { optional: true }, "@opentui/core": { optional: true } })
  for (const name of ["build", "prepack", "pretest"]) assert.equal(manifest.scripts[name], undefined, `no ${name} script: nothing is built`)
})

test("the manifest requires Node 22.18+, where type stripping and the launcher's module hooks exist", () => {
  assert.equal(manifest.engines.node, ">=22.18")
})
