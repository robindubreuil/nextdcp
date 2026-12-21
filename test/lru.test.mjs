import assert from "node:assert/strict"
import test from "node:test"
import { createLruCache } from "../src/lru.ts"

const sized = (size) => ({ size })
const keysOf = (cache) => [...cache.keys()]

test("whole entries stay under the limit, the least recently used leaving first", () => {
  const cache = createLruCache(10, (entry) => entry.size)
  cache.set("a", sized(6))
  cache.set("b", sized(4))
  assert.deepEqual(keysOf(cache), ["a", "b"], "ten together fit")
  cache.set("c", sized(6))
  assert.deepEqual(keysOf(cache), ["b", "c"], "the oldest leaves so the rest fits")
  assert.equal(cache.use("a"), undefined, "an evicted entry is gone")
  assert.equal(cache.use("b")?.size, 4, "one that stayed reads back")
})

test("a read moves its entry to the most recently used position, so it outstays an older one", () => {
  const cache = createLruCache(10, (entry) => entry.size)
  const first = sized(5), second = sized(5)
  cache.set("first", first)
  cache.set("second", second)
  assert.equal(cache.use("first"), first, "the entry itself is returned")
  cache.set("third", sized(5))
  assert.deepEqual(keysOf(cache), ["first", "third"], "the one read since stays, the other leaves")
})

test("an entry larger than the whole limit is kept alone: recording it evicts the rest, and a read keeps it", () => {
  const cache = createLruCache(10, (entry) => entry.size, 20)
  cache.set("small", sized(4))
  assert.equal(cache.set("large", sized(15)), true)
  assert.deepEqual(keysOf(cache), ["large"], "over the limit, it is the one kept")
  cache.set("later", sized(3))
  assert.deepEqual(keysOf(cache), ["later"], "once it is no longer the most recent, the next recording evicts it")
  cache.set("large", sized(15))
  cache.set("tiny", sized(1))
  assert.deepEqual(keysOf(cache), ["tiny"])
})

test("an entry above the ceiling is not kept and leaves the cache as it was", () => {
  const cache = createLruCache(10, (entry) => entry.size, 20)
  cache.set("kept", sized(4))
  assert.equal(cache.set("huge", sized(21)), false)
  assert.equal(cache.use("huge"), undefined)
  assert.deepEqual(keysOf(cache), ["kept"])
  // The default ceiling is the limit: a transcript larger than the whole cache is never cached.
  assert.equal(createLruCache(10, (entry) => entry.size).set("over", sized(11)), false)
  assert.equal(createLruCache(10, (entry) => entry.size).set("fits", sized(10)), true, "one exactly at the limit is kept")
})

test("recording in place replaces the entry and its size; delete and clear release what they held", () => {
  const cache = createLruCache(10, (entry) => entry.size)
  cache.set("a", sized(6))
  assert.equal(cache.set("a", sized(8)), true)
  assert.equal(cache.use("a").size, 8)
  cache.set("b", sized(3))
  assert.deepEqual(keysOf(cache), ["b"], "the replaced size counts: eight and three do not fit")
  cache.delete("b")
  cache.delete("absent")
  cache.set("whole", sized(10))
  assert.deepEqual(keysOf(cache), ["whole"], "a deleted entry frees its size")
  cache.clear()
  assert.deepEqual(keysOf(cache), [])
  assert.equal(cache.use("whole"), undefined)
  cache.set("after", sized(1))
  assert.deepEqual(keysOf(cache), ["after"])
})

test("a size that is not a non-negative finite number is kept nowhere and leaves the sum whole", () => {
  const cache = createLruCache(10, (entry) => entry.size)
  assert.equal(cache.set("nan", sized(NaN)), false)
  assert.equal(cache.set("negative", sized(-3)), false)
  assert.equal(cache.set("infinite", sized(Infinity)), false)
  for (const key of ["nan", "negative", "infinite"]) assert.equal(cache.use(key), undefined)
  cache.set("a", sized(6))
  assert.equal(cache.set("nan", sized(NaN)), false)
  cache.set("b", sized(4))
  assert.deepEqual(keysOf(cache), ["a", "b"], "a refused size added nothing: the two still fit together")
  cache.set("c", sized(6))
  assert.deepEqual(keysOf(cache), ["b", "c"], "and eviction still counts from the true sum")
  // Without a ceiling nothing is too large, so an infinite size would be kept and turn the sum infinite: every other entry would leave from then on.
  const unbounded = createLruCache(10, (entry) => entry.size, Infinity)
  assert.equal(unbounded.set("infinite", sized(Infinity)), false)
  unbounded.set("a", sized(6))
  unbounded.set("b", sized(4))
  assert.deepEqual(keysOf(unbounded), ["a", "b"])
})

test("the eviction hook hears each key the limit removes, and never the entry just recorded or read", () => {
  const heard = []
  const cache = createLruCache(10, (entry) => entry.size, Infinity, (key) => heard.push(key))
  cache.set("a", sized(6))
  cache.set("b", sized(4))
  assert.deepEqual(heard, [], "nothing left while the two fit")
  cache.set("c", sized(6)) // 16: a leaves
  assert.deepEqual(heard, ["a"])
  cache.use("b")
  cache.set("d", sized(6)) // 16: c leaves, since b was read more recently
  assert.deepEqual(heard, ["a", "c"], "the entry recorded and the one just read are never named")
  cache.set("alone", sized(11)) // over the whole limit, so the rest leaves
  assert.deepEqual(heard, ["a", "c", "b", "d"])
  cache.set("later", sized(1)) // alone is no longer the most recent: 12, so it leaves
  assert.deepEqual(heard, ["a", "c", "b", "d", "alone"], "the entry recorded last time is named like any other once it leaves")
  cache.set("nan", sized(NaN))
  cache.delete("later")
  cache.clear()
  cache.set("again", sized(1))
  assert.equal(heard.length, 5, "a refused size, a delete and a clear are not evictions by the limit")
})

test("an entry changed after it was recorded leaves at the size it came in with", () => {
  const cache = createLruCache(10, (entry) => entry.size)
  const grown = sized(2)
  cache.set("b", sized(4))
  cache.set("grown", grown)
  grown.size = 50
  cache.set("x", sized(5)) // 11: b leaves, leaving 7
  assert.deepEqual(keysOf(cache), ["grown", "x"])
  cache.set("y", sized(4)) // 11: grown leaves at two, leaving 9
  assert.deepEqual(keysOf(cache), ["x", "y"])
  cache.set("z", sized(9)) // 18: x and y leave, leaving 9 alone
  assert.deepEqual(keysOf(cache), ["z"], "the sum is not driven below zero by an entry's later size")
})
