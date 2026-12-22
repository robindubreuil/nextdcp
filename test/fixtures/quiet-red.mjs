// test/quiet.test.mjs runs this under node --test to get a failing process. The suite's own glob cannot match it.
import { test } from "node:test"

test("fails", () => {
  console.warn("[nextdcp] from the failing file")
  throw new Error("deliberate")
})
