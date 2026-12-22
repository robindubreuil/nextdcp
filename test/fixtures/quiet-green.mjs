// test/quiet.test.mjs runs this under node --test. The suite's own glob (test/*.test.mjs) cannot match it.
import { test } from "node:test"

test("passes", () => {
  console.warn("[nextdcp] from the passing file")
  console.info("[nextdcp] traced by the passing file")
  console.warn("plain warning")
  // The memory view imports @opentui/core, which loads FFI; Node announces that as experimental.
  process.emitWarning("FFI is an experimental feature and might change at any time", { type: "ExperimentalWarning" })
})
