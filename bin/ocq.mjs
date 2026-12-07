#!/usr/bin/env node
// ocq — nextdcp's command-line inspector.
//
// Node runs the package's TypeScript by type stripping everywhere except under
// node_modules, where it refuses it. This loader strips this package's own
// sources itself, so the command runs from a checkout, a release directory and
// a global or plugin install alike.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

// Decided before node:module is touched: under a Node this old its hooks do
// not exist, and a missing export is no answer to give someone running `ocq`.
const [major, minor] = process.versions.node.split(".").map(Number)
if (!(major > 22 || major === 22 && minor >= 18)) {
  console.error(`ocq: needs Node >= 22.18; this is Node ${process.versions.node}.`)
  process.exit(1)
}

const { registerHooks, stripTypeScriptTypes } = await import("node:module")

// Node 22 and 24 announce two choices this launcher makes on purpose — the type
// stripper below, and the SQLite ocq reads. A command's stderr is its own.
const emitWarning = process.emitWarning
process.emitWarning = (warning, type, ...rest) =>
  type === "ExperimentalWarning" && /\b(stripTypeScriptTypes|SQLite)\b/.test(String(warning))
    ? undefined
    : emitWarning.call(process, warning, type, ...rest)

const sources = new URL("../src/", import.meta.url).href
registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith(sources) || !url.endsWith(".ts")) return nextLoad(url, context)
    return {
      format: "module",
      source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8")),
      shortCircuit: true,
    }
  },
})

await import("../src/cli.ts")
