import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { BSON, MongoClient, MongoServerError, ObjectId } from 'mongodb'
import type { Doc } from '@shared/api'
import type { CopyConflict } from '@shared/copyApi'
import { parseUri } from '@shared/connection'
import { creationOptions } from '../src/main/copy/copy'
import { deploymentRelation, probeDeployment } from '../src/main/copy/sameDeployment'
import { asBuffer, readId, withNewId } from '../src/main/mongo/rawBson'
import { copyHarness, logText, optionsOf, patched, rawHex } from './helpers/copyHarness'
import type { CopyHarness } from './helpers/copyHarness'

let h: CopyHarness
beforeAll(async () => {
  h = await copyHarness()
  await h.a.db('shop').createCollection('orders', { validator: { total: { $gte: 0 } } })
  await h.a
    .db('shop')
    .collection('orders')
    .insertMany(Array.from({ length: 300 }, (_, i) => ({ z: i, _id: i, total: i, a: { b: [i] } })) as never)
  await h.a.db('shop').collection('orders').createIndex({ total: 1 }, { name: 'total' })
  await h.a.db('shop').collection('people').insertMany([{ _id: 1, n: 'a' }] as never)
})
afterAll(() => h?.close())

const TARGET = 'policies'
const orders = [{ source: 'orders', target: 'orders' }]
const into = (db = TARGET): { connId: string; db: string } => ({ connId: h.connB, db })
/** A target with its own validator, index and documents. */
async function seedTarget(db = TARGET): Promise<void> {
  await h.b.db(db).dropDatabase()
  await h.b.db(db).createCollection('orders', { validator: { mine: { $ne: 'no' } } })
  await h.b.db(db).collection('orders').createIndex({ mine: 1 }, { name: 'mine' })
  await h.b
    .db(db)
    .collection('orders')
    .insertMany([
      { _id: 1, mine: true },
      { _id: 'other', mine: true }
    ] as never)
}
const uuid = async (c: MongoClient, db: string, coll: string): Promise<string> => String((await c.db(db).listCollections({ name: coll }).toArray() as unknown as { info: { uuid: unknown } }[])[0].info.uuid)
const leftovers = async (c: MongoClient, db: string): Promise<string[]> => (await c.db(db).listCollections().toArray()).map((x) => x.name).filter((n) => n.startsWith('shardwise_check'))

describe('emptying the target', () => {
  beforeEach(() => seedTarget())

  it('replaces the documents and keeps the collection, its indexes and validator', async () => {
    const before = await uuid(h.b, TARGET, 'orders')
    const f = await h.copy({ target: into(), items: orders, opts: { conflict: 'empty' } })
    expect(f.state, f.error).toBe('done')
    expect(f.problems).toBeUndefined()
    expect(await rawHex(h.b, TARGET, 'orders')).toEqual(await rawHex(h.a, 'shop', 'orders'))
    expect(await uuid(h.b, TARGET, 'orders')).toBe(before)
    expect((await h.b.db(TARGET).collection('orders').listIndexes().toArray()).map((i) => i.name)).toEqual(['_id_', 'mine'])
    expect((await optionsOf(h.b, TARGET, 'orders'))?.validator).toEqual({ mine: { $ne: 'no' } })
    expect(logText(f)).toContain('Emptied policies.orders (2 documents deleted); its indexes and options stay')
  })

  it('leaves the target alone when the source cannot be read', async () => {
    await expect(h.copies.start(h.request({ target: into(), items: orders, opts: { conflict: 'empty', documents: false } }))).rejects.toThrow(/would only delete documents/)
    for (const conflict of ['empty', 'drop'] as const) {
      const f = await h.copy({ target: into(), items: [{ ...orders[0], filter: { $bad: 1 } }], opts: { conflict } })
      expect(f.state).toBe('error')
      expect(f.error).toMatch(/Cannot read the source, .*target was not (emptied|dropped).*\$bad/)
      expect(await h.b.db(TARGET).collection('orders').countDocuments()).toBe(2)
    }
  })

  it('is refused on a read-only connection', async () => {
    const ro = (await h.mgr.connect({ ...parseUri(h.uriB), name: 'Prod', readOnly: true })).connId
    for (const conflict of ['empty', 'drop', 'newIds'] as const)
      await expect(h.copies.start(h.request({ target: { connId: ro, db: TARGET }, items: orders, opts: { conflict } }))).rejects.toThrow(/read-only connection/)
    expect(await h.b.db(TARGET).collection('orders').countDocuments()).toBe(2)
  })
})

describe('new _ids', () => {
  it('changes only _id, in its place', () => {
    const doc = asBuffer(BSON.serialize({ z: 1, _id: 'old', '7': 2, n: { _id: 5 } }))
    const next = withNewId(doc)
    expect(readId(next)).toBeInstanceOf(ObjectId)
    const [x, y] = [BSON.deserialize(doc), BSON.deserialize(next)]
    expect(Object.keys(y)).toEqual(Object.keys(x))
    expect({ ...y, _id: 0 }).toEqual({ ...x, _id: 0 })
    // Everything around the _id is the same bytes.
    const at = next.indexOf('_id')
    expect(next.subarray(4, at - 1).equals(doc.subarray(4, at - 1))).toBe(true)
    expect(next.subarray(at + 4 + 12).equals(doc.subarray(doc.indexOf('old\0') + 4))).toBe(true)
    expect(Object.keys(BSON.deserialize(withNewId(asBuffer(BSON.serialize({ a: 1 })))))).toEqual(['_id', 'a'])
  })

  it('adds every document again to an existing collection', async () => {
    await seedTarget()
    const f = await h.copy({ target: into(), items: orders, opts: { conflict: 'newIds', indexes: false } })
    expect(f.message).toBe('300 documents copied')
    expect(await h.b.db(TARGET).collection('orders').countDocuments()).toBe(302)
    const d = (await h.b.db(TARGET).collection('orders').findOne({ z: 5 }))!
    expect(d._id).toBeInstanceOf(ObjectId)
    expect(Object.keys(d)).toEqual(['_id', 'z', 'total', 'a'])
    // A new collection keeps its _ids.
    await h.copy({ target: into('newids'), items: orders, opts: { conflict: 'newIds' } })
    expect(await rawHex(h.b, 'newids', 'orders')).toEqual(await rawHex(h.a, 'shop', 'orders'))
  })
})

describe('a choice per collection', () => {
  it('overrides the general one', async () => {
    await seedTarget()
    await h.b.db(TARGET).collection('people').insertOne({ _id: 9 as never })
    const items = (conflict?: CopyConflict): { source: string; target: string; conflict?: CopyConflict }[] => [{ ...orders[0], conflict }, { source: 'people', target: 'people' }]
    // One collection without a choice of its own still stops a copy with "abort".
    await expect(h.copies.start(h.request({ target: into(), items: items('merge') }))).rejects.toThrow('Already in policies: people.')
    const f = await h.copy({ target: into(), items: items('empty'), opts: { conflict: 'merge' } })
    expect(f.state, f.error).toBe('done')
    expect(await h.b.db(TARGET).collection('orders').countDocuments()).toBe(300)
    expect(await h.b.db(TARGET).collection('people').countDocuments()).toBe(2)
  })
})

describe('dropping the target', () => {
  /** The target server refuses to create collections with a validator. */
  const refusing = (): MongoClient =>
    patched(h.b, {
      db: (n: string) => {
        const db = h.b.db(n)
        return patched(db, {
          createCollection: async (c: string, o?: Doc) => {
            if (o?.validator) throw new MongoServerError({ message: 'validator not supported here', code: 115 })
            return db.createCollection(c, o as never)
          }
        })
      }
    })

  it('is not done when the collection could not be created again', async () => {
    await seedTarget()
    const f = await h.copy({ target: into(), items: [...orders, { source: 'people', target: 'people' }], opts: { conflict: 'drop' } }, h.over({ get: (id) => (id === h.connB ? refusing() : h.mgr.get(id)) }))
    expect(f.state).toBe('done')
    expect(f.message).toMatch(/1 collection failed/)
    expect(f.problem).toBe('Cannot create policies.orders on the target, so the target was not dropped: validator not supported here')
    expect(await h.b.db(TARGET).collection('orders').countDocuments()).toBe(2)
    expect(await h.b.db(TARGET).collection('people').countDocuments()).toBe(1)
    expect(await leftovers(h.b, TARGET)).toEqual([])
  })

  it('is not done for a user who may not create collections', async () => {
    const locked = await MongoMemoryServer.create({ auth: { enable: true, customRootName: 'root', customRootPwd: 'rootpw' } })
    const admin = await MongoClient.connect(locked.getUri(), { auth: { username: 'root', password: 'rootpw' }, authSource: 'admin' })
    try {
      const rights = (coll: string, actions: string[]): Doc => ({ resource: { db: 'shop', collection: coll }, actions })
      const all = ['find', 'insert', 'remove', 'update', 'dropCollection', 'createIndex', 'listIndexes', 'collStats']
      await admin.db('admin').command({ createRole: 'noCreate', privileges: [rights('', ['listCollections', 'listIndexes']), rights('orders', all)], roles: [] })
      await admin.db('admin').command({ createRole: 'thisOne', privileges: [rights('', ['listCollections', 'listIndexes']), rights('orders', [...all, 'createCollection'])], roles: [] })
      const connect = async (user: string, role: string): Promise<string> => {
        await admin.db('admin').command({ createUser: user, pwd: 'pw', roles: [role] })
        const cfg = parseUri(locked.getUri().replace('mongodb://', `mongodb://${user}:pw@`))
        return (await h.mgr.connect({ ...cfg, auth: { ...cfg.auth, authSource: 'admin' } })).connId
      }
      await admin.db('shop').collection('orders').insertOne({ _id: 'mine' as never })
      const no = await h.copy({ target: { connId: await connect('no', 'noCreate'), db: 'shop' }, items: orders, opts: { conflict: 'drop' } })
      expect(no.state).toBe('error')
      expect(no.error).toMatch(/^Cannot create shop\.orders on the target, so the target was not dropped: not authorized/)
      expect(await admin.db('shop').collection('orders').countDocuments()).toBe(1)
      // The right may be given for this one name only; the check under another name then proves nothing.
      const yes = await h.copy({ target: { connId: await connect('yes', 'thisOne'), db: 'shop' }, items: orders, opts: { conflict: 'drop' } })
      expect(yes.state, yes.error).toBe('done')
      expect(await admin.db('shop').collection('orders').countDocuments()).toBe(300)
    } finally {
      await admin.close()
      await locked.stop()
    }
  })

  it('checks a view the same way before it replaces it', async () => {
    await h.a.db('views').createCollection('v', { viewOn: 'x', pipeline: [{ $sort: new Map([['b', 1], ['10', 1], ['2', 1]]) }] as never })
    await h.b.db('views').createCollection('v', { viewOn: 'mine', pipeline: [] })
    const f = await h.copy({ source: { connId: h.connA, db: 'views' }, target: into('views'), opts: { conflict: 'replace' } })
    expect(f.message).toMatch(/1 view/)
    // The order of a $sort is part of its meaning, also with names that look like numbers.
    const stored = asBuffer((await h.b.db('views').listCollections({ name: 'v' }, { raw: true }).next()) as never)
    expect(stored.includes(Buffer.from('\x10b\0\x01\0\0\0\x10' + '10\0\x01\0\0\0\x10' + '2\0', 'latin1'))).toBe(true)
  })
})

describe('storage engine options', () => {
  const zstd = { wiredTiger: { configString: 'block_compressor=zstd' } }

  it('are copied when they say something', () => {
    expect(creationOptions({ storageEngine: zstd })).toEqual({ storageEngine: zstd })
    expect(creationOptions({ storageEngine: {}, indexOptionDefaults: {} })).toEqual({})
  })

  it('reach the target, or are left out with a line in the log', async () => {
    await h.a.db('engine').createCollection('c', { storageEngine: zstd })
    await h.a.db('engine').collection('c').insertOne({ _id: 1 as never })
    const src = { connId: h.connA, db: 'engine' }
    await h.copy({ source: src, target: into('engine1') })
    expect((await optionsOf(h.b, 'engine1', 'c'))?.storageEngine).toEqual(zstd)
    const picky = patched(h.b, {
      db: (n: string) => {
        const db = h.b.db(n)
        return patched(db, {
          createCollection: async (c: string, o?: Doc) => {
            if (o?.storageEngine) throw new MongoServerError({ message: 'storageEngine is not allowed', code: 8000 })
            return db.createCollection(c, o as never)
          }
        })
      }
    })
    const f = await h.copy({ source: src, target: into('engine2') }, h.over({ get: (id) => (id === h.connB ? picky : h.mgr.get(id)) }))
    expect(f.message).toBe('1 document copied')
    expect(f.problems).toBeUndefined()
    expect(logText(f)).toContain('engine2.c: created without storage settings the target does not take (storageEngine: storageEngine is not allowed)')
  })
})

describe('a sharded target', () => {
  // No mongos can be started here, so its answers are played: what it says about itself, its config database and shardCollection.
  const cluster = (o: { collections?: Doc[] | 'denied'; tags?: Doc[]; sharded?: boolean; shard?: (cmd: Doc) => void }): { client: MongoClient; sent: Doc[] } => {
    const sent: Doc[] = []
    const denied = new MongoServerError({ message: 'not authorized on config', code: 13 })
    const raw = (d: Doc): unknown => asBuffer(BSON.serialize(d))
    const client = patched(h.b, {
      db: (n: string) => {
        const db = h.b.db(n)
        if (n === 'config')
          return {
            collection: (c: string) => ({
              findOne: async (f: Doc) => {
                if (c !== 'collections') return null
                if (o.collections === 'denied') throw denied
                const hit = (o.collections ?? []).find((d) => ((f._id as { $in: unknown[] }).$in ?? []).includes((d instanceof Map ? d.get('_id') : d._id) as never))
                return hit ? raw(hit) : null
              },
              find: () => ({ toArray: async () => (o.tags ?? []).map(raw) })
            })
          }
        return patched(db, {
          command: async (cmd: Doc, opts?: never) => {
            if (cmd.hello) return { ...(await db.command(cmd)), msg: 'isdbgrid', setName: undefined }
            if (cmd.shardCollection || cmd.updateZoneKeyRange) {
              sent.push(cmd)
              o.shard?.(cmd)
              return { ok: 1 }
            }
            if (cmd.collStats) return { ...(await db.command(cmd)), sharded: o.sharded }
            return db.command(cmd, opts)
          }
        })
      }
    })
    return { client, sent }
  }
  const key = new Map<string, unknown>([
    ['region', 1],
    ['10', 1],
    ['2', 'hashed']
  ])
  const entry = (db: string): Doc => new Map<string, unknown>([['_id', `${db}.orders`], ['key', key], ['unique', false], ['noBalance', true]]) as never
  const drop = (client: MongoClient, db: string): ReturnType<CopyHarness['copy']> =>
    h.copy({ target: into(db), items: orders, opts: { conflict: 'drop' } }, h.over({ get: (id) => (id === h.connB ? client : h.mgr.get(id)) }))

  it('is sharded again with the same key and zones after a drop', async () => {
    await seedTarget('sharded')
    const { client, sent } = cluster({ collections: [entry('sharded')], tags: [{ ns: 'sharded.orders', min: { region: 1 }, max: { region: 5 }, tag: 'EU' }] })
    const check = await h.over({ get: (id) => (id === h.connB ? client : h.mgr.get(id)) }).checkTarget({ connId: h.connA, db: 'shop' }, into('sharded'), ['orders'])
    expect(check.found.find((f) => f.name === 'orders')).toEqual({ name: 'orders', type: 'collection', count: 2, shardKey: '{ region: 1, 10: 1, 2: "hashed" }' })
    const f = await drop(client, 'sharded')
    expect(f.state, f.error).toBe('done')
    // First tried on an empty collection of another name, then done.
    expect(sent.map((c) => c.shardCollection ?? c.updateZoneKeyRange)).toEqual([expect.stringMatching(/^sharded\.shardwise_check_/), 'sharded.orders', 'sharded.orders'])
    expect([...(sent[1].key as Map<string, unknown>).keys()]).toEqual(['region', '10', '2'])
    expect(sent[2].zone).toBe('EU')
    expect(logText(f)).toMatch(/Sharded sharded\.orders again by \{ region: 1, 10: 1, 2: "hashed" \}\nsharded\.orders: balancing was turned off for it; not carried over/)
    expect(await h.b.db('sharded').collection('orders').countDocuments()).toBe(300)
    expect(await leftovers(h.b, 'sharded')).toEqual([])
  })

  it('is not dropped when it could not be sharded again', async () => {
    await seedTarget('sharded')
    const no = cluster({
      collections: [entry('sharded')],
      shard: () => {
        throw new MongoServerError({ message: 'sharding not enabled', code: 118 })
      }
    })
    const f = await drop(no.client, 'sharded')
    expect(f.problem).toMatch(/^Cannot create sharded\.orders on the target, so the target was not dropped: sharding not enabled/)
    expect(await h.b.db('sharded').collection('orders').countDocuments()).toBe(2)
    const hidden = await drop(cluster({ collections: 'denied', sharded: true }).client, 'sharded')
    expect(hidden.problem).toMatch(/shard key cannot be read.*the target was not dropped.*Empty the target/)
    expect(await h.b.db('sharded').collection('orders').countDocuments()).toBe(2)
    // Without rights on "config" the statistics can still say that it is not sharded.
    const plain = await drop(cluster({ collections: 'denied', sharded: false }).client, 'sharded')
    expect(plain.state, plain.error).toBe('done')
    expect(await h.b.db('sharded').collection('orders').countDocuments()).toBe(300)
  })
})

describe('changes by someone else during the copy', () => {
  /** Runs `act` once, as soon as the first documents have been written. */
  const during = (act: () => Promise<unknown>): MongoClient => {
    let once: Promise<unknown> | null = null
    return patched(h.b, {
      db: (n: string) =>
        patched(h.b.db(n), {
          collection: (c: string) => {
            const coll = h.b.db(n).collection(c)
            return patched(coll, {
              initializeUnorderedBulkOp: (...a: unknown[]) => {
                const bulk = coll.initializeUnorderedBulkOp(...(a as []))
                const execute = bulk.execute.bind(bulk)
                bulk.execute = async (...x) => {
                  const r = await execute(...x)
                  await (once ??= act())
                  return r
                }
                return bulk
              }
            })
          }
        })
    })
  }
  const run = (client: MongoClient, db: string, conflict: CopyConflict = 'abort'): ReturnType<CopyHarness['copy']> =>
    h.copy({ target: into(db), items: orders, opts: { conflict, batchSize: 100 } }, h.over({ get: (id) => (id === h.connB ? client : h.mgr.get(id)) }))

  it('deleted documents and a dropped collection are reported', async () => {
    const f = await run(
      during(() => h.b.db('gone').collection('orders').deleteMany({ _id: { $lt: 10 } as never })),
      'gone'
    )
    expect(f.state).toBe('done')
    expect(f.problems).toBe(1)
    expect(f.problem).toMatch(/^gone\.orders holds \d+ documents, expected 300: something else deleted documents/)
    const g = await run(
      during(() => h.b.db('gone2').collection('orders').drop()),
      'gone2'
    )
    // Its count and its identity are both wrong; it is still one collection.
    expect(g.problems).toBe(1)
    expect(g.message).toMatch(/, 1 collection changed by something else$/)
    expect(logText(g)).toMatch(/gone2\.orders was dropped/)
  })

  it('documents added to a live target are only noted', async () => {
    await seedTarget('live')
    const f = await run(
      during(() => h.b.db('live').collection('orders').insertOne({ _id: 'late' as never })),
      'live',
      'merge'
    )
    expect(f.problems).toBeUndefined()
    expect(logText(f)).toMatch(/live\.orders holds 302 documents, expected 301: something else wrote to it/)
  })
})

describe('is it the same server?', () => {
  /** Hides what tells servers apart, as an old server or a proxy in between does. */
  const vague = (c: MongoClient, more: Doc = {}): MongoClient =>
    patched(c, {
      db: (n: string) => {
        const db = c.db(n)
        return n !== 'admin' ? db : patched(db, { command: async (cmd: Doc, o?: never) => (cmd.hello ? { ok: 1, isWritablePrimary: true, ...more } : db.command(cmd, o)) })
      }
    })
  /** A list of collections with another `info`, which holds the UUID. */
  const withInfo = <T extends { toArray(): Promise<object[]>; next(): Promise<object | null> }>(cur: T, info: Doc): T =>
    patched(cur, {
      toArray: async () => (await cur.toArray()).map((x) => ({ ...x, info })),
      next: async () => {
        const x = await cur.next()
        return x && { ...x, info }
      }
    })
  const twice = async (): Promise<MongoClient> => MongoClient.connect(h.uriA)

  it('a clone restored from a snapshot is another server, the same one behind a second connection is not', async () => {
    await h.a.db('twin').collection('c').insertMany([{ _id: 1 }, { _id: 2 }] as never)
    await h.b.db('twin').collection('c').insertMany([{ _id: 7 }] as never)
    expect(await deploymentRelation(vague(h.a), vague(h.b))).toBe('unknown')
    const same = { source: { connId: h.connA, db: 'twin' }, target: { connId: h.connB, db: 'twin' } }
    // Collections with equal UUIDs on both sides, as after a restored snapshot.
    const twin = (c: MongoClient): MongoClient =>
      patched(vague(c), {
        db: (n: string) => {
          const db = vague(c).db(n)
          return patched(db, {
            listCollections: (f: Doc, o?: never) => {
              const cur = db.listCollections(f, o)
              return withInfo(cur, { uuid: 'equal' })
            }
          })
        }
      })
    const f = await h.copy({ ...same, opts: { conflict: 'empty' } }, h.over({ get: (id) => twin(id === h.connB ? h.b : h.a) }))
    expect(f.state, f.error).toBe('done')
    expect(await h.b.db('twin').collection('c').countDocuments()).toBe(2)
    // Really the same server: refused, and nothing is lost.
    const again = await twice()
    try {
      const copies = h.over({ get: (id) => vague(id === h.connB ? again : h.a) })
      for (const conflict of ['drop', 'empty', 'replace', 'newIds'] as const) await expect(copies.start(h.request({ ...same, opts: { conflict } }))).rejects.toThrow(/onto itself/)
      expect(await h.a.db('twin').collection('c').countDocuments()).toBe(2)
      expect(await leftovers(h.a, 'twin')).toEqual([])
    } finally {
      await again.close()
    }
  })

  it('when it cannot be found out, only merging is allowed', async () => {
    await h.a.db('fog').collection('c').insertMany([{ _id: 1 }, { _id: 2 }] as never)
    const again = await twice()
    // A target user who may not create collections, and no UUIDs.
    const blind = (c: MongoClient): MongoClient =>
      patched(vague(c), {
        db: (n: string) => {
          const db = vague(c).db(n)
          return patched(db, {
            createCollection: async () => {
              throw new MongoServerError({ message: 'not authorized', code: 13 })
            },
            listCollections: (f: Doc, o?: never) => {
              const cur = db.listCollections(f, o)
              return withInfo(cur, {})
            }
          })
        }
      })
    try {
      const copies = h.over({ get: (id) => blind(id === h.connB ? again : h.a) })
      const same = { source: { connId: h.connA, db: 'fog' }, target: { connId: h.connB, db: 'fog' } }
      for (const conflict of ['drop', 'empty', 'replace', 'newIds'] as const) await expect(copies.start(h.request({ ...same, opts: { conflict } }))).rejects.toThrow(/Cannot tell whether both connections reach the same server/)
      const f = await h.copy({ ...same, opts: { conflict: 'merge' } }, copies)
      expect(f.message).toMatch(/^0 documents copied, 2 duplicates skipped/)
      expect(await h.a.db('fog').collection('c').countDocuments()).toBe(2)
    } finally {
      await again.close()
    }
  })

  it('does not take member names or equal cluster ids as proof, and looks for a trace of the target in the source', async () => {
    const mongos = (c: MongoClient, id: string): MongoClient => {
      const v = vague(c, { msg: 'isdbgrid' })
      return patched(v, { db: (n: string) => (n === 'config' ? { collection: () => ({ findOne: async () => ({ clusterId: id }) }) } : v.db(n)) })
    }
    expect(await deploymentRelation(mongos(h.a, 'x'), mongos(h.b, 'x'))).toBe('unknown')
    expect(await deploymentRelation(mongos(h.a, 'x'), mongos(h.b, 'y'))).toBe('different')
    const set = (hosts: string[]): Doc => ({ setName: 'rs', hosts, isWritablePrimary: false })
    expect(await deploymentRelation(vague(h.a, set(['a:1', 'b:1'])), vague(h.b, set(['c:1', 'd:1'])))).toBe('unknown')
    expect(await deploymentRelation(vague(h.a, set(['a:1'])), vague(h.b, { ...set(['a:1']), setName: 'other' }))).toBe('different')
    expect(await probeDeployment(h.a, h.b, 'probe')).toBe('different')
    expect(await probeDeployment(h.a, h.a, 'probe')).toBe('same')
    // A secondary may simply not have it yet.
    expect(await probeDeployment(vague(h.a, { isWritablePrimary: false }), h.b, 'probe')).toBe('unknown')
    expect(await leftovers(h.b, 'probe')).toEqual([])
  })
})

describe('a target that appears after the check', () => {
  it('is not touched', async () => {
    await h.b.db('late').dropDatabase()
    let asked = 0
    const client = patched(h.b, {
      db: (n: string) => {
        const db = h.b.db(n)
        return patched(db, {
          listCollections: (f: Doc, o?: never) => {
            const cur = db.listCollections(f, o)
            // Created between the check at the start and the copy itself.
            return patched(cur, {
              toArray: async () => {
                if (++asked === 2) await h.b.db('late').collection('orders').insertOne({ _id: 'theirs' as never })
                return cur.toArray()
              }
            })
          }
        })
      }
    })
    const f = await h.copy({ target: into('late'), items: orders }, h.over({ get: (id) => (id === h.connB ? client : h.mgr.get(id)) }))
    expect(asked).toBeGreaterThan(1)
    expect(f.problem).toMatch(/late\.orders exists by now/)
    expect(await h.b.db('late').collection('orders').countDocuments()).toBe(1)
  })
})

describe('plan and target check', () => {
  it('names system collections and explains a missing right', async () => {
    await h.a.db('sys').collection('c').insertOne({ _id: 1 as never })
    await h.a.db('sys').command({ profile: 2 })
    await h.a.db('sys').collection('c').findOne()
    await h.a.db('sys').command({ profile: 0 })
    const plan = await h.copies.plan(h.request({ source: { connId: h.connA, db: 'sys' }, target: into('sys') }))
    expect(plan.systemCollections).toEqual(['system.profile'])
    expect(plan.entries.map((e) => e.source)).toEqual(['c'])
    await h.b.db('sys').collection('c').insertMany([{}, {}, {}])
    const check = await h.copies.checkTarget({ connId: h.connA, db: 'sys' }, into('sys'), ['c', 'nope'])
    expect(check).toEqual({ names: ['c'], found: [{ name: 'c', type: 'collection', count: 3 }], sameServer: 'different' })

    const locked = await MongoMemoryServer.create({ auth: { enable: true, customRootName: 'root', customRootPwd: 'rootpw' } })
    const admin = await MongoClient.connect(locked.getUri(), { auth: { username: 'root', password: 'rootpw' }, authSource: 'admin' })
    try {
      await admin.db('admin').command({ createUser: 'nobody', pwd: 'pw', roles: [{ role: 'read', db: 'else' }] })
      const cfg = parseUri(locked.getUri().replace('mongodb://', 'mongodb://nobody:pw@'))
      const conn = (await h.mgr.connect({ ...cfg, auth: { ...cfg.auth, authSource: 'admin' } })).connId
      await expect(h.copies.plan(h.request({ source: { connId: conn, db: 'shop' } }))).rejects.toThrow(/user of the source connection may not list the collections of "shop"\. It needs the role "read"/)
      await expect(h.copies.checkTarget({ connId: h.connA, db: 'shop' }, { connId: conn, db: 'shop' }, [])).rejects.toThrow(/target connection.*"readWrite"/)
    } finally {
      await admin.close()
      await locked.stop()
    }
  })
})
