import { eachLimited } from './listLoader'

/** Documents of one collection about to be emptied: the estimate comes at once, the exact number replaces it. */
export interface EmptyCount {
  coll: string
  count: number | null
  exact: boolean
  /** The exact count failed. */
  error?: string
}

export interface EmptyCounter {
  estimate: (coll: string) => Promise<number>
  exact: (coll: string) => Promise<number>
}

/** Counts every collection, a few at a time; `report` gets the whole list after every answer. */
export async function countCollections(colls: readonly string[], api: EmptyCounter, report: (c: EmptyCount[]) => void, cancelled: () => boolean = () => false): Promise<EmptyCount[]> {
  const list: EmptyCount[] = colls.map((coll) => ({ coll, count: null, exact: false }))
  const set = (i: number, p: Partial<EmptyCount>): void => {
    list[i] = { ...list[i], ...p }
    if (!cancelled()) report([...list])
  }
  await eachLimited([...colls.keys()], 4, async (i) => {
    const n = await api.estimate(colls[i]).catch(() => -1)
    if (n >= 0) set(i, { count: n })
  }, cancelled)
  await eachLimited([...colls.keys()], 2, async (i) => {
    try {
      set(i, { count: await api.exact(colls[i]), exact: true })
    } catch (e) {
      set(i, { error: e instanceof Error ? e.message : String(e) })
    }
  }, cancelled)
  return list
}

export interface EmptyResult {
  deleted: number
  /** Collections that were emptied. */
  done: string[]
  failed: { coll: string; error: string }[]
  /** Not started, because the user stopped. */
  skipped: string[]
}

/** Empties the collections one after the other. `remove` gives null when the user declined that collection. */
export async function emptyCollections(colls: readonly string[], remove: (coll: string) => Promise<number | null>, o: { onStart?: (coll: string, index: number) => void; stopped?: () => boolean } = {}): Promise<EmptyResult> {
  const r: EmptyResult = { deleted: 0, done: [], failed: [], skipped: [] }
  for (const [i, coll] of colls.entries()) {
    if (o.stopped?.()) {
      r.skipped.push(...colls.slice(i))
      break
    }
    o.onStart?.(coll, i)
    try {
      const n = await remove(coll)
      if (n === null) r.skipped.push(coll)
      else {
        r.deleted += n
        r.done.push(coll)
      }
    } catch (e) {
      r.failed.push({ coll, error: e instanceof Error ? e.message : String(e) })
    }
  }
  return r
}

export function countText(c: EmptyCount): string {
  if (c.count === null) return c.error ? 'not known' : 'counting…'
  const n = c.count.toLocaleString('en-US')
  return c.exact ? n : c.error ? `about ${n}` : `about ${n}, counting…`
}
