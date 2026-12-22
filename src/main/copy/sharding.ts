import type { Document, MongoClient } from 'mongodb'
import type { Doc } from '@shared/api'
import { asBuffer, orderedDoc } from '../mongo/rawBson'

/** How a collection of a sharded cluster is sharded, enough to shard it the same way again after a drop. */
export interface Sharding {
  /** Field order matters. */
  key: Map<string, unknown>
  unique: boolean
  zones: { min: unknown; max: unknown; zone: string }[]
  /** Settings that are not carried over, in words. */
  notes: string[]
}

export const isMongos = async (c: MongoClient): Promise<boolean> => {
  const hello = await c
    .db('admin')
    .command({ hello: 1 })
    .catch(() => null)
  return hello?.msg === 'isdbgrid'
}

export const keyText = (key: Map<string, unknown>): string => `{ ${[...key].map(([k, v]) => `${k}: ${typeof v === 'string' ? `"${v}"` : String(v)}`).join(', ')} }`

/** A time series collection is sharded through its buckets; their field names back to the ones shardCollection takes. */
function measurementKey(key: Map<string, unknown>, ts: { timeField?: string; metaField?: string }): Map<string, unknown> {
  const name = (k: string): string => {
    if (ts.metaField && (k === 'meta' || k.startsWith('meta.'))) return ts.metaField + k.slice(4)
    return k === `control.min.${ts.timeField}` ? ts.timeField! : k
  }
  return new Map([...key].map(([k, v]) => [name(k), v]))
}

/**
 * The sharding of a collection behind a mongos: null when it is not sharded, 'unreadable' when it is (or may be)
 * but its shard key cannot be read.
 */
export async function readSharding(c: MongoClient, db: string, coll: string, options: Doc = {}): Promise<Sharding | null | 'unreadable'> {
  const ts = options.timeseries as { timeField?: string; metaField?: string } | undefined
  const names = [`${db}.${coll}`, ...(ts ? [`${db}.system.buckets.${coll}`] : [])]
  const config = c.db('config')
  try {
    const raw = await config.collection<{ _id: string }>('collections').findOne({ _id: { $in: names } }, { raw: true })
    if (!raw) return null
    const doc = orderedDoc(asBuffer(raw as unknown as Uint8Array))
    if (doc.get('dropped') === true || doc.get('unsplittable') === true) return null
    const key = doc.get('key')
    if (!(key instanceof Map)) return 'unreadable'
    const zones = await config.collection('tags').find({ ns: { $in: names } }, { raw: true }).toArray()
    const notes: string[] = []
    if (doc.get('noBalance') === true) notes.push('balancing was turned off for it')
    if (doc.has('maxChunkSizeBytes')) notes.push('it had its own chunk size')
    return {
      key: ts ? measurementKey(key, ts) : key,
      unique: doc.get('unique') === true,
      zones: zones.map((z) => {
        const t = orderedDoc(asBuffer(z as unknown as Uint8Array))
        return { min: t.get('min'), max: t.get('max'), zone: String(t.get('tag')) }
      }),
      notes
    }
  } catch {
    // Without the right to read "config": the collection statistics still tell whether it is sharded.
    const stats = await c
      .db(db)
      .command({ collStats: coll })
      .catch(() => null)
    return stats && stats.sharded === false ? null : 'unreadable'
  }
}

/** Shards an empty collection. `hasCollation`: shard keys need the simple collation when the collection has another. */
export async function shardLike(c: MongoClient, db: string, coll: string, s: Sharding, hasCollation: boolean): Promise<void> {
  const cmd: Document = { shardCollection: `${db}.${coll}`, key: s.key, unique: s.unique }
  if (hasCollation) cmd.collation = { locale: 'simple' }
  await c.db('admin').command(cmd)
}

export async function restoreZones(c: MongoClient, db: string, coll: string, s: Sharding): Promise<void> {
  for (const z of s.zones) await c.db('admin').command({ updateZoneKeyRange: `${db}.${coll}`, min: z.min, max: z.max, zone: z.zone })
}
