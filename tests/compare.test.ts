import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Decimal128, Double, EJSON, Int32, Long, ObjectId, Timestamp } from 'bson'
import type { Doc, JobProgress } from '@shared/api'
import type { CompareCategory, CompareEntry, CompareRequest, CompareSetRequest, CompareSetSummary, CompareSummary, SyncRequest, SyncResult } from '@shared/compareApi'
import { confirmedOf } from '@shared/compareSync'
import { parseUri } from '@shared/connection'
import { ConnectionManager } from '../src/main/mongo/manager'
import { compareHandlers, Comparisons, IDENTICAL_CAP } from '../src/main/compare/compare'
import { diffDocs } from '../src/main/compare/diff'
import { docVal, document, element, valOf } from '../src/main/compare/raw'
import type { Val } from '../src/main/compare/raw'
import { asRaw, rawFind } from '../src/main/compare/server'
import { writeRaw } from '../src/main/mongo/rawBson'

let serverA: MongoMemoryServer
let serverB: MongoMemoryServer
let a: MongoClient
let b: MongoClient
let mgr: ConnectionManager
let cmp: Comparisons
let connA: string
let connB: string
const finals = new Map<string, JobProgress>()
const waiters = new Map<string, (p: JobProgress) => void>()
const running = new Map<string, () => void>()

type Row = Doc & { _id: number }
const canon = (v: unknown): string => EJSON.stringify(v as never, { relaxed: false })
const oid = (i: number): ObjectId => new ObjectId(i.toString(16).padStart(24, '0'))

function wait(jobId: string): Promise<JobProgress> {
  const done = finals.get(jobId)
  if (done) return Promise.resolve(done)
  return new Promise((r) => waiters.set(jobId, r))
}

function req(p: Partial<CompareRequest> & { sc?: string; tc?: string; tConn?: string; tDb?: string }): CompareRequest {
  return {
    source: { connId: connA, db: 'src', coll: p.sc ?? 'items', filter: {} },
    target: { connId: p.tConn ?? connA, db: p.tDb ?? 'dst', coll: p.tc ?? 'items', filter: {} },
    key: '_id',
    fields: { mode: 'all', paths: [] },
    ignore: [],
    sample: 0,
    ...p
  }
}

async function compare(r: CompareRequest): Promise<CompareSummary> {
  const id = cmp.start(r)
  const f = await wait(id)
  expect(f.state, f.error).toBe('done')
  return cmp.summary(id)
}

const entries = async (jobId: string, cat: CompareCategory): Promise<CompareEntry[]> => (await cmp.result(jobId, cat, 0, 1000)).entries
const keys = async (jobId: string, cat: CompareCategory): Promise<string[]> => (await entries(jobId, cat)).map((e) => canon(e.key[0].v))
const diffs = async (jobId: string, index: number, cat: CompareCategory = 'different'): Promise<string[]> => (await cmp.details(jobId, cat, index)).diffs.map((d) => `${d.kind}:${d.path}`).sort()

async function sync(jobId: string, s: Partial<SyncRequest>): Promise<JobProgress> {
  const id = cmp.startSync({ compareJobId: jobId, direction: 'sourceToTarget', insertMissing: false, deleteExtra: false, overwrite: 'none', ...s })
  return wait(id)
}

async function synced(jobId: string, s: Partial<SyncRequest>): Promise<{ p: JobProgress; r: SyncResult }> {
  const p = await sync(jobId, s)
  expect(p.state, p.error).toBe('done')
  return { p, r: cmp.syncResult(p.jobId) }
}

async function all(c: MongoClient, db: string, coll: string): Promise<Doc[]> {
  return (await c.db(db).collection(coll).find({}, { promoteValues: false, promoteLongs: false }).sort({ _id: 1 }).toArray()) as Doc[]
}

async function seed(c: MongoClient, db: string, coll: string, docs: Doc[]): Promise<void> {
  await c.db(db).collection(coll).drop().catch(() => {})
  await c.db(db).createCollection(coll)
  if (docs.length) await c.db(db).collection(coll).insertMany(docs as never)
}

const base = (): Doc[] => [
  { _id: oid(1), name: 'a', qty: new Int32(1), address: { city: 'Rome', zip: '001' }, tags: ['x', 'y'], updatedAt: new Date(1) },
  { _id: oid(2), name: 'b', qty: new Int32(2), address: { city: 'Paris' }, tags: ['x'], updatedAt: new Date(2) },
  { _id: oid(3), name: 'c', qty: new Int32(3), items: [{ sku: 'p', n: new Int32(1) }, { sku: 'q', n: new Int32(2) }], updatedAt: new Date(3) },
  { _id: oid(4), name: 'd', qty: new Int32(4), updatedAt: new Date(4) },
  { _id: oid(5), name: 'e', qty: new Int32(5), updatedAt: new Date(5) }
]

/** Target: 1 identical, 2 nested change, 3 array change, 4 missing, 5 only updatedAt differs, 6 extra. */
const changed = (): Doc[] => {
  const d = base()
  d[1] = { ...d[1], address: { city: 'Lyon', country: 'FR' } }
  d[2] = { ...d[2], items: [{ sku: 'p', n: new Int32(1) }, { sku: 'q', n: new Int32(7) }, { sku: 'r', n: new Int32(1) }] }
  d[4] = { ...d[4], updatedAt: new Date(99) }
  return [d[0], d[1], d[2], d[4], { _id: oid(6), name: 'f', qty: new Int32(6) }]
}

beforeAll(async () => {
  serverA = await MongoMemoryServer.create()
  serverB = await MongoMemoryServer.create()
  a = await MongoClient.connect(serverA.getUri())
  b = await MongoClient.connect(serverB.getUri())
  mgr = new ConnectionManager()
  connA = (await mgr.connect(parseUri(serverA.getUri()))).connId
  connB = (await mgr.connect(parseUri(serverB.getUri()))).connId
  cmp = new Comparisons(mgr, (p) => {
    if (p.state === 'running') {
      if (p.done > 0) running.get(p.jobId)?.()
      return
    }
    finals.set(p.jobId, p)
    waiters.get(p.jobId)?.(p)
  })
  await seed(a, 'src', 'items', base())
  await seed(a, 'dst', 'items', changed())
  await seed(a, 'dst', 'same', base())
})

afterAll(async () => {
  cmp?.cancelAll()
  await mgr?.closeAll()
  await a?.close()
  await b?.close()
  await serverA?.stop()
  await serverB?.stop()
})

describe('diff helpers', () => {
  it('diffs nested objects and arrays and ignores field order', () => {
    const d = diffDocs({ a: { x: 1, y: 2 }, t: [1, 2, 3], s: 'k', z: 1 }, { t: [1, 5], a: { y: 2, x: 1, w: 3 }, s: 'k', n: null })
    const out = d.diffs.map((x) => `${x.kind}:${x.segs.join('.')}`).sort()
    expect(out).toEqual(['added:a.w', 'added:n', 'changed:t.1', 'removed:t.2', 'removed:z'])
    expect(diffDocs({ a: 1, b: 2 }, { b: 2, a: 1 }).total).toBe(0)
    expect(diffDocs({ a: new Int32(1) }, { a: new Double(1) }).total).toBe(1)
  })
})

describe('compare', () => {
  it('reports identical collections', async () => {
    const s = await compare(req({ tc: 'same' }))
    expect(s).toMatchObject({ sourceCount: 5, targetCount: 5, identical: 5, different: 0, onlySource: 0, onlyTarget: 0, unpaired: 0 })
  })

  it('classifies missing, extra and different documents with nested and array diffs', async () => {
    const s = await compare(req({}))
    expect(s).toMatchObject({ sourceCount: 5, targetCount: 5, onlySource: 1, onlyTarget: 1, different: 3, identical: 1 })
    expect(await keys(s.jobId, 'onlySource')).toEqual([canon(oid(4))])
    expect(await keys(s.jobId, 'onlyTarget')).toEqual([canon(oid(6))])
    expect(await keys(s.jobId, 'different')).toEqual([oid(2), oid(3), oid(5)].map(canon))
    const [d2, d3] = await entries(s.jobId, 'different')
    expect(d2).toMatchObject({ total: 2, paths: ['address.city', 'address.country'] })
    expect(d3.paths).toEqual(['items[].n', 'items[]'])
    expect(await diffs(s.jobId, 0)).toEqual(['added:address.country', 'changed:address.city'])
    expect(await diffs(s.jobId, 1)).toEqual(['added:items.2', 'changed:items.1.n'])
    const d = await cmp.details(s.jobId, 'different', 0)
    expect(d.diffs.find((x) => x.path === 'address.city')).toMatchObject({ source: { v: 'Paris' }, target: { v: 'Lyon' }, take: ['address', 'city'] })
    expect(d).toMatchObject({ changed: false, more: 0, source: { editable: true }, target: { editable: true } })
    expect(d.target!.root.children!.map((n) => n.name)).toEqual(['_id', 'name', 'qty', 'address', 'tags', 'updatedAt'])
    expect(s.changedFields).toEqual(expect.arrayContaining([{ path: 'address.city', docs: 1 }, { path: 'updatedAt', docs: 1 }]))
  })

  it('filters the list by changed field and key text', async () => {
    const s = await compare(req({}))
    const page = await cmp.result(s.jobId, 'different', 0, 10, { field: 'updatedAt' })
    expect(page.matched).toBe(1)
    expect(page.entries[0].index).toBe(2)
    expect((await cmp.result(s.jobId, 'different', 0, 10, { text: '0003' })).entries.map((e) => e.index)).toEqual([1])
    expect((await cmp.result(s.jobId, 'different', 1, 10, { text: '000' })).entries.map((e) => e.index)).toEqual([1, 2])
    expect((await cmp.result(s.jobId, 'different', 0, 10, { field: 'nope' })).matched).toBe(0)
  })

  it('ignores fields and compares field subsets', async () => {
    const s = await compare(req({ ignore: ['updatedAt'] }))
    expect(s).toMatchObject({ different: 2, identical: 2 })
    const only = await compare(req({ fields: { mode: 'include', paths: ['name', 'qty'] } }))
    expect(only).toMatchObject({ different: 0, identical: 4 })
    const ex = await compare(req({ fields: { mode: 'exclude', paths: ['address', 'items'] } }))
    expect(ex).toMatchObject({ different: 1, identical: 3 })
  })

  it('applies filters and sample mode', async () => {
    const f = await compare(req({ source: { connId: connA, db: 'src', coll: 'items', filter: { qty: { $lte: 2 } } }, target: { connId: connA, db: 'dst', coll: 'items', filter: { qty: { $lte: 2 } } } }))
    expect(f).toMatchObject({ sourceCount: 2, targetCount: 2, identical: 1, different: 1 })
    const s = await compare(req({ sample: 2 }))
    expect(s).toMatchObject({ sourceCount: 2, targetCount: 2, identical: 1, different: 1, onlyTarget: 0, sampled: true })
  })

  it('pairs documents by another unique key across connections', async () => {
    await seed(a, 'src', 'users', [
      { _id: oid(10), email: 'a@x', n: 1 },
      { _id: oid(11), email: 'b@x', n: 2 },
      { _id: oid(12), email: 'c@x', n: 3 }
    ])
    await seed(b, 'other', 'users', [
      { _id: oid(90), email: 'c@x', n: 3 },
      { _id: oid(91), email: 'b@x', n: 20 },
      { _id: oid(92), email: 'z@x', n: 9 }
    ])
    const s = await compare(req({ sc: 'users', tc: 'users', tConn: connB, tDb: 'other', key: 'email', ignore: ['_id'] }))
    expect(s).toMatchObject({ onlySource: 1, onlyTarget: 1, different: 1, identical: 1 })
    expect(await keys(s.jobId, 'onlySource')).toEqual([canon('a@x')])
    expect((await cmp.details(s.jobId, 'different', 0)).diffs).toEqual([{ path: 'n', kind: 'changed', source: { v: new Int32(2) }, target: { v: new Int32(20) }, take: ['n'] }])

    const p = await sync(s.jobId, { insertMissing: true, deleteExtra: true, overwrite: 'set' })
    expect(p.state, p.error).toBe('done')
    const docs = await all(b, 'other', 'users')
    expect(docs.map((d) => [d.email, Number(d.n)]).sort()).toEqual([['a@x', 1], ['b@x', 2], ['c@x', 3]])
    expect(canon(docs.find((d) => d.email === 'b@x')!._id)).toBe(canon(oid(91)))
    expect(cmp.summary(s.jobId).stale).toBe(true)
  })

  it('lists everything, however many', async () => {
    const n = 25_000
    await seed(a, 'src', 'many', Array.from({ length: n }, (_, i) => ({ _id: new Int32(i) })))
    await seed(a, 'dst', 'many', [])
    const s = await compare(req({ sc: 'many', tc: 'many' }))
    expect(s.onlySource).toBe(n)
    const page = await cmp.result(s.jobId, 'onlySource', n - 3, 10)
    expect(page).toMatchObject({ matched: n, offset: n - 3 })
    expect(page.entries.map((e) => Number(e.key[0].v))).toEqual([n - 3, n - 2, n - 1])
    const { r } = await synced(s.jobId, { insertMissing: true })
    expect(r).toMatchObject({ inserted: n, changed: 0, refused: 0 })
    const again = await compare(req({ sc: 'many', tc: 'many' }))
    expect(again).toMatchObject({ identical: n, onlySource: 0 })
    expect((await cmp.result(again.jobId, 'identical', 0, 1)).matched).toBe(IDENTICAL_CAP)
    await seed(a, 'src', 'none', [])
    const gone = await compare(req({ sc: 'none', tc: 'many' }))
    expect(await cmp.plan({ compareJobId: gone.jobId, direction: 'sourceToTarget', insertMissing: true, deleteExtra: true, overwrite: 'set' })).toMatchObject({ deletes: n, inserts: 0, updates: 0 })
    expect((await synced(gone.jobId, { deleteExtra: true, emptySource: true })).r.deleted).toBe(n)
    expect(await a.db('dst').collection('many').countDocuments()).toBe(0)
  }, 240_000)

  it('cancels a running comparison', async () => {
    await seed(a, 'src', 'big', Array.from({ length: 30000 }, (_, i) => ({ _id: new Int32(i), pad: 'x'.repeat(200) })))
    await seed(a, 'dst', 'big', Array.from({ length: 30000 }, (_, i) => ({ _id: new Int32(i), pad: 'y'.repeat(200) })))
    const id = cmp.start(req({ sc: 'big', tc: 'big' }))
    await new Promise<void>((r) => running.set(id, r))
    cmp.cancel(id)
    const f = await wait(id)
    expect(f.state).toBe('cancelled')
    const s = cmp.summary(id)
    expect(s.state).toBe('cancelled')
    expect(s.sourceCount).toBeLessThan(30000)
  })
})

describe('sync', () => {
  const fresh = async (): Promise<string> => {
    await seed(a, 'src', 'items', base())
    await seed(a, 'dst', 'items', changed())
    return (await compare(req({ ignore: ['updatedAt'] }))).jobId
  }

  it('dry run plans without writing', async () => {
    const id = await fresh()
    const before = canon(await all(a, 'dst', 'items'))
    const plan = await cmp.plan({ compareJobId: id, direction: 'sourceToTarget', insertMissing: true, deleteExtra: true, overwrite: 'set' })
    expect(plan).toMatchObject({ inserts: 1, deletes: 1, updates: 2, leftAlone: 0 })
    expect(plan.into).toMatchObject({ db: 'dst', coll: 'items' })
    const upd = plan.sample.filter((o) => o.op === 'update')
    expect(upd.find((o) => canon(o.key[0].v) === canon(oid(2)))?.update?.v).toEqual({ $set: { 'address.city': 'Paris' }, $unset: { 'address.country': '' } })
    expect(upd.find((o) => canon(o.key[0].v) === canon(oid(3)))?.update?.v).toEqual({ $set: { items: base()[2].items } })
    const rev = await cmp.plan({ compareJobId: id, direction: 'targetToSource', insertMissing: true, deleteExtra: false, overwrite: 'replace' })
    expect(rev).toMatchObject({ inserts: 1, deletes: 0, updates: 2 })
    expect(rev.into.db).toBe('src')
    expect(canon(await all(a, 'dst', 'items'))).toBe(before)
  })

  it('inserts missing documents only', async () => {
    const id = await fresh()
    expect((await sync(id, { insertMissing: true })).state).toBe('done')
    const docs = await all(a, 'dst', 'items')
    expect(docs.map((d) => d.name)).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
    expect(canon(docs[3])).toBe(canon(base()[3]))
  })

  it('deletes extra documents only', async () => {
    const id = await fresh()
    expect((await sync(id, { deleteExtra: true })).state).toBe('done')
    expect((await all(a, 'dst', 'items')).map((d) => d.name)).toEqual(['a', 'b', 'c', 'e'])
  })

  it('overwrites different documents with $set, keeping ignored fields', async () => {
    const id = await fresh()
    expect((await sync(id, { overwrite: 'set' })).state).toBe('done')
    const docs = await all(a, 'dst', 'items')
    expect(docs[1].address).toEqual({ city: 'Paris' })
    expect(canon(docs[2].items)).toBe(canon(base()[2].items))
    expect(docs[3].updatedAt).toEqual(new Date(99))
    expect((await compare(req({ ignore: ['updatedAt'] })))).toMatchObject({ different: 0, identical: 4 })
  })

  it('replaces different documents in the reverse direction', async () => {
    const id = await fresh()
    const p = await sync(id, { direction: 'targetToSource', overwrite: 'replace' })
    expect(p.state).toBe('done')
    expect(p.message).toMatch(/2 overwritten/)
    const src = await all(a, 'src', 'items')
    expect(canon(src[1])).toBe(canon(changed()[1]))
    expect(canon(src[2])).toBe(canon(changed()[2]))
    expect(src.map((d) => d.name)).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  it('refuses to sync without an action or before the comparison finished', async () => {
    const id = await fresh()
    expect(() => cmp.startSync({ compareJobId: id, direction: 'sourceToTarget', insertMissing: false, deleteExtra: false, overwrite: 'none' })).toThrow(/at least one/)
    expect(() => cmp.startSync({ compareJobId: 'nope', direction: 'sourceToTarget', insertMissing: true, deleteExtra: false, overwrite: 'none' })).toThrow(/no longer available/)
  })
})

// ---------------------------------------------------------------------------

const bin = (type: number, hex: string): Val => {
  const buf = Buffer.from(hex, 'hex')
  return { type, buf, at: 0, end: buf.length }
}
const isVal = (v: unknown): v is Val => !!v && typeof v === 'object' && 'buf' in v
const raw = (...f: [string, unknown][]): Buffer => document(f.map(([n, v]) => element(n, isVal(v) ? v : valOf(v))))
const sub = (...f: [string, unknown][]): Val => docVal(raw(...f))
const seedRaw = async (db: string, coll: string, docs: Buffer[]): Promise<void> => {
  await seed(a, db, coll, [])
  if (docs.length) await writeRaw(a.db(db).collection(coll), docs, { mode: 'insert', bypassDocumentValidation: false })
}
const readRaw = async (db: string, coll: string): Promise<Buffer[]> => (await rawFind(a.db(db).collection(coll), {}, { sort: { _id: 1 } }).toArray()).map((d) => Buffer.from(asRaw(d)))
const same = (x: Buffer[], y: Buffer[]): boolean => x.length === y.length && x.every((d, i) => d.equals(y[i]))

/** Values that decoding and encoding again would change. */
const ODD: [string, Val][] = [
  ['integer-like names', sub(['b', 1], ['10', 1], ['2', 1])],
  ['duplicate names', sub(['a', 1], ['a', 2])],
  ['undefined', bin(0x06, '')],
  ['DBRef with extra fields', sub(['$ref', 'c'], ['$id', 1], ['x', 5])],
  ['regex flags', bin(0x0b, '612f6200786900')],
  ['date outside the range', bin(0x09, '0000c16ff2862300')],
  ['NaN payload', bin(0x01, '010000000000f87f')],
  ['not UTF-8', bin(0x02, '0400000061ff6200')],
  ['Decimal128 form', valOf(Decimal128.fromString('1.00'))],
  ['Double', valOf(new Double(1))],
  ['Long', valOf(Long.fromNumber(1))]
]

describe('fidelity', () => {
  const docs = ODD.map(([, v], i) => raw(['_id', new Int32(i)], ['v', v], ['deep', sub(['x', v])]))

  it('sees every unusual difference and syncs byte for byte', async () => {
    for (const how of ['set', 'replace'] as const) {
      await seedRaw('src', 'odd', docs)
      await seedRaw('dst', 'odd', docs.map((_, i) => raw(['_id', new Int32(i)], ['v', new Int32(1)], ['deep', sub(['x', ODD[(i + 1) % ODD.length][1]])])))
      const s = await compare(req({ sc: 'odd', tc: 'odd', options: {} }))
      expect(s).toMatchObject({ different: docs.length, identical: 0 })
      for (let i = 0; i < docs.length; i++) expect((await cmp.details(s.jobId, 'different', i)).diffs.length, ODD[i][0]).toBeGreaterThan(0)
      const { r } = await synced(s.jobId, { overwrite: how })
      expect(r).toMatchObject({ overwritten: docs.length, changed: 0, refused: 0 })
      expect(same(await readRaw('dst', 'odd'), docs)).toBe(true)
    }
    await seedRaw('dst', 'odd', [])
    const s = await compare(req({ sc: 'odd', tc: 'odd', options: {} }))
    expect((await synced(s.jobId, { insertMissing: true })).r.inserted).toBe(docs.length)
    expect(same(await readRaw('dst', 'odd'), docs)).toBe(true)
    expect(await compare(req({ sc: 'odd', tc: 'odd', options: {} }))).toMatchObject({ identical: docs.length, different: 0 })
    await seed(a, 'src', 'nothing', [])
    const del = await compare(req({ sc: 'nothing', tc: 'odd', options: {} }))
    expect((await synced(del.jobId, { deleteExtra: true, emptySource: true })).r).toMatchObject({ deleted: docs.length, changed: 0 })
  })

  it('counts the field order as a difference, except in requests saved before', async () => {
    await seedRaw('src', 'order', [raw(['_id', 1], ['a', 1], ['b', 2])])
    await seedRaw('dst', 'order', [raw(['_id', 1], ['b', 2], ['a', 1])])
    const s = await compare(req({ sc: 'order', tc: 'order', options: {} }))
    expect(s).toMatchObject({ different: 1, orderOnly: 1 })
    expect(await diffs(s.jobId, 0)).toEqual(['order:(whole document)'])
    expect(await compare(req({ sc: 'order', tc: 'order' }))).toMatchObject({ different: 0, identical: 1 })
    await synced(s.jobId, { overwrite: 'set' })
    expect(same(await readRaw('dst', 'order'), await readRaw('src', 'order'))).toBe(true)
  })

  it('keeps an empty timestamp, which the server fills in on insert', async () => {
    const d = raw(['_id', 1], ['at', new Timestamp({ t: 0, i: 0 })], ['n', 1])
    await seedRaw('src', 'ts', [raw(['_id', 1], ['at', 1], ['n', 1])])
    await a.db('src').collection('ts').updateOne({}, { $set: { at: new Timestamp({ t: 0, i: 0 }) } })
    expect(same(await readRaw('src', 'ts'), [d])).toBe(true)
    await seedRaw('dst', 'ts', [])
    const s = await compare(req({ sc: 'ts', tc: 'ts', options: {} }))
    await synced(s.jobId, { insertMissing: true })
    expect(same(await readRaw('dst', 'ts'), [d])).toBe(true)
    await a.db('dst').collection('ts').updateOne({}, { $set: { n: 5 } })
    const s2 = await compare(req({ sc: 'ts', tc: 'ts', options: {} }))
    await synced(s2.jobId, { overwrite: 'replace' })
    expect(same(await readRaw('dst', 'ts'), [d])).toBe(true)
  })

  it('compares with loose options', async () => {
    await seedRaw('src', 'loose', [raw(['_id', 1], ['n', new Int32(1)], ['l', valOf([1, 2])], ['z', null]), raw(['_id', 2], ['n', new Double(0.3)])])
    await seedRaw('dst', 'loose', [raw(['_id', 1], ['l', valOf([2, 1])], ['n', new Double(1)]), raw(['_id', 2], ['n', new Double(0.1 + 0.2)])])
    const with_ = (options: CompareRequest['options']): Promise<CompareSummary> => compare(req({ sc: 'loose', tc: 'loose', options }))
    expect(await with_({})).toMatchObject({ different: 2 })
    expect(await with_({ numbers: true, tolerance: 1e-9, missingIsNull: true, ignoreArrayOrder: true, ignoreFieldOrder: true })).toMatchObject({ different: 0, identical: 2 })
    expect(await with_({ tolerance: 1e-9 })).toMatchObject({ different: 1, identical: 1 })
  })
})

describe('changes and refusals during a sync', () => {
  const fill = async (coll: string, n = 5): Promise<void> => {
    await seed(a, 'src', coll, Array.from({ length: n }, (_, i) => ({ _id: new Int32(i), v: 'new' })))
    await seed(a, 'dst', coll, [])
  }

  it('skips documents that changed since the comparison and names them', async () => {
    await seed(a, 'src', 'moved', [{ _id: 1, v: 1 }, { _id: 2, v: 1 }, { _id: 3, v: 1 }, { _id: 4, v: 1 }, { _id: 5, v: 1 }])
    await seed(a, 'dst', 'moved', [{ _id: 1, v: 0 }, { _id: 2, v: 0 }, { _id: 3, v: 0 }, { _id: 8, v: 0 }, { _id: 9, v: 0 }])
    const s = await compare(req({ sc: 'moved', tc: 'moved' }))
    const [src, dst] = [a.db('src').collection<Row>('moved'), a.db('dst').collection<Row>('moved')]
    await dst.updateOne({ _id: 1 }, { $set: { v: 7 } })
    await src.updateOne({ _id: 2 }, { $set: { v: 7 } })
    await src.deleteOne({ _id: 4 })
    await dst.insertOne({ _id: 5, v: 'mine' })
    await dst.updateOne({ _id: 8 }, { $set: { v: 7 } })
    await src.insertOne({ _id: 9, v: 0 })
    const { p, r } = await synced(s.jobId, { insertMissing: true, deleteExtra: true, overwrite: 'set' })
    expect(r).toMatchObject({ inserted: 0, deleted: 0, overwritten: 1, changed: 6, refused: 0 })
    expect(p.problems).toBe(6)
    expect(p.message).toMatch(/6 skipped \(changed since the comparison\)/)
    expect(r.problems.map((x) => `${x.op} ${x.key[0].v}: ${x.reason}`).sort()).toEqual([
      'delete 8: it was changed in dst.moved',
      'delete 9: it now exists in the source',
      'insert 4: it is no longer in the source',
      'insert 5: it now exists in dst.moved',
      'overwrite 1: it was changed in dst.moved',
      'overwrite 2: it was changed in the source'
    ])
    expect((await dst.find().sort({ _id: 1 }).toArray()).map((d) => [d._id, d.v])).toEqual([[1, 7], [2, 0], [3, 1], [5, 'mine'], [8, 7], [9, 0]])
    // The same sync again does not count what is done.
    expect(await cmp.plan({ compareJobId: s.jobId, direction: 'sourceToTarget', insertMissing: true, deleteExtra: true, overwrite: 'set' })).toMatchObject({ inserts: 2, deletes: 2, updates: 2 })
    expect(cmp.summary(s.jobId)).toMatchObject({ settled: { different: 1 }, stale: true })
  })

  it('names documents that the validation rules refuse', async () => {
    await fill('rules')
    await a.db('src').collection<Row>('rules').updateMany({ _id: { $lt: 2 } }, { $set: { ok: true } })
    await a.db('dst').collection('rules').drop().catch(() => {})
    await a.db('dst').createCollection('rules', { validator: { ok: true } })
    const s = await compare(req({ sc: 'rules', tc: 'rules' }))
    const { p, r } = await synced(s.jobId, { insertMissing: true })
    expect(r).toMatchObject({ inserted: 2, refused: 3 })
    expect(p.problems).toBe(3)
    expect(r.problems[0]).toMatchObject({ op: 'insert', kind: 'refused' })
    expect(r.problems[0].reason).toMatch(/failed validation/i)
    expect((await synced(s.jobId, { insertMissing: true, bypassValidation: true })).r).toMatchObject({ inserted: 3, refused: 0 })
  })

  it('names clashes on another unique index, and moves unique values between documents', async () => {
    await seed(a, 'src', 'uniq', [{ _id: 1, mail: 'b' }, { _id: 2, mail: 'a' }, { _id: 3, mail: 'x' }, { _id: 4, mail: 'free' }])
    await seed(a, 'dst', 'uniq', [{ _id: 1, mail: 'free' }, { _id: 2, mail: 'b' }, { _id: 9, mail: 'x' }])
    await a.db('dst').collection('uniq').createIndex({ mail: 1 }, { unique: true })
    const s = await compare(req({ sc: 'uniq', tc: 'uniq' }))
    const { r } = await synced(s.jobId, { insertMissing: true, overwrite: 'set' })
    expect(r).toMatchObject({ overwritten: 2, inserted: 1, refused: 1 })
    expect(r.problems[0].reason).toMatch(/duplicate key/i)
    expect((await all(a, 'dst', 'uniq')).map((d) => [Number(d._id), d.mail])).toEqual([[1, 'b'], [2, 'a'], [4, 'free'], [9, 'x']])
  })

  it('stops when the target refuses every write, and respects rights and read-only connections', async () => {
    const locked = await MongoMemoryServer.create({ auth: { enable: true, customRootName: 'root', customRootPwd: 'rootpw' } })
    const admin = await MongoClient.connect(locked.getUri(), { auth: { username: 'root', password: 'rootpw' }, authSource: 'admin' })
    try {
      await admin.db('admin').command({ createUser: 'reader', pwd: 'readpw', roles: [{ role: 'read', db: 'shop' }] })
      await admin.db('admin').command({ createUser: 'app', pwd: 'apppw', roles: [{ role: 'readWrite', db: 'shop' }] })
      await admin.db('shop').createCollection('c', { validator: { ok: true } })
      const open = async (user: string): Promise<string> => {
        const cfg = parseUri(locked.getUri().replace('mongodb://', `mongodb://${user}@`))
        return (await mgr.connect({ ...cfg, auth: { ...cfg.auth, authSource: 'admin' } })).connId
      }
      await seed(a, 'src', 'rights', [{ _id: 1, ok: true }, { _id: 2 }])
      const ro = await compare(req({ sc: 'rights', tc: 'c', tDb: 'shop', tConn: await open('reader:readpw') }))
      const p = await sync(ro.jobId, { insertMissing: true })
      expect(p.state).toBe('error')
      expect(p.error).toMatch(/Cannot write to shop\.c: not authorized on shop/)
      const app = await compare(req({ sc: 'rights', tc: 'c', tDb: 'shop', tConn: await open('app:apppw') }))
      const { p: q, r } = await synced(app.jobId, { insertMissing: true, bypassValidation: true })
      expect(r).toMatchObject({ inserted: 1, refused: 1 })
      expect(q.log!.join('\n')).toMatch(/may not bypass document validation/)
    } finally {
      await admin.close()
      await locked.stop()
    }
    const guarded = (await mgr.connect({ ...parseUri(serverA.getUri()), readOnly: true })).connId
    const s = await compare(req({ tConn: guarded }))
    expect(() => cmp.startSync({ compareJobId: s.jobId, direction: 'sourceToTarget', insertMissing: true, deleteExtra: false, overwrite: 'none' })).toThrow(/read-only/i)
    await expect(cmp.apply({ jobId: s.jobId, category: 'different', index: 0, direction: 'sourceToTarget', paths: [['name']], seen: { source: '', target: '' } })).rejects.toThrow(/read-only/i)
  })

  it('refuses to sync a collection onto itself through a second connection', async () => {
    const second = (await mgr.connect(parseUri(serverA.getUri()))).connId
    await seed(a, 'src', 'self', [{ _id: 1 }, { _id: 2 }])
    const s = await compare(req({ source: { connId: connA, db: 'src', coll: 'self', filter: { _id: 1 } }, target: { connId: second, db: 'src', coll: 'self', filter: {} } }))
    expect(s.sameCollection).toBe(true)
    expect(() => cmp.startSync({ compareJobId: s.jobId, direction: 'sourceToTarget', insertMissing: false, deleteExtra: true, overwrite: 'none' })).toThrow(/same collection/)
    expect(await a.db('src').collection('self').countDocuments()).toBe(2)
    await seed(b, 'src', 'items', [{ _id: 1 }])
    expect((await compare(req({ tConn: connB, tDb: 'src' }))).sameCollection).toBe(false)
  })

  it('can be cancelled', async () => {
    await fill('long', 20_000)
    const s = await compare(req({ sc: 'long', tc: 'long' }))
    const id = cmp.startSync({ compareJobId: s.jobId, direction: 'sourceToTarget', insertMissing: true, deleteExtra: false, overwrite: 'none' })
    await new Promise<void>((r) => running.set(id, r))
    cmp.cancel(id)
    expect((await wait(id)).state).toBe('cancelled')
    const n = await a.db('dst').collection('long').countDocuments()
    expect(n).toBeLessThan(20_000)
    expect(cmp.syncResult(id).inserted).toBe(n)
    // What is left can be synced afterwards.
    expect((await synced(s.jobId, { insertMissing: true })).r.inserted).toBe(20_000 - n)
  })

  it('leaves documents alone that a filter hides on the other side', async () => {
    await seed(a, 'src', 'hid', [{ _id: 1, on: true }, { _id: 2, on: true }, { _id: 3, on: true }])
    await seed(a, 'dst', 'hid', [{ _id: 1, on: true }, { _id: 2, on: false }, { _id: 4, on: true }])
    const s = await compare(req({ source: { connId: connA, db: 'src', coll: 'hid', filter: { on: true } }, target: { connId: connA, db: 'dst', coll: 'hid', filter: { on: true } } }))
    expect(s).toMatchObject({ onlySource: 2, outsideFilter: { onlySource: 1, onlyTarget: 0 } })
    expect((await entries(s.jobId, 'onlySource'))[0].outsideFilter).toBe(true)
    expect(await cmp.plan({ compareJobId: s.jobId, direction: 'sourceToTarget', insertMissing: true, deleteExtra: true, overwrite: 'none' })).toMatchObject({ inserts: 1, deletes: 1, leftAlone: 1 })
    expect((await synced(s.jobId, { insertMissing: true, deleteExtra: true })).r).toMatchObject({ inserted: 1, deleted: 1, changed: 0, refused: 0 })
  })
})

describe('collections that are missing, replaced or empty', () => {
  const rows = (n: number): Doc[] => Array.from({ length: n }, (_, i) => ({ _id: i + 1, v: i }))
  const left = (coll: string): Promise<number> => a.db('dst').collection(coll).countDocuments()

  it('does not take a missing collection for an empty one', async () => {
    await a.db('src').collection('gone').drop().catch(() => {})
    await seed(a, 'dst', 'gone', rows(3))
    const id = cmp.start(req({ sc: 'gone', tc: 'gone' }))
    expect(await wait(id)).toMatchObject({ state: 'error', error: 'The source collection src.gone does not exist' })
    expect(() => cmp.startSync({ compareJobId: id, direction: 'sourceToTarget', insertMissing: false, deleteExtra: true, overwrite: 'none' })).toThrow(/not finished/)
    const back = await wait(cmp.start(req({ source: { connId: connA, db: 'dst', coll: 'gone', filter: {} }, target: { connId: connA, db: 'src', coll: 'gone', filter: {} } })))
    expect(back).toMatchObject({ state: 'error', error: 'The target collection src.gone does not exist' })
    expect(await left('gone')).toBe(3)
  })

  it('refuses a sync when a collection was dropped, replaced or emptied after the comparison', async () => {
    const change: [string, RegExp, () => Promise<unknown>][] = [
      ['drop', /source collection src\.moved no longer exists/, () => a.db('src').collection('moved').drop()],
      ['replace', /source collection src\.moved was replaced/, () => seed(a, 'src', 'moved', rows(1))],
      ['empty', /src\.moved has no documents/, () => a.db('src').collection('moved').deleteMany({})],
      ['target', /target collection dst\.moved was replaced/, () => seed(a, 'dst', 'moved', rows(5))]
    ]
    for (const [name, text, act] of change) {
      await seed(a, 'src', 'moved', rows(2))
      await seed(a, 'dst', 'moved', rows(5))
      const s = await compare(req({ sc: 'moved', tc: 'moved' }))
      await act()
      const p = await sync(s.jobId, { deleteExtra: true, insertMissing: true })
      expect(p.state, name).toBe('error')
      expect(p.error, name).toMatch(text)
      expect(await left('moved'), name).toBe(5)
    }
  })

  it('empties the target from an empty source only when told so', async () => {
    await seed(a, 'src', 'void', [])
    await seed(a, 'dst', 'void', rows(4))
    const s = await compare(req({ sc: 'void', tc: 'void' }))
    const plan = await cmp.plan({ compareJobId: s.jobId, direction: 'sourceToTarget', insertMissing: true, deleteExtra: true, overwrite: 'set' })
    expect(plan).toMatchObject({ deletes: 4, fromEmpty: true })
    const p = await sync(s.jobId, { deleteExtra: true })
    expect(p).toMatchObject({ state: 'error' })
    expect(p.error).toMatch(/src\.void has no documents.*would delete all 4 documents.*Nothing was written/)
    expect(await left('void')).toBe(4)
    expect((await synced(s.jobId, { insertMissing: true })).r.deleted).toBe(0)
    expect((await synced(s.jobId, { deleteExtra: true, emptySource: true })).r.deleted).toBe(4)
    // A filter that finds nothing is no better than an empty collection.
    await seed(a, 'src', 'void', rows(2))
    await seed(a, 'dst', 'void', rows(4))
    const f = await compare(req({ source: { connId: connA, db: 'src', coll: 'void', filter: { v: 'nothing' } }, target: { connId: connA, db: 'dst', coll: 'void', filter: {} } }))
    expect((await sync(f.jobId, { deleteExtra: true })).error).toMatch(/no documents that match its filter/)
  })

  it('works for users who may not list collections', async () => {
    const locked = await MongoMemoryServer.create({ auth: { enable: true, customRootName: 'root', customRootPwd: 'rootpw' } })
    const admin = await MongoClient.connect(locked.getUri().replace('mongodb://', 'mongodb://root:rootpw@'))
    try {
      await admin.db('shop').collection<Row>('c').insertMany([{ _id: 1 }, { _id: 2 }])
      await admin.db('admin').command({ createRole: 'one', privileges: [{ resource: { db: 'shop', collection: 'c' }, actions: ['find'] }, { resource: { db: 'shop', collection: 'lost' }, actions: ['find'] }], roles: [] })
      await admin.db('admin').command({ createUser: 'narrow', pwd: 'pw', roles: ['one'] })
      const cfg = parseUri(locked.getUri().replace('mongodb://', 'mongodb://narrow:pw@'))
      const conn = (await mgr.connect({ ...cfg, auth: { ...cfg.auth, authSource: 'admin' } })).connId
      await seed(a, 'dst', 'narrow', rows(3))
      const from = (coll: string): CompareRequest => req({ source: { connId: conn, db: 'shop', coll, filter: {} }, target: { connId: connA, db: 'dst', coll: 'narrow', filter: {} } })
      const s = await compare(from('c'))
      expect((await synced(s.jobId, { deleteExtra: true })).r.deleted).toBe(1)
      expect((await wait(cmp.start(from('lost')))).error).toMatch(/shop\.lost does not exist/)
    } finally {
      await admin.close()
      await locked.stop()
    }
  })
})

describe('what was confirmed', () => {
  const o = { direction: 'sourceToTarget' as const, insertMissing: true, deleteExtra: true, overwrite: 'set' as const }
  const prepare = async (coll: string): Promise<string> => {
    await seed(a, 'src', coll, [{ _id: 1, v: 1 }, { _id: 2, v: 1 }])
    await seed(a, 'dst', coll, [{ _id: 1, v: 2 }, { _id: 3, v: 1 }, { _id: 4, v: 1 }])
    return (await compare(req({ sc: coll, tc: coll }))).jobId
  }
  const state = async (coll: string): Promise<string> => canon([await all(a, 'src', coll), await all(a, 'dst', coll)])

  it('is what runs, or nothing', async () => {
    const id = await prepare('conf')
    const before = await state('conf')
    const plan = await cmp.plan({ ...o, compareJobId: id })
    const confirmed = confirmedOf(o, plan)
    expect(confirmed).toMatchObject({ direction: 'sourceToTarget', inserts: 1, updates: 1, deletes: 2 })
    // Options changed behind the confirmation: other direction, other actions, other way to overwrite.
    const other = { ...o, compareJobId: id, confirmed }
    expect(() => cmp.startSync({ ...other, direction: 'targetToSource' })).toThrow(/not what was confirmed/)
    expect(() => cmp.startSync({ ...other, overwrite: 'replace' })).toThrow(/not what was confirmed/)
    expect(() => cmp.startSync({ ...other, bypassValidation: true })).toThrow(/not what was confirmed/)
    expect(() => cmp.startSync({ ...other, confirmed: { ...confirmed, into: { ...confirmed.into, coll: 'else' } } })).toThrow(/not what was confirmed/)
    expect(() => cmp.startSync({ ...other, confirmed: { ...confirmed, deleteExtra: false } })).toThrow(/not what was confirmed/)
    const p = await wait(cmp.startSync({ ...other, confirmed: { ...confirmed, deletes: 1 } }))
    expect(p.error).toMatch(/would delete 2 documents, 1 was confirmed.*Nothing was written/)
    expect(await state('conf')).toBe(before)
    expect((await wait(cmp.startSync(other))).state).toBe('done')
  })

  it('is asked for by every sync started in the window', async () => {
    const id = await prepare('conf2')
    const h = compareHandlers(cmp, (connId) => mgr.config(connId))
    expect(() => h.compareSyncStart({ ...o, compareJobId: id })).toThrow(/confirm/i)
    expect(() => h.compareSetSyncStart({ ...o, setJobId: 'x', jobIds: [id] })).toThrow(/confirm/i)
  })

  it('counts for every pair before the first one is written', async () => {
    await a.db('cl').dropDatabase()
    await b.db('cr').dropDatabase()
    for (const c of ['one', 'two']) {
      await seed(a, 'cl', c, [{ _id: 1 }])
      await seed(b, 'cr', c, [{ _id: 2 }])
    }
    const id = cmp.startSet({ source: { connId: connA, db: 'cl' }, target: { connId: connB, db: 'cr' }, base: { key: '_id', fields: { mode: 'all', paths: [] }, ignore: [], sample: 0 } })
    await wait(id)
    const jobIds = cmp.setSummary(id).rows.map((r) => r.jobId!)
    const r = { ...o, setJobId: id, jobIds }
    const confirmed = (await cmp.setPlan(r)).map((p) => confirmedOf(o, p))
    expect(() => cmp.startSetSync({ ...r, confirmed: confirmed.slice(1) })).toThrow(/not what was confirmed/)
    expect(() => cmp.startSetSync({ ...r, direction: 'targetToSource', confirmed })).toThrow(/not what was confirmed/)
    const p = await wait(cmp.startSetSync({ ...r, confirmed: [confirmed[0], { ...confirmed[1], inserts: 5 }] }))
    expect(p.error).toMatch(/cr\.two.*would insert 1 document, 5 were confirmed.*Nothing was written/)
    expect((await all(b, 'cr', 'one')).map((d) => Number(d._id))).toEqual([2])
    expect((await wait(cmp.startSetSync({ ...r, confirmed }))).state).toBe('done')
    expect((await all(b, 'cr', 'one')).map((d) => Number(d._id))).toEqual([1])
  })
})

describe('closing a comparison that is in use', () => {
  it('lets a running sync and a running export finish', async () => {
    // Little memory: the records are in the temporary file that closing removes.
    const small = new Comparisons(mgr, (p) => {
      if (p.state === 'running') return void (p.done > 0 && running.get(p.jobId)?.())
      finals.set(p.jobId, p)
      waiters.get(p.jobId)?.(p)
    }, undefined, 20_000)
    const dir = await fs.mkdtemp(join(tmpdir(), 'cmp-close-'))
    try {
      const n = 20_000
      await seed(a, 'src', 'busy', Array.from({ length: n }, (_, i) => ({ _id: i, pad: 'x'.repeat(100) })))
      for (const kind of ['sync', 'set', 'export'] as const) {
        await a.db('busy2').dropDatabase()
        await seed(a, 'busy2', 'busy', [])
        const single = kind === 'set' ? null : small.start(req({ sc: 'busy', tc: 'busy', tDb: 'busy2' }))
        const id = single ?? small.startSet({ source: { connId: connA, db: 'src' }, target: { connId: connA, db: 'busy2' }, pairs: [{ source: 'busy', target: 'busy' }], base: { key: '_id', fields: { mode: 'all', paths: [] }, ignore: [], sample: 0 } })
        expect((await wait(id)).state).toBe('done')
        const act = { direction: 'sourceToTarget' as const, insertMissing: true, deleteExtra: false, overwrite: 'none' as const }
        const path = join(dir, 'out.jsonl')
        const job =
          kind === 'sync'
            ? small.startSync({ ...act, compareJobId: id })
            : kind === 'set'
              ? small.startSetSync({ ...act, setJobId: id, jobIds: small.setSummary(id).rows.map((r) => r.jobId!) })
              : small.startExport({ jobId: id, path, format: 'jsonl', categories: ['onlySource'] })
        small.dispose(id)
        expect(() => (kind === 'set' ? small.setSummary(id) : small.summary(id))).toThrow(/no longer available/)
        const p = await wait(job)
        expect(p.state, `${kind}: ${p.error}`).toBe('done')
        if (kind === 'export') expect((await fs.readFile(path, 'utf8')).trim().split('\n')).toHaveLength(n)
        else expect(await a.db('busy2').collection('busy').countDocuments(), kind).toBe(n)
      }
    } finally {
      small.cancelAll()
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})

describe('ignored parts in a sync', () => {
  it('stay in the target, with renamed fields as well, and conflicts are named', async () => {
    await seed(a, 'src', 'parts', [{ _id: 1, a: 2 }, { _id: 2, a: 1, meta: { note: 'S', x: 1 } }, { _id: 3, meta: 5 }, { _id: 4, a: 1 }])
    await seed(a, 'dst', 'parts', [{ _id: 1, a: 1, meta: { note: 'K', y: 1 } }, { _id: 2, a: 1 }, { _id: 3, meta: { note: 'K' } }, { _id: 4, a: 1, meta: { note: 'K' } }])
    for (const direction of ['sourceToTarget', 'targetToSource'] as const) {
      const s = await compare(req({ sc: 'parts', tc: 'parts', ignore: ['meta.note'], rename: [{ source: 'meta.x', target: 'meta.y' }], options: {} }))
      if (direction === 'sourceToTarget') {
        expect(s).toMatchObject({ different: 3, identical: 1 })
        const { r } = await synced(s.jobId, { direction, overwrite: 'set' })
        expect(r).toMatchObject({ overwritten: 2, refused: 1 })
        expect(r.problems[0].reason).toMatch(/"meta" holds fields that are not compared/)
        expect((await all(a, 'dst', 'parts')).map((d) => canon(d.meta ?? null))).toEqual([canon({ note: 'K' }), canon({ y: new Int32(1) }), canon({ note: 'K' }), canon({ note: 'K' })])
      } else {
        expect(s.different).toBe(1)
        expect((await synced(s.jobId, { direction, overwrite: 'set' })).r).toMatchObject({ overwritten: 1, refused: 0 })
        expect(canon((await all(a, 'src', 'parts'))[2].meta)).toBe(canon({}))
      }
    }
  })
})

describe('pairing', () => {
  it('matches by several fields', async () => {
    await seed(a, 'src', 'multi', [{ _id: 1, c: 'de', n: 1, v: 1 }, { _id: 2, c: 'de', n: 2, v: 1 }, { _id: 3, c: 'fr', n: 1, v: 1 }])
    await seed(a, 'dst', 'multi', [{ _id: 7, c: 'fr', n: 1, v: 1 }, { _id: 8, c: 'de', n: 1.0, v: 2 }, { _id: 9, c: 'it', n: 1, v: 1 }])
    const s = await compare(req({ sc: 'multi', tc: 'multi', keys: ['c', 'n'], ignore: ['_id'] }))
    expect(s).toMatchObject({ onlySource: 1, onlyTarget: 1, different: 1, identical: 1 })
    expect((await entries(s.jobId, 'onlySource'))[0].key).toEqual([{ v: 'de' }, { v: new Int32(2) }])
    await synced(s.jobId, { insertMissing: true, deleteExtra: true, overwrite: 'replace' })
    expect((await all(a, 'dst', 'multi')).map((d) => [Number(d._id), d.c, Number(d.v)])).toEqual([[2, 'de', 1], [7, 'fr', 1], [8, 'de', 1]])
  })

  it('never writes to groups it cannot tell apart, unless told to', async () => {
    const src = [{ _id: 1, k: 'a', v: 1 }, { _id: 2, k: 'a', v: 2 }, { _id: 3, k: 'a', v: 3 }, { _id: 4, k: 'b', v: 1 }, { _id: 5, k: 'b', v: 1 }, { _id: 6, k: 'c', v: 1 }]
    const dst = [{ _id: 21, k: 'a', v: 1 }, { _id: 2, k: 'a', v: 9 }, { _id: 23, k: 'a', v: 8 }, { _id: 24, k: 'a', v: 7 }, { _id: 26, k: 'c', v: 1 }]
    await seed(a, 'src', 'dups', src)
    await seed(a, 'dst', 'dups', dst)
    const s = await compare(req({ sc: 'dups', tc: 'dups', key: 'k', ignore: ['_id'] }))
    // a: v 1 is equal, _id 2 is on both sides, 3 against 23 and 24 is unclear. b: missing as a whole.
    expect(s).toMatchObject({ sourceCount: 6, targetCount: 5, identical: 2, different: 1, unpaired: 1, onlySource: 2, onlyTarget: 0 })
    const [u] = await entries(s.jobId, 'unpaired')
    expect(u).toMatchObject({ key: [{ v: 'a' }], unpaired: { reason: 'duplicates', source: 1, target: 2 } })
    const d = await cmp.details(s.jobId, 'unpaired', 0)
    expect([d.group!.source.length, d.group!.target.length]).toEqual([3, 4])
    const { r } = await synced(s.jobId, { insertMissing: true, deleteExtra: true, overwrite: 'set' })
    expect(r).toMatchObject({ inserted: 2, overwritten: 1, deleted: 0, changed: 0, refused: 0 })
    expect((await all(a, 'dst', 'dups')).map((x) => [Number(x._id), Number(x.v)])).toEqual([[2, 2], [4, 1], [5, 1], [21, 1], [23, 8], [24, 7], [26, 1]])

    await seed(a, 'dst', 'dups', dst)
    const byId = await compare(req({ sc: 'dups', tc: 'dups', key: 'k', ignore: ['_id'], duplicates: 'byId' }))
    expect(byId).toMatchObject({ identical: 2, different: 2, unpaired: 0, onlySource: 2, onlyTarget: 1 })
    expect((await synced(byId.jobId, { insertMissing: true, deleteExtra: true, overwrite: 'set' })).r).toMatchObject({ inserted: 2, overwritten: 2, deleted: 1 })
    expect((await all(a, 'dst', 'dups')).map((x) => [Number(x._id), Number(x.v)])).toEqual([[2, 2], [4, 1], [5, 1], [21, 1], [23, 3], [26, 1]])
  })

  it('does not take the end of a sample for missing documents', async () => {
    const docs = [{ _id: 1, k: 'a' }, { _id: 2, k: 'a' }, { _id: 3, k: 'a' }, { _id: 4, k: 'b' }]
    await seed(a, 'src', 'cut', docs)
    await seed(a, 'dst', 'cut', docs.map((d) => ({ ...d, _id: d._id + 10 })))
    const s = await compare(req({ sc: 'cut', tc: 'cut', key: 'k', ignore: ['_id'], duplicates: 'byId', sample: 2 }))
    // The third source document is beyond the sample, so nothing can be said about this group.
    expect(s).toMatchObject({ sourceCount: 2, sampled: true, unpaired: 1, onlyTarget: 0, identical: 0 })
  })

  it('checks groups that were missing as a whole before it inserts them', async () => {
    await seed(a, 'src', 'late', [...Array.from({ length: 1200 }, (_, i) => ({ _id: i, k: 'a' })), { _id: 5000, k: 'b' }, { _id: 5001, k: 'b' }])
    await seed(a, 'dst', 'late', [])
    const s = await compare(req({ sc: 'late', tc: 'late', key: 'k' }))
    await a.db('dst').collection<Row>('late').insertOne({ _id: 9999, k: 'b' })
    expect((await synced(s.jobId, { insertMissing: true })).r).toMatchObject({ inserted: 1200, changed: 2 })
  })

  it('sets documents aside whose match field holds a list', async () => {
    await seed(a, 'src', 'lists', [{ _id: 1, k: 1, j: 1 }, { _id: 2, k: [1, 2], j: 1 }, { _id: 3, k: [3], j: [4] }, { _id: 5, k: 5, j: 5 }])
    await seed(a, 'dst', 'lists', [{ _id: 1, k: 1, j: 1 }, { _id: 5, k: 5, j: 6 }])
    for (const keys of [['k'], ['k', 'j']]) {
      const s = await compare(req({ sc: 'lists', tc: 'lists', keys }))
      expect(s, keys.join()).toMatchObject({ sourceCount: 4, targetCount: 2, identical: 1, unpaired: 2 })
      const list = await entries(s.jobId, 'unpaired')
      expect(list.map((e) => [Number(e.key[0].v), e.unpaired!.reason]).sort()).toEqual([[2, 'list'], [3, 'list']])
      expect((await cmp.details(s.jobId, 'unpaired', 0)).source).not.toBeNull()
    }
  })

  it('compares fields with different names', async () => {
    await seed(a, 'src', 'names', [{ _id: 1, email: 'a', address: { zip: 1 } }, { _id: 2, email: 'b', address: { zip: 2 } }, { _id: 3, email: 'c', address: { zip: 3 } }])
    await seed(a, 'dst', 'names', [{ _id: 11, mail: 'a', address: { postcode: 1 } }, { _id: 12, mail: 'b', address: { postcode: 9 } }])
    const rename = [{ source: 'email', target: 'mail' }, { source: 'address.zip', target: 'address.postcode' }]
    const r = req({ sc: 'names', tc: 'names', key: 'email', ignore: ['_id'], rename })
    const s = await compare(r)
    expect(s).toMatchObject({ identical: 1, different: 1, onlySource: 1 })
    expect(await diffs(s.jobId, 0)).toEqual(['changed:address.zip'])
    expect((await cmp.details(s.jobId, 'different', 0)).target!.root.children!.map((n) => [n.name, n.path])).toEqual([['_id', '_id'], ['mail', 'email'], ['address', 'address']])
    await synced(s.jobId, { insertMissing: true, overwrite: 'set' })
    expect(await a.db('dst').collection('names').find().sort({ mail: 1 }).toArray()).toEqual([
      { _id: 11, mail: 'a', address: { postcode: 1 } },
      { _id: 12, mail: 'b', address: { postcode: 2 } },
      { _id: 3, mail: 'c', address: { postcode: 3 } }
    ])
    await a.db('dst').collection<Row>('names').updateOne({ mail: 'a' }, { $set: { 'address.postcode': 77 } })
    const back = await compare(r)
    await synced(back.jobId, { direction: 'targetToSource', overwrite: 'replace' })
    expect(await a.db('src').collection('names').findOne({ email: 'a' })).toEqual({ _id: 1, email: 'a', address: { zip: 77 } })
  })
})

describe('chosen documents and fields', () => {
  beforeAll(async () => {
    await seed(a, 'src', 'pick', Array.from({ length: 10 }, (_, i) => ({ _id: i, ...(i % 2 ? { a: 1 } : { b: 1 }), l: [1, 2] })))
  })
  const fresh = async (): Promise<string> => {
    await seed(a, 'dst', 'pick', Array.from({ length: 10 }, (_, i) => ({ _id: i, ...(i % 2 ? { a: 2 } : { b: 2 }), l: [1, 2] })))
    return (await compare(req({ sc: 'pick', tc: 'pick', options: {} }))).jobId
  }
  const done = async (): Promise<number[]> => (await a.db('dst').collection<Row>('pick').find({ $or: [{ a: 1 }, { b: 1 }] }).sort({ _id: 1 }).toArray()).map((d) => Number(d._id))

  it('syncs ticked documents only', async () => {
    const id = await fresh()
    const pick = { different: { indexes: [7, 2] } }
    expect(await cmp.plan({ compareJobId: id, direction: 'sourceToTarget', insertMissing: true, deleteExtra: true, overwrite: 'set', pick })).toMatchObject({ updates: 2, inserts: 0, deletes: 0 })
    await synced(id, { overwrite: 'set', pick })
    expect(await done()).toEqual([2, 7])
    expect((await entries(id, 'different')).filter((e) => e.settled).map((e) => e.index)).toEqual([2, 7])
  })

  it('syncs all that match a filter except some', async () => {
    const id = await fresh()
    await synced(id, { overwrite: 'set', pick: { different: { filter: { field: 'a' }, except: [3] } } })
    expect(await done()).toEqual([1, 5, 7, 9])
  })

  it('takes one field of one document, both ways', async () => {
    await seed(a, 'src', 'field', [{ _id: 1, a: 1, b: 1, o: { x: 1, y: 1 } }])
    await seed(a, 'dst', 'field', [{ _id: 1, a: 2, b: 2, o: { x: 2, y: 2 } }])
    const s = await compare(req({ sc: 'field', tc: 'field', options: {} }))
    const d = await cmp.details(s.jobId, 'different', 0)
    const seen = { source: d.source!.hash, target: d.target!.hash }
    const e = await cmp.apply({ jobId: s.jobId, category: 'different', index: 0, direction: 'sourceToTarget', paths: [d.diffs.find((x) => x.path === 'o.x')!.take!], seen })
    expect(e).toMatchObject({ total: 3 })
    expect(await a.db('dst').collection('field').findOne()).toEqual({ _id: 1, a: 2, b: 2, o: { x: 1, y: 2 } })
    await expect(cmp.apply({ jobId: s.jobId, category: 'different', index: 0, direction: 'sourceToTarget', paths: [['a']], seen })).rejects.toThrow(/changed in the meantime/)
    const d2 = await cmp.details(s.jobId, 'different', 0)
    expect(d2.changed).toBe(false)
    const e2 = await cmp.apply({ jobId: s.jobId, category: 'different', index: 0, direction: 'targetToSource', paths: d2.diffs.map((x) => x.take!), seen: { source: d2.source!.hash, target: d2.target!.hash } })
    expect(e2.settled).toBe(true)
    expect(await a.db('src').collection('field').findOne()).toEqual({ _id: 1, a: 2, b: 2, o: { x: 1, y: 2 } })
  })

  it('compares one entry again after an edit', async () => {
    const id = await fresh()
    await a.db('dst').collection<Row>('pick').updateOne({ _id: 1 }, { $set: { a: 1 } })
    await a.db('dst').collection<Row>('pick').updateOne({ _id: 3 }, { $set: { c: 1 } })
    expect((await cmp.details(id, 'different', 1)).changed).toBe(true)
    expect(await cmp.refresh(id, 'different', 1)).toMatchObject({ settled: true })
    expect(await cmp.refresh(id, 'different', 3)).toMatchObject({ total: 2, paths: ['a', 'c'] })
    expect((await cmp.result(id, 'different', 0, 10, { field: 'c' })).entries.map((e) => e.index)).toEqual([3])
    const { r } = await synced(id, { overwrite: 'set' })
    expect(r).toMatchObject({ overwritten: 9, changed: 0 })
    await a.db('dst').collection<Row>('pick').updateOne({ _id: 1 }, { $set: { a: 5 } })
    expect((await cmp.refresh(id, 'different', 1)).settled).toBeUndefined()
  })
})

describe('several collections', () => {
  const run = async (r: Partial<CompareSetRequest>): Promise<{ p: JobProgress; s: CompareSetSummary }> => {
    const id = cmp.startSet({
      source: { connId: connA, db: 'left' },
      target: { connId: connB, db: 'right' },
      base: { key: '_id', fields: { mode: 'all', paths: [] }, ignore: [], sample: 0, options: {} },
      ...r
    })
    const p = await wait(id)
    return { p, s: cmp.setSummary(id) }
  }
  const setup = async (): Promise<void> => {
    await a.db('left').dropDatabase()
    await b.db('right').dropDatabase()
    await seed(a, 'left', 'one', [{ _id: 1, v: 1 }, { _id: 2, v: 1 }])
    await seed(b, 'right', 'one', [{ _id: 1, v: 2 }, { _id: 3, v: 1 }])
    await seed(a, 'left', 'two', [{ _id: 1 }])
    await seed(b, 'right', 'two', [{ _id: 1 }])
    await seed(a, 'left', 'mine', [{ _id: 1 }])
    await seed(b, 'right', 'theirs', [{ _id: 1 }, { _id: 2 }])
    await a.db('left').createCollection('seen', { viewOn: 'one', pipeline: [] })
    await a.db('left').collection('one').createIndex({ v: 1 }, { unique: false, name: 'v_1' })
  }

  it('compares a database with another and syncs chosen pairs', async () => {
    await setup()
    const { p, s } = await run({})
    expect(p.state, p.error).toBe('done')
    expect(s.state).toBe('done')
    expect(s.rows.map((r) => [r.source, r.target, r.state, r.documents])).toEqual([
      ['mine', null, 'source', 1],
      ['one', 'one', 'done', undefined],
      ['seen', null, 'skipped', undefined],
      [null, 'theirs', 'target', 2],
      ['two', 'two', 'done', undefined]
    ])
    const [one, two] = s.rows.filter((r) => r.jobId)
    expect(one.counts).toMatchObject({ different: 1, onlySource: 1, onlyTarget: 1 })
    expect(one.indexes).toBe(1)
    expect(two.counts).toMatchObject({ identical: 1, different: 0 })
    expect((await cmp.result(one.jobId!, 'different', 0, 5)).entries).toHaveLength(1)
    const o = { setJobId: s.jobId, jobIds: [one.jobId!, two.jobId!], direction: 'sourceToTarget' as const, insertMissing: true, deleteExtra: true, overwrite: 'set' as const }
    expect((await cmp.setPlan(o)).map((x) => [x.into.coll, x.inserts, x.deletes, x.updates])).toEqual([['one', 1, 1, 1], ['two', 0, 0, 0]])
    const f = await wait(cmp.startSetSync(o))
    expect(f.state, f.error).toBe('done')
    expect(cmp.syncResult(f.jobId)).toMatchObject({ inserted: 1, deleted: 1, overwritten: 1, problems: [] })
    expect(canon(await all(b, 'right', 'one'))).toBe(canon(await all(a, 'left', 'one')))
    cmp.dispose(s.jobId)
    expect(() => cmp.setSummary(s.jobId)).toThrow(/no longer available/)
    expect(() => cmp.summary(one.jobId!)).toThrow(/no longer available/)
  })

  it('goes on after a pair that fails and reports it', async () => {
    await setup()
    await a.db('left').collection('two').drop()
    await b.db('right').collection('two').drop()
    await b.db('right').createCollection('two', { validator: { ok: true } })
    await seed(a, 'left', 'two', [{ _id: 1 }])
    const { s } = await run({ pairs: [{ source: 'two', target: 'two' }, { source: 'one', target: 'one' }, { source: 'nope', target: 'gone' }, { source: 'mine', target: 'absent' }] })
    expect(s.rows.map((r) => r.state)).toEqual(['done', 'done', 'error', 'source'])
    const f = await wait(cmp.startSetSync({ setJobId: s.jobId, jobIds: s.rows.flatMap((r) => r.jobId ?? []), direction: 'sourceToTarget', insertMissing: true, deleteExtra: false, overwrite: 'none' }))
    expect(f).toMatchObject({ state: 'done', problems: 1 })
    expect(cmp.syncResult(f.jobId).problems[0]).toMatchObject({ coll: 'right.two', kind: 'refused' })
    expect(() => cmp.startSet({ source: { connId: connA, db: 'left' }, target: { connId: connB, db: 'right' }, base: { key: '_id', fields: { mode: 'all', paths: [] }, ignore: [], sample: 0 }, pairs: [{ source: 'a', target: 'x' }, { source: 'b', target: 'x' }] })).toThrow(/more than one pair/)
    expect(() => cmp.startSet({ source: { connId: connA, db: 'left' }, target: { connId: connA, db: 'left' }, base: { key: '_id', fields: { mode: 'all', paths: [] }, ignore: [], sample: 0 } })).toThrow(/same database/)
  })
})

describe('indexes, options and export', () => {
  it('compares indexes and collection options', async () => {
    await seed(a, 'src', 'ix', [{ _id: 1, t: 'x' }])
    await seed(b, 'dst', 'ix', [{ _id: 1, t: 'x' }])
    const [x, y] = [a.db('src').collection('ix'), b.db('dst').collection('ix')]
    await x.createIndex({ a: 1, b: -1 }, { name: 'both' })
    await y.createIndex({ a: 1, b: -1 }, { name: 'other name' })
    await x.createIndex({ c: 1 }, { unique: true })
    await y.createIndex({ c: 1 })
    await x.createIndex({ t: 'text' }, { weights: { t: 3 } })
    await y.createIndex({ d: 1 }, { expireAfterSeconds: 60 })
    await a.db('src').command({ collMod: 'ix', validator: { t: { $exists: true } } })
    const s = await compare(req({ sc: 'ix', tc: 'ix', tConn: connB }))
    const st = await cmp.structure(s.jobId)
    expect(st.equalIndexes).toBe(1)
    expect(st.notes).toEqual([])
    expect(st.indexes.map((i) => [i.name, i.kind])).toEqual([['c_1', 'different'], ['t_text', 'onlySource'], ['d_1', 'onlyTarget']])
    expect(st.indexes[0].createOnTarget).toBe("db.ix.createIndex({ c: 1 }, { name: 'c_1', unique: true })")
    expect(st.indexes[1].createOnTarget).toMatch(/weights: \{ t: 3 \}/)
    expect(st.options.map((o) => o.name)).toContain('validator')
  })

  it('exports CSV and JSON Lines', async () => {
    await seed(a, 'src', 'items', base())
    await seed(a, 'dst', 'items', changed())
    const s = await compare(req({ ignore: ['updatedAt'], options: {} }))
    const dir = await fs.mkdtemp(join(tmpdir(), 'sw-cmp-'))
    try {
      const run = async (format: 'csv' | 'jsonl', categories: CompareCategory[]): Promise<string> => {
        const path = join(dir, `out.${format}`)
        const f = await wait(cmp.startExport({ jobId: s.jobId, path, format, categories }))
        expect(f.state, f.error).toBe('done')
        expect(await fs.readdir(dir)).not.toContain(`out.${format}.part`)
        return fs.readFile(path, 'utf8')
      }
      const csv = (await run('csv', ['different', 'onlySource'])).trim().split('\n')
      expect(csv[0]).toBe('category,_id,path,change,source,target,note')
      expect(csv[1]).toBe(`different,${oid(2).toHexString()},address.city,changed,Paris,Lyon,`)
      expect(csv[2]).toBe(`different,${oid(2).toHexString()},address.country,only in target,,FR,`)
      expect(csv.at(-1)).toMatch(new RegExp(`^onlySource,${oid(4).toHexString()},`))
      const lines = (await run('jsonl', ['different', 'onlyTarget'])).trim().split('\n').map((l) => EJSON.parse(l, { relaxed: false }) as Doc)
      expect(lines).toHaveLength(3)
      expect(lines[0]).toMatchObject({ category: 'different', key: [{ field: '_id' }], differences: [{ path: 'address.city', change: 'changed', source: 'Paris', target: 'Lyon' }, { path: 'address.country', change: 'added', target: 'FR' }] })
      expect((lines[2].target as Doc).name).toBe('f')
      const bad = await wait(cmp.startExport({ jobId: s.jobId, path: join(dir, 'no', 'such.csv'), format: 'csv', categories: ['different'] }))
      expect(bad.state).toBe('error')
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
