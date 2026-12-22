import type { Document, MongoClient } from 'mongodb'
import { mergeStorageStats } from '@shared/collStats'
import type { CollStats } from '@shared/collStats'
import { isDenied } from '../server/status'

/** The user waits for these numbers; a server that is too busy answers with a reason instead. */
const MAX_MS = 15_000

const reason = (e: unknown): string => (e as Error)?.message || String(e)

/**
 * Numbers of one collection. With fewer rights (no `collStats`) it returns what can still be read, the documents and
 * the index names, and says why the sizes are missing.
 */
export async function collectionStats(client: MongoClient, db: string, coll: string): Promise<CollStats> {
  const c = client.db(db).collection(coll)
  let out: CollStats
  try {
    const docs = await c.aggregate([{ $collStats: { storageStats: {} } }], { maxTimeMS: MAX_MS, readPreference: 'primaryPreferred' }).toArray()
    out = mergeStorageStats(coll, docs as Record<string, unknown>[])
  } catch (e) {
    const denied = isDenied(e)
    out = { name: coll, kind: 'collection', missing: denied ? 'Your user may not read sizes here. The action collStats is needed, for example with the role read or clusterMonitor.' : reason(e), ...(denied ? { denied } : {}) }
  }
  if (out.documents === undefined) {
    try {
      out.documents = await c.estimatedDocumentCount({ maxTimeMS: 5000 })
      out.estimated = true
      if (out.dataSize !== undefined && out.documents) out.avgSize = Math.round(out.dataSize / out.documents)
    } catch (e) {
      out.missing ??= `Documents could not be counted: ${reason(e)}`
    }
  }
  if (!out.indexes?.length) {
    try {
      const names = (await c.listIndexes().toArray()).map((i) => ({ name: String(i.name) }))
      if (names.length) out.indexes = names
    } catch {
      // No rights for this either: the reason above covers it. A clustered collection has none.
    }
  }
  if (out.shards) {
    const meta = await client
      .db('config')
      .collection<Document & { _id: string }>('collections')
      .findOne({ _id: `${db}.${coll}` })
      .catch(() => null)
    if (meta?.key && !meta.dropped) {
      out.shardKey = meta.key as Record<string, unknown>
      out.sharded = true
    }
  }
  return out
}
