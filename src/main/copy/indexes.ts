import type { Db, Document } from 'mongodb'
import { asBuffer, orderedDoc } from '../mongo/rawBson'
import type { Job } from '../sql/job'
import { isAccessError, reason } from './errors'

type Spec = Map<string, unknown>

/** The indexes of a collection except `_id`, in a form that can be created elsewhere with the same field order. */
export async function indexSpecs(db: Db, coll: string, names?: string[]): Promise<Spec[]> {
  const list = (await db.collection(coll).listIndexes({ raw: true }).toArray()) as unknown[]
  return list
    .map((raw) => orderedDoc(asBuffer(raw as Uint8Array)))
    .filter((i) => i.get('name') !== '_id_' && !i.get('clustered') && (!names || names.includes(String(i.get('name')))))
    .map((i) => {
      for (const k of ['v', 'ns', 'background']) i.delete(k)
      return i
    })
}

export interface IndexCounts {
  created: number
  /** The target already had the same index. */
  present: number
  failed: number
}

/**
 * Creates the indexes, together when the server takes them all, else one by one so the good ones are there.
 * `simpleCollation`: say "simple" for indexes without a collation, where a collection default would apply instead.
 */
export async function createIndexSpecs(job: Job, tdb: Db, to: string, specs: Spec[], simpleCollation: boolean): Promise<IndexCounts> {
  const r: IndexCounts = { created: 0, present: 0, failed: 0 }
  if (!specs.length) return r
  if (simpleCollation) for (const s of specs) if (!s.has('collation')) s.set('collation', { locale: 'simple' })
  const create = async (list: Spec[]): Promise<void> => {
    const res: Document = await tdb.command({ createIndexes: to, indexes: list })
    // Sharded clusters answer per shard.
    const one = (res.raw ? Object.values(res.raw as Document)[0] : res) as { numIndexesBefore?: number; numIndexesAfter?: number }
    // A collection created along the way comes with its _id index, which some versions do not count as there before.
    const before = Math.max(Number(one.numIndexesBefore), res.createdCollectionAutomatically ? 1 : 0)
    const after = Number(one.numIndexesAfter)
    const made = Number.isFinite(after - before) ? Math.min(list.length, after - before) : list.length
    r.created += Math.max(0, made)
    r.present += list.length - Math.max(0, made)
  }
  try {
    await create(specs)
    return r
  } catch (e) {
    if (isAccessError(e as Error)) throw new Error(`Cannot create indexes on ${tdb.databaseName}.${to} on the target: ${reason(e)}`)
  }
  for (const s of specs) {
    job.check()
    try {
      await create([s])
    } catch (e) {
      const engine = s.has('storageEngine') && (await create([new Map([...s].filter(([k]) => k !== 'storageEngine'))]).then(() => true, () => false))
      if (engine) {
        job.addLog(`${to}: index ${String(s.get('name'))} created without its storage engine settings`)
        continue
      }
      r.failed++
      const line = `${to}: index ${String(s.get('name'))} not created: ${reason(e)}`
      job.noteProblem(line)
      job.addLog(line)
    }
  }
  return r
}
