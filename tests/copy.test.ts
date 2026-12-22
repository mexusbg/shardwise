import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, MongoServerError } from 'mongodb'
import { Int32, Long } from 'bson'
import type { Doc, JobProgress } from '@shared/api'
import type { CopyOptions, CopyRequest } from '@shared/copyApi'
import { parseUri } from '@shared/connection'
import { ConnectionManager } from '../src/main/mongo/manager'
import { Copies, creationOptions, isAccessError } from '../src/main/copy/copy'
import { asBuffer, writeRaw } from '../src/main/mongo/rawBson'

let serverA: MongoMemoryServer
let serverB: MongoMemoryServer
let a: MongoClient
let b: MongoClient
let mgr: ConnectionManager
let copies: Copies
let connA: string
let connB: string
const finals = new Map<string, JobProgress>()
const waiters = new Map<string, (p: JobProgress) => void>()
const onRunning = new Map<string, (p: JobProgress) => void>()

function wait(jobId: string): Promise<JobProgress> {
  const done = finals.get(jobId)
  if (done) return Promise.resolve(done)
  return new Promise((r) => waiters.set(jobId, r))
}

const OPTS: CopyOptions = { documents: true, indexes: true, collectionOptions: true, views: true, conflict: 'abort', batchSize: 100 }

function req(p: Partial<CopyRequest> & { opts?: Partial<CopyOptions> }): CopyRequest {
  return {
    source: { connId: connA, db: 'shop' },
    target: { connId: connB, db: 'shop' },
    ...p,
    options: { ...OPTS, ...p.opts }
  }
}

async function copy(r: CopyRequest): Promise<JobProgress> {
  const id = await copies.start(r)
  const f = await wait(id)
  expect(f.state, f.error ?? f.message).toBe('done')
  return f
}

async function all(c: MongoClient, db: string, coll: string): Promise<Doc[]> {
  return (await c.db(db).collection(coll).find({}, { promoteValues: false, promoteLongs: false }).sort({ _id: 1 }).toArray()) as Doc[]
}

async function info(c: MongoClient, db: string, coll: string): Promise<Doc | undefined> {
  return (await c.db(db).listCollections({ name: coll }).toArray())[0] as Doc | undefined
}

const products = (): Doc[] =>
  Array.from({ length: 250 }, (_, i) => ({ _id: i + 1, sku: `p-${i + 1}`, qty: new Int32(i), big: Long.fromNumber(i * 1e10), tags: i % 2 ? ['odd'] : ['even'], nested: { n: i } }))

beforeAll(async () => {
  serverA = await MongoMemoryServer.create()
  serverB = await MongoMemoryServer.create()
  a = await MongoClient.connect(serverA.getUri())
  b = await MongoClient.connect(serverB.getUri())
  mgr = new ConnectionManager()
  connA = (await mgr.connect(parseUri(serverA.getUri()))).connId
  connB = (await mgr.connect(parseUri(serverB.getUri()))).connId
  copies = new Copies(mgr, (p) => {
    if (p.state === 'running') return onRunning.get(p.jobId)?.(p)
    finals.set(p.jobId, p)
    waiters.get(p.jobId)?.(p)
  })
  const shop = a.db('shop')
  await shop.createCollection('products', {
    validator: { $jsonSchema: { bsonType: 'object', required: ['sku'] } },
    validationLevel: 'moderate',
    collation: { locale: 'en', strength: 2 }
  })
  await shop.collection('products').insertMany(products() as never)
  await shop.collection('products').createIndexes([
    { key: { sku: 1 }, name: 'sku_unique', unique: true },
    { key: { qty: -1, sku: 1 }, name: 'qty_sku', partialFilterExpression: { qty: { $gt: 5 } } },
    { key: { sku: 'text' }, name: 'sku_text', collation: { locale: 'simple' } }
  ])
  await shop.createCollection('log', { capped: true, size: 65536, max: 100 })
  await shop.collection('log').insertMany(Array.from({ length: 10 }, (_, i) => ({ i })))
  await shop.createCollection('metrics', { timeseries: { timeField: 't', metaField: 'm', granularity: 'minutes' } })
  await shop.collection('metrics').insertMany(Array.from({ length: 20 }, (_, i) => ({ t: new Date(Date.UTC(2024, 0, 1, 0, i)), m: { host: 'a' }, v: i })))
  await shop.createCollection('cheap', { viewOn: 'products', pipeline: [{ $match: { qty: { $lt: 10 } } }] })
  await shop.createCollection('cheapest', { viewOn: 'cheap', pipeline: [{ $match: { qty: { $lt: 3 } } }] })
  await shop.createCollection('empty')
})

afterAll(async () => {
  copies?.cancelAll()
  await mgr?.closeAll()
  await a?.close()
  await b?.close()
  await serverA?.stop()
  await serverB?.stop()
})

describe('creationOptions', () => {
  it('keeps supported options and drops derived bucketing', () => {
    const o = creationOptions({
      validator: { a: 1 },
      capped: false,
      size: 10,
      timeseries: { timeField: 't', granularity: 'hours', bucketMaxSpanSeconds: 2592000 },
      clusteredIndex: { v: 2, key: { _id: 1 }, unique: true, name: '_id_' },
      storageEngine: {}
    })
    expect(o).toEqual({ validator: { a: 1 }, capped: false, timeseries: { timeField: 't', granularity: 'hours' }, clusteredIndex: { key: { _id: 1 }, unique: true, name: '_id_' } })
  })
})

describe('plan', () => {
  it('lists collections first and views in dependency order', async () => {
    const plan = await copies.plan(req({ target: { connId: connB, db: 'planned' } }))
    const names = plan.entries.map((e) => e.source)
    expect(names.slice(0, 4).sort()).toEqual(['empty', 'log', 'metrics', 'products'])
    expect(names.slice(4)).toEqual(['cheap', 'cheapest'])
    expect(names.indexOf('cheap')).toBeLessThan(names.indexOf('cheapest'))
    expect(names.indexOf('cheap')).toBeGreaterThan(names.indexOf('products'))
    expect(plan.entries.find((e) => e.source === 'products')).toMatchObject({ type: 'collection', exists: false, count: 250 })
    expect(plan.entries.find((e) => e.source === 'metrics')?.type).toBe('timeseries')
    expect(plan.targetDbExists).toBe(false)
    const missing = await copies.plan(req({ items: [{ source: 'nope', target: 'nope' }] }))
    expect(missing.missing).toEqual(['nope'])
  })
})

describe('copy across connections', () => {
  it('copies a collection with documents, types, indexes and options', async () => {
    const f = await copy(req({ items: [{ source: 'products', target: 'products' }], target: { connId: connB, db: 'one' } }))
    expect(f.done).toBe(250)
    expect(f.total).toBe(250)
    const src = await all(a, 'shop', 'products')
    const dst = await all(b, 'one', 'products')
    expect(dst).toEqual(src)
    expect((dst[3].qty as Int32)._bsontype).toBe('Int32')
    expect((dst[3].big as Long)._bsontype).toBe('Long')
    const idx = await b.db('one').collection('products').listIndexes().toArray()
    expect(idx.map((i) => i.name).sort()).toEqual(['_id_', 'qty_sku', 'sku_text', 'sku_unique'])
    expect(idx.find((i) => i.name === 'sku_unique')?.unique).toBe(true)
    expect(idx.find((i) => i.name === 'qty_sku')?.partialFilterExpression).toEqual({ qty: { $gt: 5 } })
    const opts = (await info(b, 'one', 'products'))?.options as Doc
    expect(opts.validator).toEqual({ $jsonSchema: { bsonType: 'object', required: ['sku'] } })
    expect(opts.validationLevel).toBe('moderate')
    expect((opts.collation as Doc).locale).toBe('en')
  })

  it('copies a whole database with capped, time-series, empty collections and views', async () => {
    const f = await copy(req({ target: { connId: connB, db: 'full' } }))
    expect(f.state).toBe('done')
    const names = (await b.db('full').listCollections().toArray()).map((c) => c.name).filter((n) => !n.startsWith('system.'))
    expect(names.sort()).toEqual(['cheap', 'cheapest', 'empty', 'log', 'metrics', 'products'])
    const log = (await info(b, 'full', 'log'))?.options as Doc
    expect(log.capped).toBe(true)
    expect(log.max).toBe(100)
    expect((await info(b, 'full', 'metrics'))?.type).toBe('timeseries')
    expect(await b.db('full').collection('metrics').countDocuments()).toBe(20)
    const view = (await info(b, 'full', 'cheapest')) as Doc
    expect(view.type).toBe('view')
    expect((view.options as Doc).viewOn).toBe('cheap')
    expect(await b.db('full').collection('cheapest').countDocuments()).toBe(3)
    expect(await b.db('full').collection('empty').countDocuments()).toBe(0)
  })

  it('skips views and options when disabled', async () => {
    await copy(req({ target: { connId: connB, db: 'bare' }, opts: { views: false, collectionOptions: false, indexes: false } }))
    const list = await b.db('bare').listCollections().toArray()
    expect(list.some((c) => c.type === 'view')).toBe(false)
    expect((list.find((c) => c.name === 'products') as Doc).options).toEqual({})
    expect((await b.db('bare').collection('products').listIndexes().toArray()).length).toBe(1)
    expect(await b.db('bare').collection('metrics').countDocuments()).toBe(20)
  })

  it('applies a filter to a single collection', async () => {
    await copy(req({ items: [{ source: 'products', target: 'few', filter: { qty: { $lt: 7 } } }], target: { connId: connB, db: 'filtered' } }))
    expect(await b.db('filtered').collection('few').countDocuments()).toBe(7)
  })
})

describe('same connection', () => {
  it('copies into the same database under another name and maps view sources', async () => {
    await copy(
      req({
        target: { connId: connA, db: 'shop' },
        items: [
          { source: 'products', target: 'products_copy' },
          { source: 'cheap', target: 'cheap_copy' }
        ]
      })
    )
    expect(await a.db('shop').collection('products_copy').countDocuments()).toBe(250)
    expect(((await info(a, 'shop', 'cheap_copy'))?.options as Doc).viewOn).toBe('products_copy')
  })

  it('refuses to copy a collection onto itself', async () => {
    await expect(copies.start(req({ target: { connId: connA, db: 'shop' }, items: [{ source: 'products', target: 'products' }] }))).rejects.toThrow(/onto itself/)
  })

  it('refuses a same-database copy whose target is also copied from', async () => {
    // products → log would overwrite log before log → log_copy reads it.
    const items = [
      { source: 'products', target: 'log' },
      { source: 'log', target: 'log_copy' }
    ]
    await expect(copies.start(req({ target: { connId: connA, db: 'shop' }, items, opts: { conflict: 'merge' } }))).rejects.toThrow(/both copied and overwritten/)
    expect(await a.db('shop').collection('log_copy').countDocuments()).toBe(0)
  })

  it('never drops a collection to put a view in its place unless asked to drop', async () => {
    await b.db('vconf').dropDatabase()
    await b.db('vconf').collection('cheap').insertMany([{ _id: 1, keep: true }] as never)
    const f = await copy(req({ target: { connId: connB, db: 'vconf' }, items: [{ source: 'cheap', target: 'cheap' }], opts: { conflict: 'replace' } }))
    expect(f.message).toMatch(/1 view failed/)
    expect(await b.db('vconf').collection('cheap').countDocuments()).toBe(1)
    expect((await info(b, 'vconf', 'cheap'))?.type).toBe('collection')
    await copy(req({ target: { connId: connB, db: 'vconf' }, items: [{ source: 'cheap', target: 'cheap' }], opts: { conflict: 'drop' } }))
    expect((await info(b, 'vconf', 'cheap'))?.type).toBe('view')
  })

  it('rejects invalid names', async () => {
    await expect(copies.start(req({ target: { connId: connB, db: 'x' }, items: [{ source: 'products', target: 'a$b' }] }))).rejects.toThrow(/\$/)
    await expect(copies.start(req({ target: { connId: connB, db: 'bad.db' } }))).rejects.toThrow(/Invalid database/)
  })
})

describe('conflict policies', () => {
  const seedTarget = async (): Promise<void> => {
    await b.db('conf').dropDatabase()
    await b
      .db('conf')
      .collection('products')
      .insertMany([
        { _id: 1, sku: 'changed', extra: true },
        { _id: 9999, sku: 'only-target' }
      ] as never)
  }
  const item = [{ source: 'products', target: 'products' }]

  it('abort refuses when the target exists', async () => {
    await seedTarget()
    await expect(copies.start(req({ target: { connId: connB, db: 'conf' }, items: item }))).rejects.toThrow(/Already in conf: products/)
  })

  it('drop replaces the target collection', async () => {
    await seedTarget()
    await copy(req({ target: { connId: connB, db: 'conf' }, items: item, opts: { conflict: 'drop' } }))
    const docs = await all(b, 'conf', 'products')
    expect(docs.length).toBe(250)
    expect(docs[0].sku).toBe('p-1')
    expect(((await info(b, 'conf', 'products'))?.options as Doc).validator).toBeDefined()
  })

  it('merge inserts new documents and skips duplicates', async () => {
    await seedTarget()
    const f = await copy(req({ target: { connId: connB, db: 'conf' }, items: item, opts: { conflict: 'merge', indexes: false } }))
    const docs = await all(b, 'conf', 'products')
    expect(docs.length).toBe(251)
    expect(docs.find((d) => Number(d._id) === 1)?.sku).toBe('changed')
    expect(f.message).toMatch(/1 duplicates skipped/)
  })

  it('replace overwrites documents with the same _id', async () => {
    await seedTarget()
    await copy(req({ target: { connId: connB, db: 'conf' }, items: item, opts: { conflict: 'replace', indexes: false } }))
    const docs = await all(b, 'conf', 'products')
    expect(docs.length).toBe(251)
    expect(docs.find((d) => Number(d._id) === 1)).toEqual((await all(a, 'shop', 'products'))[0])
    expect(docs.find((d) => Number(d._id) === 9999)?.sku).toBe('only-target')
  })
})

describe('cancel', () => {
  it('stops between batches', async () => {
    await a
      .db('big')
      .collection('rows')
      .insertMany(Array.from({ length: 20000 }, (_, i) => ({ _id: i, pad: 'x'.repeat(200) })) as never)
    const id = await copies.start({ source: { connId: connA, db: 'big' }, target: { connId: connB, db: 'big' }, options: { ...OPTS, batchSize: 50 } })
    onRunning.set(id, (p) => {
      if (p.done > 0) copies.cancel(id)
    })
    const f = await wait(id)
    expect(f.state).toBe('cancelled')
    const n = await b.db('big').collection('rows').countDocuments()
    expect(n).toBeGreaterThan(0)
    expect(n).toBeLessThan(20000)
  })
})

describe('copying to a server where the user may not write', () => {
  let locked: MongoMemoryServer
  let admin: MongoClient
  let connRO: string

  beforeAll(async () => {
    locked = await MongoMemoryServer.create({ auth: { enable: true, customRootName: 'root', customRootPwd: 'rootpw' } })
    admin = await MongoClient.connect(locked.getUri(), { auth: { username: 'root', password: 'rootpw' }, authSource: 'admin' })
    // The collections exist already (merge), so nothing needs creating: every document write is refused.
    for (const c of ['products', 'log', 'empty']) await admin.db('shop').createCollection(c)
    await admin.db('admin').command({ createUser: 'reader', pwd: 'readpw', roles: [{ role: 'read', db: 'shop' }] })
    const uri = locked.getUri().replace('mongodb://', 'mongodb://reader:readpw@')
    connRO = (await mgr.connect({ ...parseUri(uri), auth: { ...parseUri(uri).auth, authSource: 'admin' } })).connId
  })

  afterAll(async () => {
    await admin?.close()
    await locked?.stop()
  })

  it('stops at the first refused write with the reason instead of trying every document', async () => {
    const id = await copies.start({ ...req({ opts: { conflict: 'merge', batchSize: 10, views: false, collectionsAtOnce: 1 } }), target: { connId: connRO, db: 'shop' } })
    const f = await wait(id)
    expect(f.state).toBe('error')
    // The first collection with documents (log) stops the copy: no "N failed" for each batch of each collection.
    expect(f.error).toBe('Cannot write to shop.log on the target: not authorized on shop')
    expect(f.done).toBe(0)
    expect((f.log ?? []).join('\n')).not.toMatch(/failed|products/)
    expect((f.log ?? []).at(-1)).toMatch(/^\d\d:\d\d:\d\d {2}Stopped after .+: Cannot write to shop\.log on the target: not authorized on shop$/)
    expect(await admin.db('shop').collection('products').countDocuments()).toBe(0)
  })
})

describe('telling a permission error from other write errors', () => {
  it('knows MongoDB and Atlas wording', () => {
    expect(isAccessError({ code: 13, message: 'not authorized on shop to execute command { insert: … }' })).toBe(true)
    expect(isAccessError({ codeName: 'Unauthorized' })).toBe(true)
    expect(isAccessError({ code: 8000, errmsg: 'user is not allowed to do action [insert] on [shop.orders]' })).toBe(true)
    expect(isAccessError({ code: 11000, errmsg: 'E11000 duplicate key error collection: shop.orders' })).toBe(false)
    expect(isAccessError({ code: 121, errmsg: 'Document failed validation' })).toBe(false)
  })
})

describe('copy log', () => {
  it('names both ends, times each collection and gives the _id and code of a failed document', async () => {
    // The target already holds sku p-1 under another _id: replacing _id 1 (sku p-1) breaks its unique index.
    await b.db('logged').collection('products').createIndex({ sku: 1 }, { unique: true })
    await b.db('logged').collection('products').insertOne({ _id: 'other' as never, sku: 'p-1' })
    const id = await copies.start({
      ...req({ items: [{ source: 'products', target: 'products' }], opts: { conflict: 'replace', indexes: false } }),
      target: { connId: connB, db: 'logged' }
    })
    const f = await wait(id)
    expect(f.state, f.error).toBe('done')
    const log = f.log ?? []
    for (const line of log) expect(line).toMatch(/^\d\d:\d\d:\d\d {2}\S/)
    const text = log.map((l) => l.slice(10)).join('\n')
    expect(text).toMatch(/^From New Connection \(127\.0\.0\.1:\d+\), database shop\nTo New Connection \(127\.0\.0\.1:\d+\), database logged\n1 collection · copying documents, collection options · existing collections: Replace duplicates · batches of 100\n/)
    expect(text).toContain('logged.products exists: replace duplicates')
    expect(text).toContain('products → logged.products: copying ~250 documents')
    expect(text).toMatch(/products: _id 1: [^\n]*E11000 duplicate key error[^\n]*\(code 11000\)/)
    expect(text).toMatch(/products → logged\.products: 249 inserted, 1 failed in \d/)
    expect(log.at(-1)).toMatch(/Done in [\d.]+ (ms|s): 249 documents copied, 1 failed$/)
  })
})

describe('documents arrive byte for byte', () => {
  // Hand-made BSON: values JavaScript objects cannot hold or that change when decoded and encoded again.
  const i32 = (n: number): Buffer => {
    const b = Buffer.alloc(4)
    b.writeInt32LE(n)
    return b
  }
  const el = (type: number, name: string, value: Buffer): Buffer => Buffer.concat([Buffer.from([type]), Buffer.from(`${name}\0`), value])
  const doc = (...e: Buffer[]): Buffer => {
    const body = Buffer.concat(e)
    return Buffer.concat([i32(body.length + 5), body, Buffer.from([0])])
  }
  const str = (v: string | Buffer): Buffer => {
    const b = Buffer.from(v as string)
    return Buffer.concat([i32(b.length + 1), b, Buffer.from([0])])
  }
  const int = (name: string, v: number): Buffer => el(0x10, name, i32(v))
  const regex = (pattern: string, options: string): Buffer => el(0x0b, 'r', Buffer.from(`${pattern}\0${options}\0`))
  const cases: Record<string, Buffer[]> = {
    'integer-like field names keep their place': [int('z', 1), int('5', 2), el(3, 'o', doc(int('b', 1), int('10', 2), int('2', 3)))],
    'regular expression not valid in JavaScript': [regex('(?i)abc', '')],
    'regular expression options': [regex('^a', 'imsx')],
    'regular expression with a slash': [regex('a/b', '')],
    'DBRef to a collection with a dot in its name': [el(3, 'r', doc(el(2, '$ref', str('other.coll')), int('$id', 1)))],
    'undefined (deprecated type)': [el(6, 'u', Buffer.alloc(0))],
    'DBPointer (deprecated type)': [el(0x0c, 'p', Buffer.concat([str('db.coll'), Buffer.alloc(12, 7)]))],
    'date outside the JavaScript range': [el(9, 'd', Buffer.from('ffffffffffffff7f', 'hex'))],
    'string that is not valid UTF-8': [el(2, 's', str(Buffer.from([0x61, 0xff, 0xfe, 0x62])))],
    'field called _bsontype': [el(3, 'o', doc(el(2, '_bsontype', str('ObjectId'))))]
  }
  const names = Object.keys(cases)
  const docs = names.map((_, i) => doc(int('_id', i), ...cases[names[i]]))
  const rawDocs = async (c: MongoClient, db: string): Promise<Record<string, string>> => {
    const list = await c.db(db).collection('odd').find({}, { raw: true }).sort({ _id: 1 }).toArray()
    return Object.fromEntries(list.map((d, i) => [names[i], asBuffer(d as unknown as Uint8Array).toString('hex')]))
  }
  const expected = Object.fromEntries(names.map((n, i) => [n, docs[i].toString('hex')]))

  beforeAll(async () => {
    await writeRaw(a.db('bytes').collection('odd'), docs, { mode: 'insert', bypassDocumentValidation: false })
    expect(await rawDocs(a, 'bytes')).toEqual(expected)
  })

  for (const conflict of ['abort', 'replace'] as const)
    it(`(${conflict === 'abort' ? 'into a new collection' : 'replacing existing documents'})`, async () => {
      const db = `bytes_${conflict}`
      if (conflict === 'replace') await b.db(db).collection('odd').insertMany([{ _id: 0, old: true }, { _id: 3, old: true }] as never)
      await copy(req({ source: { connId: connA, db: 'bytes' }, target: { connId: connB, db }, opts: { conflict } }))
      expect(await rawDocs(b, db)).toEqual(expected)
    })

  it('limits a batch by its bytes too, so large documents do not fill the memory', async () => {
    const pad = Buffer.alloc(5 * 1024 * 1024, 1)
    for (let i = 0; i < 8; i++) await a.db('fat').collection('c').insertOne({ _id: i as never, pad })
    const watched = await MongoClient.connect(serverB.getUri(), { monitorCommands: true })
    const sizes: number[] = []
    watched.on('commandStarted', (e) => e.commandName === 'insert' && sizes.push((e.command.documents as unknown[]).length))
    try {
      const end = new Promise<JobProgress>((r) => waiters.set('fat', r))
      const local = new Copies({ get: (id) => (id === connB ? watched : mgr.get(id)) }, (p) => p.state !== 'running' && waiters.get('fat')?.(p))
      await local.start(req({ source: { connId: connA, db: 'fat' }, target: { connId: connB, db: 'fat' }, opts: { batchSize: 1000 } }))
      expect((await end).done).toBe(8)
      // Sent on connections of their own, so the order can differ.
      expect(sizes.sort()).toEqual([2, 3, 3])
    } finally {
      await watched.close()
    }
  })
})

describe('what a copy must not do silently', () => {
  it('works for a target user with only readWrite (no right to bypass document validation)', async () => {
    const locked = await MongoMemoryServer.create({ auth: { enable: true, customRootName: 'root', customRootPwd: 'rootpw' } })
    const admin = await MongoClient.connect(locked.getUri(), { auth: { username: 'root', password: 'rootpw' }, authSource: 'admin' })
    try {
      await admin.db('admin').command({ createUser: 'app', pwd: 'apppw', roles: [{ role: 'readWrite', db: 'shop' }] })
      const cfg = parseUri(locked.getUri().replace('mongodb://', 'mongodb://app:apppw@'))
      const conn = (await mgr.connect({ ...cfg, auth: { ...cfg.auth, authSource: 'admin' } })).connId
      // One document older than the validator: the target user cannot store it, everything else must arrive.
      await a.db('perm').createCollection('products', { validator: { $jsonSchema: { required: ['sku'] } } })
      await a.db('perm').collection('products').insertMany(products() as never)
      await a.db('perm').collection('products').insertOne({ _id: 'old' as never }, { bypassDocumentValidation: true })
      const f = await copy({ ...req({ source: { connId: connA, db: 'perm' } }), target: { connId: conn, db: 'shop' } })
      expect(await admin.db('shop').collection('products').countDocuments()).toBe(250)
      expect(f.message).toMatch(/250 documents copied, 1 failed/)
      expect(f.problems).toBe(1)
      expect((f.log ?? []).join('\n')).toMatch(/_id "old": Document failed validation \(code 121\)/)
    } finally {
      await admin.close()
      await locked.stop()
    }
  })

  it('recognises the same server behind a second connection and leaves the source alone', async () => {
    await a.db('self').collection('c').insertMany(products() as never)
    const again = (await mgr.connect(parseUri(serverA.getUri().replace('127.0.0.1', 'localhost')))).connId
    const same = { source: { connId: connA, db: 'self' }, target: { connId: again, db: 'self' } }
    for (const conflict of ['drop', 'replace', 'merge'] as const) await expect(copies.start(req({ ...same, opts: { conflict } }))).rejects.toThrow(/onto itself/)
    expect(await a.db('self').collection('c').countDocuments()).toBe(250)
    // Another database or name on that server is an ordinary copy.
    await copy(req({ ...same, target: { connId: again, db: 'self2' } }))
    expect(await a.db('self2').collection('c').countDocuments()).toBe(250)
  })

  it('counts a document refused by another unique index as failed, not as a skipped duplicate', async () => {
    await b.db('uniq').collection('products').createIndex({ sku: 1 }, { unique: true, name: 'sku_1' })
    await b.db('uniq').collection('products').insertMany([{ _id: 'x' as never, sku: 'p-1' }, { _id: 2 as never, sku: 'mine' }])
    const f = await copy(req({ items: [{ source: 'products', target: 'products' }], target: { connId: connB, db: 'uniq' }, opts: { conflict: 'merge', indexes: false } }))
    expect(f.message).toMatch(/248 documents copied, 1 duplicates skipped, 1 failed/)
    expect((f.log ?? []).join('\n')).toMatch(/_id 1: E11000 [^\n]*sku_1/)
  })

  it('says in the result when an index could not be created', async () => {
    await b.db('noidx').collection('products').createIndex({ other: 1 }, { name: 'sku_unique' })
    const f = await copy(req({ items: [{ source: 'products', target: 'products' }], target: { connId: connB, db: 'noidx' }, opts: { conflict: 'merge' } }))
    expect(f.message).toMatch(/250 documents copied, 2 indexes, 1 index not created/)
    expect(f.problems).toBe(1)
  })

  it('goes on with the other collections when the target cannot create one', async () => {
    const db = b.db('partial')
    await db.dropDatabase()
    // Stands in for an option the target server does not know (e.g. a clustered collection on MongoDB 4.4).
    const real = mgr.get.bind(mgr)
    const failing = { get: (id: string) => (id === connB ? refuseCreate(real(id), 'log') : real(id)) }
    const local = new Copies(failing as never, (p) => p.state !== 'running' && waiters.get('partial')?.(p))
    const end = new Promise<JobProgress>((r) => waiters.set('partial', r))
    await local.start(req({ target: { connId: connB, db: 'partial' }, opts: { views: false } }))
    const f = await end
    expect(f.state).toBe('done')
    expect(f.message).toMatch(/1 collection failed/)
    expect(f.problems).toBe(1)
    expect((f.log ?? []).join('\n')).toMatch(/Cannot create partial\.log on the target: unknown field/)
    expect(await db.collection('products').countDocuments()).toBe(250)
  })
})

/** A client whose createCollection fails for one name with a server error. */
function refuseCreate(client: MongoClient, name: string): MongoClient {
  const bind = <T extends object>(t: T, over: Partial<T>): T =>
    new Proxy(t, {
      get(o, p) {
        if (p in over) return (over as Record<PropertyKey, unknown>)[p]
        const v = Reflect.get(o, p, o) as unknown
        return typeof v === 'function' ? v.bind(o) : v
      }
    })
  return bind(client, {
    db: ((n: string) => {
      const db = client.db(n)
      return bind(db, {
        createCollection: (async (c: string, o: never) => {
          if (c === name) throw new MongoServerError({ message: 'unknown field', code: 40415 })
          return db.createCollection(c, o)
        }) as never
      })
    }) as never
  })
}
