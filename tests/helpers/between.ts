import type { Collection, Document } from 'mongodb'

/** A collection on which `change` runs once, right after (or before) the first call of `method`: somebody else was faster. */
export function between<T extends Document>(real: Collection<T>, method: 'findOne' | 'find' | 'bulkWrite', change: () => Promise<unknown>, when: 'after' | 'before' = 'after'): Collection<T> {
  let done = false
  return new Proxy(real, {
    get: (t, k) => {
      const v = Reflect.get(t, k, t) as unknown
      if (typeof v !== 'function') return v
      if (k !== method) return (v as (...a: unknown[]) => unknown).bind(t)
      return async (...a: unknown[]) => {
        const run = !done
        done = true
        if (run && when === 'before') await change()
        const r = await (v as (...x: unknown[]) => unknown).apply(t, a)
        if (run && when === 'after') await change()
        return r
      }
    }
  })
}
