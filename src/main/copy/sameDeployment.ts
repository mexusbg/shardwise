import type { Document, MongoClient } from 'mongodb'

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
 * `unknown` when the servers do not tell; callers then compare collection UUIDs. UUIDs alone are not proof: a
 * cluster restored from a snapshot has the UUIDs of the original.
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
  // A deployment has one writable member, so two different ones are two deployments.
  if (px && py && x.isWritablePrimary && y.isWritablePrimary) return 'different'
  return 'unknown'
}
