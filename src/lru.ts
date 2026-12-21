/** A cache of whole entries under one limit, counted in whatever `sizeOf` returns.
 *  Eviction removes entries least recently used first until the rest fits, and never
 *  the entry just used or recorded: one larger than the whole limit is kept alone,
 *  and one above `ceiling` (the limit, by default) is not kept at all. A read moves
 *  its entry to the most recently used position, so what is in use is what stays.
 *  `evicted` hears of each entry the limit removes, which is never the entry just used
 *  or recorded. */
export type LruCache<T> = {
  /** The entry under `key`, now the most recently used; undefined when there is none. */
  use(key: string): T | undefined
  /** Record `entry` under `key` in place of any there: false when it is above the
   *  ceiling or its size is not a non-negative finite number, so kept nowhere. */
  set(key: string, entry: T): boolean
  delete(key: string): void
  keys(): IterableIterator<string>
  clear(): void
}

export function createLruCache<T>(limit: number, sizeOf: (entry: T) => number, ceiling = limit, evicted?: (key: string) => void): LruCache<T> {
  // Each entry keeps the size it was recorded with: what leaves is what came in,
  // whatever the entry holds by then.
  const entries = new Map<string, { entry: T; size: number }>()
  let held = 0
  const evict = (keep: string) => {
    for (const [oldest, recorded] of entries) {
      if (held <= limit || oldest === keep) break
      entries.delete(oldest)
      held -= recorded.size
      evicted?.(oldest)
    }
  }
  const drop = (key: string) => {
    const recorded = entries.get(key)
    if (recorded === undefined) return
    entries.delete(key)
    held -= recorded.size
  }
  return {
    use(key) {
      const recorded = entries.get(key)
      if (recorded === undefined) return undefined
      entries.delete(key)
      entries.set(key, recorded)
      evict(key)
      return recorded.entry
    },
    set(key, entry) {
      drop(key)
      // A NaN would never compare above the limit: kept, it would turn the sum NaN and
      // evict everything else from then on. A negative size would over-retain.
      const size = sizeOf(entry)
      if (!(size >= 0) || !Number.isFinite(size) || size > ceiling) return false
      entries.set(key, { entry, size })
      held += size
      evict(key)
      return true
    },
    delete: drop,
    keys: () => entries.keys(),
    clear() { entries.clear(); held = 0 },
  }
}
