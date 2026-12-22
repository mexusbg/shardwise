import type { Document, MongoClient } from 'mongodb'
import { checkName } from './collections'

export type Relation = 'same' | 'different' | 'unknown'

const hello = (c: MongoClient): Promise<Document | null> =>
  c
    .db('admin')
    .command({ hello: 1 }, { readPreference: 'primary' })
    .catch(() => null)

/** Every sharded cluster has its own id; reading it may not be allowed. */
const clusterId = async (c: MongoClient): Promise<string | null> => {
  try {
    const v = await c.db('config').collection('version').findOne({}, { projection: { clusterId: 1 }, maxTimeMS: 5000 })
    return v?.clusterId ? String(v.clusterId) : null
  } catch {
    return null
  }
}

/**
 * Do two clients reach the same deployment (the same cluster saved twice, or under another host name or user)?
 * `unknown` when the servers do not tell; callers then compare collection UUIDs and, as UUIDs alone are not
 * proof (a cluster restored from a snapshot has the UUIDs of the original), ask probeDeployment.
 */
export async function deploymentRelation(a: MongoClient, b: MongoClient): Promise<Relation> {
  const [x, y] = await Promise.all([hello(a), hello(b)])
  if (!x || !y) return 'unknown'
  // Random per server process (MongoDB 4.4 and later).
  const px = x.topologyVersion?.processId
  const py = y.topologyVersion?.processId
  if (px && py && String(px) === String(py)) return 'same'
  const mongos = (h: Document): boolean => h.msg === 'isdbgrid'
  if (mongos(x) && mongos(y)) {
    const [cx, cy] = await Promise.all([clusterId(a), clusterId(b)])
    return cx && cy ? (cx === cy ? 'same' : 'different') : 'unknown'
  }
  if (mongos(x) || mongos(y)) return 'unknown'
  if ((x.setName ?? '') !== (y.setName ?? '')) return 'different'
  // Every member lists the same members of its set.
  const members = (h: Document): string[] => ((h.hosts ?? []) as unknown[]).map(String)
  if (members(x).length && members(y).length && !members(x).some((h) => members(y).includes(h))) return 'different'
  // A deployment has one writable member, so two different ones are two deployments.
  if (px && py && x.isWritablePrimary && y.isWritablePrimary) return 'different'
  return 'unknown'
}

/**
 * Settles `unknown` before anything on the target is touched: creates an empty collection there and looks for it in
 * the source. Stays `unknown` when it may not be created, or when the source is read from a member that can lag.
 */
export async function probeDeployment(source: MongoClient, target: MongoClient, db: string): Promise<Relation> {
  const name = checkName()
  const h = await hello(source)
  const upToDate = !!h && (h.msg === 'isdbgrid' || h.isWritablePrimary === true)
  try {
    await target.db(db).createCollection(name)
  } catch {
    return 'unknown'
  }
  try {
    for (let i = 0; i < 4; i++) {
      if (await source.db(db).listCollections({ name }, { nameOnly: true, readPreference: 'primary' } as never).hasNext()) return 'same'
      if (upToDate) return 'different'
      await new Promise((r) => setTimeout(r, 500))
    }
    return 'unknown'
  } catch {
    return 'unknown'
  } finally {
    await target
      .db(db)
      .collection(name)
      .drop()
      .catch(() => {})
  }
}
