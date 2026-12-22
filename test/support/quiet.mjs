// `npm test` loads this with --import, and so does every per-file process the test runner spawns.
// Passing tests exercise the plugin's fallbacks and print dozens of [nextdcp] warnings. A process
// holds those back and prints them at exit, as one block, only when it failed: a green run stays quiet.
// The script also passes --disable-warning=ExperimentalWarning: a process that imports the memory view
// loads @opentui/core, which loads FFI, and Node would otherwise announce that in the middle of the run.
import { format } from "node:util"

const held = []
const print = console.warn
for (const level of ["warn", "error", "info"]) { // the plugin warns and traces (under debug) through these
  const real = console[level]
  console[level] = (...args) => {
    if (typeof args[0] === "string" && args[0].startsWith("[nextdcp]")) held.push(format(...args))
    else real.apply(console, args)
  }
}
process.on("exit", (code) => {
  if (code !== 0 && held.length > 0) {
    print.call(console, ["[nextdcp] lines held back during this run, printed because it failed:", ...held].join("\n"))
  }
})
