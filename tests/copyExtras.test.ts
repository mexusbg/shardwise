import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { BSON, Decimal128, Double, Int32, Long, MongoClient } from 'mongodb'
import type { Doc } from '@shared/api'
import type { CopyResultRequest, CopyResultSource } from '@shared/copyApi'
import { parseUri } from '@shared/connection'
import { asBuffer, orderedDoc } from '../src/main/mongo/rawBson'
import { copyHarness, logText, rawHex } from './helpers/copyHarness'
import type { CopyHarness } from './helpers/copyHarness'

let h: CopyHarness
beforeAll(async () => {
  h = await copyHarness()
  await h.a
    .db('shop')
    .collection('orders')
    .insertMany(Array.from({ length: 500 }, (_, i) => ({ _id: i, total: 499 - i, who: `c${i % 5}`, big: Long.fromNumber(i) })) as never)
})
afterAll(() => h?.close())

describe('users and roles', () => {
  let auth: MongoMemoryServer
  let root: MongoClient
  let conn: string

  beforeAll(async () => {
    auth = await MongoMemoryServer.create({ auth: { enable: true, customRootName: 'root', customRootPwd: 'rootpw' } })
    root = await MongoClient.connect(auth.getUri(), { auth: { username: 'root', password: 'rootpw' }, authSource: 'admin' })
    const cfg = parseUri(auth.getUri().replace('mongodb://', 'mongodb://root:rootpw@'))
    conn = (await h.mgr.connect({ ...cfg, auth: { ...cfg.auth, authSource: 'admin' } })).connId
    const s = root.db('src')
    await s.collection('c').insertOne({ _id: 1 as never })
    await s.command({ createRole: 'base', privileges: [{ resource: { db: 'src', collection: 'c' }, actions: ['find'] }], roles: [] })
    await s.command({ createRole: 'above', privileges: [], roles: ['base'], authenticationRestrictions: [{ clientSource: ['127.0.0.1'] }] })
    await s.command({ createUser: 'anna', pwd: 'old', roles: ['above', 'readWrite'], customData: { team: 'x' }, authenticationRestrictions: [{ clientSource: ['127.0.0.1'] }], mechanisms: ['SCRAM-SHA-256'] })
    await s.command({ createUser: 'bert', pwd: 'old', roles: ['read'] })
    await s.command({ createUser: 'cora', pwd: 'old', roles: ['read'] })
  })
  afterAll(async () => {
    await root?.close()
    await auth?.stop()
  })

  it('copies custom roles first, then the users that got a new password', async () => {
    await root.db('dst').command({ createUser: 'cora', pwd: 'hers', roles: [] })
    const sides = { source: { connId: conn, db: 'src' }, target: { connId: conn, db: 'dst' } }
    const plan = await h.copies.securityPlan(sides.source, sides.target)
    expect(plan.roles.map((r) => r.role).sort()).toEqual(['above', 'base'])
    expect(plan.users).toEqual([
      { user: 'anna', roles: expect.stringContaining('above'), exists: false },
      { user: 'bert', roles: 'read', exists: false },
      { user: 'cora', roles: 'read', exists: true }
    ])
    const security = { roles: true, users: [{ user: 'anna', password: 'brandnew' }, { user: 'cora', password: 'x' }] }
    const f = await h.copy({ ...sides, security })
    expect(f.state, f.error).toBe('done')
    expect(f.message).toBe('1 document copied, 2 roles, 1 user, 1 user or role already there')
    const log = logText(f)
    expect(log.indexOf('Created role base')).toBeLessThan(log.indexOf('Created role above'))
    expect(log.indexOf('Created role above')).toBeLessThan(log.indexOf('Created user anna'))
    expect(log).toContain('Users without a new password were not copied: bert')
    expect(JSON.stringify(f)).not.toContain('brandnew')

    const base = (await root.db('dst').command({ rolesInfo: 'base', showPrivileges: true })).roles[0]
    expect(base.privileges).toEqual([{ resource: { db: 'dst', collection: 'c' }, actions: ['find'] }])
    const anna = (await root.db('dst').command({ usersInfo: { user: 'anna', db: 'dst' }, showAuthenticationRestrictions: true })).users[0]
    expect(anna.roles).toEqual(expect.arrayContaining([{ role: 'above', db: 'dst' }, { role: 'readWrite', db: 'dst' }]))
    expect(anna.customData).toEqual({ team: 'x' })
    expect(anna.mechanisms).toEqual(['SCRAM-SHA-256'])
    // Where she may sign in from must not get lost, or the copy would be open wider than the original.
    expect(JSON.stringify(anna.authenticationRestrictions)).toContain('127.0.0.1')
    const c = await MongoClient.connect(auth.getUri(), { auth: { username: 'anna', password: 'brandnew' }, authSource: 'dst' })
    expect(await c.db('dst').collection('c').countDocuments()).toBe(1)
    await c.close()
  })

  it('reports what the target refuses and what may not be read', async () => {
    await root.db('admin').command({ createUser: 'reader', pwd: 'pw', roles: [{ role: 'readWrite', db: 'src' }, { role: 'readWrite', db: 'dst2' }] })
    const cfg = parseUri(auth.getUri().replace('mongodb://', 'mongodb://reader:pw@'))
    const reader = (await h.mgr.connect({ ...cfg, auth: { ...cfg.auth, authSource: 'admin' } })).connId
    const f = await h.copy({ source: { connId: reader, db: 'src' }, target: { connId: reader, db: 'dst2' }, security: { roles: true, users: [] } })
    expect(f.state).toBe('done')
    expect(f.problems).toBe(1)
    expect(f.problem).toMatch(/^Users and roles not copied: Not authorized on "src"/)
    expect(await root.db('dst2').collection('c').countDocuments()).toBe(1)
    // The documents of the database can stay where they are.
    const only = await h.copy({ source: { connId: conn, db: 'src' }, target: { connId: conn, db: 'dst3' }, items: [], security: { roles: true, users: [] } })
    expect(only.message).toBe('2 roles')
  })
})

describe('copying single indexes', () => {
  it('creates the chosen ones on another server, with their field order', async () => {
    const orders = h.a.db('shop').collection('orders')
    await orders.createIndex(new Map([['who', 1], ['10', 1], ['2', -1]]) as never, { name: 'odd' })
    await orders.createIndex({ total: 1 }, { name: 'total', partialFilterExpression: { total: { $gt: 5 } } })
    await orders.createIndex({ who: 1 }, { name: 'who' })
    const target = { connId: h.connB, db: 'idx', coll: 'orders' }
    const run = async (names: string[], to = target): ReturnType<CopyHarness['wait']> => h.wait(await h.copies.startIndexes({ source: { connId: h.connA, db: 'shop', coll: 'orders' }, names, target: to }))
    const f = await run(['odd', 'total'])
    expect(f.state, f.error).toBe('done')
    expect(f.message).toBe('2 indexes created')
    const list = await h.b.db('idx').collection('orders').listIndexes({ raw: true }).toArray()
    const names = list.map((i) => BSON.deserialize(i as never).name)
    expect(names).toEqual(['_id_', 'odd', 'total'])
    expect(asBuffer(list[1] as never).includes(Buffer.from('\x10who\0\x01\0\0\0\x10' + '10\0\x01\0\0\0\x10' + '2\0\xff\xff\xff\xff', 'latin1'))).toBe(true)
    expect((await run(['odd', 'who'])).message).toBe('1 index created, 1 already there')

    // A default collation of the target must not slip into an index that has none.
    await h.b.db('idx').createCollection('coll', { collation: { locale: 'de' } })
    await run(['who'], { ...target, coll: 'coll' })
    expect((await h.b.db('idx').collection('coll').listIndexes().toArray()).find((i) => i.name === 'who')?.collation).toBeUndefined()

    await h.b.db('idx').collection('clash').createIndex({ other: 1 }, { name: 'who' })
    const c = await run(['who', 'total'], { ...target, coll: 'clash' })
    expect(c.message).toBe('1 index created, 1 not created')
    expect(c.problem).toMatch(/^clash: index who not created: /)

    await expect(run(['nope'])).rejects.toThrow('No longer on orders: nope')
    await expect(run(['_id_'])).rejects.toThrow(/its own _id index/)
    const ro = (await h.mgr.connect({ ...parseUri(h.uriB), name: 'Prod', readOnly: true })).connId
    await expect(run(['who'], { ...target, connId: ro })).rejects.toThrow(/read-only connection/)
  })
})

describe('copying a result', () => {
  type Over = Partial<Omit<CopyResultRequest, 'source'>>
  const start = (source: Partial<CopyResultSource>, coll: string, o: Over = {}): Promise<string> =>
    h.copies.startResult({ source: { connId: h.connA, db: 'shop', coll: 'orders', ...source } as CopyResultSource, target: { connId: h.connB, db: 'res', coll }, conflict: 'abort', ...o })
  const run = async (source: Partial<CopyResultSource>, coll: string, o: Over = {}): ReturnType<CopyHarness['wait']> => h.wait(await start(source, coll, o))
  const docs = (coll: string): Promise<Doc[]> => h.b.db('res').collection(coll).find().toArray() as Promise<Doc[]>

  it('of a query: filter, projection, sort, skip and limit, in the order of the sort', async () => {
    const f = await run({ kind: 'find', filter: { who: 'c1' }, projection: { total: 1, big: 1 }, sort: { total: 1 }, skip: 2, limit: 50 }, 'found', { batchSize: 7 })
    expect(f.state, f.error).toBe('done')
    expect(f.message).toBe('50 documents copied')
    const got = await docs('found')
    expect(got.map((d) => d.total)).toEqual(Array.from({ length: 50 }, (_, i) => 3 + (i + 2) * 5))
    expect(Object.keys(got[0])).toEqual(['_id', 'total', 'big'])
    expect((await h.b.db('res').collection('found').findOne({}, { promoteValues: false }))!.big).toBeInstanceOf(Long)
    expect(logText(f)).toMatch(/collection orders: filter \{"who":"c1"\}, projection .*, sort .*, skip 2, limit 50/)
  })

  it('of a pipeline, into a new and an existing collection', async () => {
    const pipeline = [{ $group: { _id: '$who', n: { $sum: 1 } } }, { $sort: { _id: -1 } }]
    expect((await run({ kind: 'aggregate', pipeline }, 'grouped')).message).toBe('5 documents copied')
    expect(await docs('grouped')).toEqual(['c4', 'c3', 'c2', 'c1', 'c0'].map((_id) => ({ _id, n: 100 })))
    await expect(start({ kind: 'aggregate', pipeline }, 'grouped')).rejects.toThrow('Already in res: grouped')
    await h.b.db('res').collection('grouped').createIndex({ n: 1 })
    expect((await run({ kind: 'aggregate', pipeline }, 'grouped', { conflict: 'replace' })).done).toBe(5)
    expect((await run({ kind: 'aggregate', pipeline }, 'grouped', { conflict: 'empty' })).message).toBe('5 documents copied')
    expect(await h.b.db('res').collection('grouped').listIndexes().toArray()).toHaveLength(2)
    expect((await run({ kind: 'aggregate', pipeline }, 'grouped', { conflict: 'newIds' })).message).toBe('5 documents copied')
    expect(await docs('grouped')).toHaveLength(10)
  })

  it('says that documents with the same _id in the result are missing, unless they get new ones', async () => {
    await h.a.db('shop').collection('lists').insertOne({ _id: 1 as never, items: [1, 2, 3] })
    const pipeline = [{ $unwind: '$items' }]
    const f = await run({ kind: 'aggregate', coll: 'lists', pipeline }, 'unwound')
    expect(f.message).toBe('1 document copied, 2 failed')
    expect(f.problems).toBe(2)
    expect((await run({ kind: 'aggregate', coll: 'lists', pipeline }, 'unwound2', { conflict: 'newIds' })).message).toBe('3 documents copied')
  })

  it('does not touch the target when the query is wrong, and refuses pipelines that write', async () => {
    await h.b.db('res').collection('keep').insertOne({ _id: 'mine' as never })
    for (const conflict of ['drop', 'empty'] as const) {
      const f = await run({ kind: 'aggregate', pipeline: [{ $nope: 1 }] }, 'keep', { conflict })
      expect(f.state).toBe('error')
      expect(f.error).toMatch(/\$nope/)
    }
    expect(await docs('keep')).toEqual([{ _id: 'mine' }])
    // The index hint goes to the server, which knows no such index.
    expect((await run({ kind: 'aggregate', pipeline: [{ $match: {} }], hint: 'missing_1' }, 'hinted')).state).toBe('error')
    await expect(start({ kind: 'aggregate', pipeline: [{ $match: {} }, { $out: 'x' }] }, 'x')).rejects.toThrow(/\(\$out\)/)
    const ro = (await h.mgr.connect({ ...parseUri(h.uriB), name: 'Prod', readOnly: true })).connId
    await expect(start({ kind: 'find' }, 'x', { target: { connId: ro, db: 'res', coll: 'x' } })).rejects.toThrow(/read-only connection/)
  })

  it('refuses to write into what the query reads', async () => {
    const self = { connId: h.connA, db: 'shop' }
    await h.a.db('shop').createCollection('view', { viewOn: 'orders', pipeline: [] })
    const go = (source: Partial<CopyResultSource>, coll: string): Promise<string> => start(source, coll, { target: { ...self, coll }, conflict: 'drop' })
    await expect(go({ kind: 'find' }, 'orders')).rejects.toThrow(/copied into itself/)
    await expect(go({ kind: 'find', coll: 'view' }, 'orders')).rejects.toThrow(/query reads shop\.orders/)
    await expect(go({ kind: 'aggregate', pipeline: [{ $lookup: { from: 'lists', pipeline: [], as: 'x' } }] }, 'lists')).rejects.toThrow(/query reads shop\.lists/)
    expect(await h.a.db('shop').collection('orders').countDocuments()).toBe(500)
  })
})

describe('time series', () => {
  it('every field of a measurement arrives byte for byte, also unusual values and documents without _id', async () => {
    await h.a.db('ts').createCollection('m', { timeseries: { timeField: 't', metaField: 'm', granularity: 'seconds' } })
    const t = (i: number): Date => new Date(Date.UTC(2024, 0, 1, 0, 0, i))
    const list: Doc[] = [
      { t: t(1), m: { host: 'a', '10': 1, '2': 1 }, _id: 1, dbl: new Double(1), i32: new Int32(1), i64: Long.fromNumber(1), dec: Decimal128.fromString('1.10') },
      { t: t(2), m: { host: 'a', '10': 1, '2': 1 }, _id: 2, nested: { b: 1, a: [1, { z: 1 }] }, nul: null, re: /a/i, dbl: new Double(2.5) },
      { t: t(3), m: 'plain', _id: 3, z: 1, a: 2, '7': 3 },
      { t: t(4), _id: 4, only: 'no meta' }
    ]
    await h.a.db('ts').collection('m').insertMany(list as never)
    await h.a.db('ts').command({ insert: 'm', documents: [{ t: t(5), v: 1 }] })
    const src = { source: { connId: h.connA, db: 'ts' }, target: { connId: h.connB, db: 'ts' } }
    const f = await h.copy(src)
    expect(f.state, f.error).toBe('done')
    expect(f.problems).toBeUndefined()
    // The server keeps measurements in columns and hands them out in an order of its own, so the fields of one
    // measurement are compared as a set; each field, nested ones included, has to be the same bytes.
    const fields = async (c: MongoClient): Promise<string[][]> =>
      (await c.db('ts').collection('m').find({}, { raw: true }).sort({ t: 1 }).toArray()).map((d) =>
        [...orderedDoc(asBuffer(d as never))].map(([k, v]) => asBuffer(BSON.serialize(new Map([[k, v]]) as never)).toString('hex')).sort()
      )
    const [x, y] = [await fields(h.a), await fields(h.b)]
    expect(y).toEqual(x)
    expect(y.map((d) => d.length)).toEqual([7, 7, 6, 3, 2])
    // There is no unique _id to merge by.
    const again = await h.copy({ ...src, opts: { conflict: 'replace' } })
    expect(logText(again)).toMatch(/ts\.m: a time series collection has no unique _id; every measurement is added/)
    expect(await h.b.db('ts').collection('m').countDocuments()).toBe(10)
    expect(await rawHex(h.b, 'ts', 'm')).toHaveLength(10)
  })
})
