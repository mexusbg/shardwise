import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import type { Collection, CreateCollectionOptions } from 'mongodb'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Double, Int32, Long, Timestamp } from 'bson'
import type { Doc, JobProgress } from '@shared/api'
import type { CompareRequest, CompareSummary, SyncRequest, SyncResult } from '@shared/compareApi'
import { parseUri } from '@shared/connection'
import { ConnectionManager } from '../src/main/mongo/manager'
import { ChangeHistory } from '../src/main/changes/store'
import { Comparisons } from '../src/main/compare/compare'
import { document, element, T, valOf } from '../src/main/compare/raw'
import { writeRaw } from '../src/main/mongo/rawBson'

/** Rare situations of Diff & Sync: lists in match fields, collations, servers that give up in the middle. */

let server: MongoMemoryServer
let client: MongoClient
let mgr: ConnectionManager
let cmp: Comparisons
let history: ChangeHistory
let conn: string
let dir: string
const finals = new Map<string, JobProgress>()
const waiters = new Map<string, (p: JobProgress) => void>()

const wait = (jobId: string): Promise<JobProgress> => {
  const done = finals.get(jobId)
  return done ? Promise.resolve(done) : new Promise((r) => waiters.set(jobId, r))
}
type Row = Doc & { _id: string | number }
const coll = (db: 'src' | 'dst', name: string): Collection<Row> => client.db(db).collection<Row>(name)

async function seed(name: string, source: Doc[], target: Doc[], o: { source?: CreateCollectionOptions; target?: CreateCollectionOptions } = {}): Promise<void> {
  for (const [db, docs, options] of [
    ['src', source, o.source],
    ['dst', target, o.target]
  ] as const) {
    await coll(db, name).drop().catch(() => {})
    await client.db(db).createCollection(name, options)
    if (docs.length) await coll(db, name).insertMany(docs as never)
  }
}

type Extra = Partial<CompareRequest> & { sourceFilter?: Doc; targetFilter?: Doc; targetConn?: string }
async function compare(name: string, { sourceFilter, targetFilter, targetConn, ...p }: Extra = {}): Promise<{ s: CompareSummary; p: JobProgress }> {
  const id = cmp.start({
    source: { connId: conn, db: 'src', coll: name, filter: sourceFilter ?? {} },
    target: { connId: targetConn ?? conn, db: 'dst', coll: name, filter: targetFilter ?? {} },
    key: '_id',
    fields: { mode: 'all', paths: [] },
    ignore: [],
    sample: 0,
    options: {},
    ...p
  })
  const f = await wait(id)
  expect(f.state, f.error).toBe('done')
  return { s: cmp.summary(id), p: f }
}
const request = (s: CompareSummary, o: Partial<SyncRequest>): SyncRequest => ({ compareJobId: s.jobId, direction: 'sourceToTarget', insertMissing: false, deleteExtra: false, overwrite: 'none', ...o })
async function sync(s: CompareSummary, o: Partial<SyncRequest>): Promise<{ p: JobProgress; r: SyncResult }> {
  const p = await wait(cmp.startSync(request(s, o)))
  return { p, r: cmp.syncResult(p.jobId) }
}
const failOnce = (data: Doc): Promise<unknown> => client.db('admin').command({ configureFailPoint: 'failCommand', mode: { times: 1 }, data })
const kept = (name: string): number => history.batches('cfg', { db: 'dst', coll: name, limit: 10 }).reduce((n, b) => n + b.count, 0)

beforeAll(async () => {
  server = await MongoMemoryServer.create({ instance: { args: ['--setParameter', 'enableTestCommands=1'] } })
  client = await MongoClient.connect(server.getUri())
  mgr = new ConnectionManager()
  conn = (await mgr.connect({ ...parseUri(server.getUri()), id: 'cfg', name: 'Local' })).connId
  dir = await fs.mkdtemp(join(tmpdir(), 'sw-cases-'))
  history = new ChangeHistory(dir, mgr)
  cmp = new Comparisons(
    mgr,
    (p) => {
      if (p.state === 'running') return
      finals.set(p.jobId, p)
      waiters.get(p.jobId)?.(p)
    },
    history
  )
})
afterAll(async () => {
  cmp?.cancelAll()
  history?.close()
  await mgr?.closeAll()
  await client?.close()
  await server?.stop()
  if (dir) await fs.rm(dir, { recursive: true, force: true })
})

describe('a sample with lists in the match field', () => {
  const docs = (n: number, lists: number): Doc[] => Array.from({ length: n }, (_, i) => ({ _id: i, k: i < lists ? [i, i + 1000] : i }))

  it('ends where it was cut, not at the end of the source', async () => {
    await seed('list', docs(200, 1), docs(200, 1))
    const { s } = await compare('list', { key: 'k', sample: 10 })
    expect(s).toMatchObject({ sampled: true, sourceCount: 10, onlySource: 0, onlyTarget: 0, different: 0, identical: 9, unpaired: 2 })
    await seed('list', docs(200, 50), docs(200, 50))
    expect((await compare('list', { key: 'k', sample: 10 })).s).toMatchObject({ sampled: true, onlyTarget: 0, identical: 0 })
  })

  it('does not split the last group', async () => {
    const group = (from: number, x: number): Doc[] => Array.from({ length: 6 }, (_, i) => ({ _id: from + i, k: 5, x }))
    await seed('list', [{ _id: 1, k: [0, 9] }, { _id: 2, k: [0, 8] }, ...group(10, 1)], group(100, 2))
    const { s } = await compare('list', { key: 'k', duplicates: 'byId', sample: 5 })
    expect(s).toMatchObject({ sampled: true, onlyTarget: 0 })
    // The document that ends the sample is a list with the value of the last group: more of the group can follow.
    await seed('list', [{ _id: 1, k: 5, x: 1 }, { _id: 2, k: [5, 9] }, { _id: 3, k: 5, x: 1 }], [{ _id: 1, k: 5, x: 1 }, { _id: 9, k: 5, x: 1 }])
    const two = (await compare('list', { key: 'k', duplicates: 'byId', sample: 1 })).s
    expect(two).toMatchObject({ sampled: true, onlyTarget: 0 })
  })
})

describe('collections with their own collation', () => {
  const ci: CreateCollectionOptions = { collation: { locale: 'en', strength: 2 } }

  it('filter like a query there, and compare byte by byte', async () => {
    const docs = (n: number): Doc[] => ['b', 'A', 'a1', 'B1'].map((_id, i) => ({ _id, city: i % 2 ? 'ROME' : 'Rome', k: i % 2 ? 'x' : 'X', n }))
    await seed('own', [...docs(1), { _id: 'c', city: 'Oslo', k: 'z', n: 1 }], [...docs(1), { _id: 'd', city: 'Oslo', k: 'z', n: 1 }], { source: ci, target: ci })
    await coll('dst', 'own').updateOne({ _id: 'b' }, { $set: { city: 'rome' } })
    const both = { sourceFilter: { city: 'rome' }, targetFilter: { city: 'rome' } }
    expect((await compare('own', both)).s).toMatchObject({ sourceCount: 4, targetCount: 4, identical: 3, different: 1, onlySource: 0, onlyTarget: 0 })
    // "x" and "X" are two match values.
    const grouped = (await compare('own', { ...both, key: 'k', duplicates: 'byId' })).s
    expect(grouped).toMatchObject({ sourceCount: 4, unpaired: 0, identical: 3, different: 1 })
    expect((await compare('own', { ...both, sample: 2 })).s).toMatchObject({ sampled: true, sourceCount: 2, identical: 2, onlyTarget: 0 })
    // A filter without text needs no collation.
    expect((await compare('own', { sourceFilter: { n: { $gt: 0 } }, targetFilter: { n: 1 } })).s).toMatchObject({ sourceCount: 5, targetCount: 5, onlySource: 1, onlyTarget: 1 })
    const group = (from: string): Doc[] => ['Rome', 'rome'].map((city, i) => ({ _id: `${from}${i}`, city, k: 'X', n: from }))
    await coll('src', 'own').insertMany(group('p') as never)
    await coll('dst', 'own').insertMany(group('q') as never)
    const { s } = await compare('own', { ...both, key: 'k' })
    expect(s.unpaired).toBe(1)
    const shown = await cmp.details(s.jobId, 'unpaired', 0)
    expect(shown.group!.source).toHaveLength(4)
    expect(shown.group!.target).toHaveLength(4)
  })

  it('set documents with a list aside there as well', async () => {
    await seed('own', [{ _id: 1, t: 'a', k: ['p', 'q'] }, { _id: 2, t: 'a', k: 'r' }], [{ _id: 2, t: 'A', k: 'r' }], { source: ci, target: ci })
    expect((await compare('own', { key: 'k', sourceFilter: { t: 'A' }, targetFilter: { t: 'a' } })).s).toMatchObject({ unpaired: 1, different: 1, onlySource: 0 })
  })

  it('are sorted on disk where the server does not do that by itself', async () => {
    const docs = Array.from({ length: 400 }, (_, i) => ({ _id: i, v: 'x'.repeat(1000) }))
    await seed('own', docs, docs, { source: ci })
    const admin = client.db('admin')
    const { was } = await admin.command({ setParameter: 1, internalQueryMaxBlockingSortMemoryUsageBytes: 100_000 })
    await admin.command({ setParameter: 1, allowDiskUseByDefault: false })
    try {
      expect((await compare('own')).s.identical).toBe(400)
    } finally {
      await admin.command({ setParameter: 1, allowDiskUseByDefault: true })
      await admin.command({ setParameter: 1, internalQueryMaxBlockingSortMemoryUsageBytes: was })
    }
  })

  it('write only over the document as it was read, upper and lower case included', async () => {
    await seed('own', [{ _id: 1, v: 'new' }], [{ _id: 1, v: 'old' }], { target: ci })
    const { s } = await compare('own')
    await failOnce({ failCommands: ['update'], blockConnection: true, blockTimeMS: 700 })
    const id = cmp.startSync(request(s, { overwrite: 'set' }))
    // The write waits at the server; meanwhile somebody changes the case only.
    await new Promise((r) => setTimeout(r, 350))
    await client.db('dst').command({ findAndModify: 'own', query: { _id: 1 }, update: { $set: { v: 'OLD' } } })
    await wait(id)
    expect(cmp.syncResult(id)).toMatchObject({ overwritten: 0, changed: 1 })
    expect(await coll('dst', 'own').findOne()).toEqual({ _id: 1, v: 'OLD' })
  })
})

describe('chosen fields that do not exist', () => {
  const only = (...paths: string[]): Extra => ({ fields: { mode: 'include', paths } })

  it('are named, and never look like equal documents', async () => {
    await seed('wrong', [{ _id: 1, name: 'a', items: [{ price: 1 }] }, { _id: 2, name: 'b' }], [{ _id: 1, name: 'x', items: [{ price: 2 }] }, { _id: 2, name: 'b' }])
    const { s, p } = await compare('wrong', only('prise'))
    expect(s).toMatchObject({ identical: 0, notCompared: 2, notFound: ['prise'], different: 0 })
    expect(p.message).toContain('Nothing was compared: no document has the field prise')
    expect((await cmp.result(s.jobId, 'identical', 0, 10)).entries).toEqual([])
    const some = await compare('wrong', only('name', 'prise'))
    expect(some.s).toMatchObject({ identical: 1, different: 1, notFound: ['prise'] })
    expect(some.s.notCompared).toBeUndefined()
    expect(some.p.message).toContain('Not found in any document: prise')
    const all = (await compare('wrong', only('name', 'items'))).s
    expect(all.notFound).toBeUndefined()
  })

  it('are named for several collections as well', async () => {
    await seed('wrong', [{ _id: 1, name: 'a' }], [{ _id: 1, name: 'b' }])
    const base = { key: '_id', fields: { mode: 'include' as const, paths: ['prise'] }, ignore: [], sample: 0 }
    const p = await wait(cmp.startSet({ source: { connId: conn, db: 'src' }, target: { connId: conn, db: 'dst' }, pairs: [{ source: 'wrong', target: 'wrong' }], base }))
    expect(p.message).toBe('1 pair compared, 0 with differences, 1 where a field to compare was not found')
    expect(cmp.setSummary(p.jobId).rows[0].counts).toMatchObject({ identical: 0, notCompared: 1 })
  })

  it('can be written as the results write them', async () => {
    await seed('wrong', [{ _id: 1, name: 'a', items: [{ price: 1 }] }, { _id: 2, name: 'b' }], [{ _id: 1, name: 'x', items: [{ price: 2 }] }, { _id: 2, name: 'b' }])
    for (const path of ['items.price', 'items[].price', 'items.0.price', 'items[0].price']) expect((await compare('wrong', only(path))).s, path).toMatchObject({ different: 1, identical: 1 })
    expect((await compare('wrong', { fields: { mode: 'exclude', paths: ['items[].price'] }, ignore: ['name'] })).s).toMatchObject({ different: 0, identical: 2 })
  })

  it('are looked for under the names of both sides', async () => {
    await seed('wrong', [], [{ _id: 1, mail: 'a' }])
    expect((await compare('wrong', { ...only('email'), rename: [{ source: 'email', target: 'mail' }] })).s.notFound).toBeUndefined()
    await seed('wrong', [], [])
    expect((await compare('wrong', only('email'))).s.notFound).toBeUndefined()
  })
})

describe('a server that writes and then reports a problem', () => {
  const unconfirmed = { code: 64, errmsg: 'waiting for replication timed out' }

  it('fails the run with what was written, which is in Change History', async () => {
    await seed('wc', [{ _id: 0 }], Array.from({ length: 21 }, (_, i) => ({ _id: i })))
    const { s } = await compare('wc')
    await failOnce({ failCommands: ['delete'], writeConcernError: unconfirmed })
    const { p, r } = await sync(s, { deleteExtra: true })
    expect(p.state).toBe('error')
    expect(p.error).toBe('dst.wc: written, but not confirmed by the other members (waiting for replication timed out)')
    expect(p.log!.join('\n')).toContain('Written before that: 20 deleted')
    expect(r).toMatchObject({ deleted: 20 })
    expect(kept('wc')).toBe(20)
    expect(cmp.summary(s.jobId).settled.onlyTarget).toBe(20)
  })

  it('does the same for inserts, overwrites and single fields', async () => {
    await seed('wc2', [{ _id: 1, v: 1 }, { _id: 2, v: 1 }], [{ _id: 1, v: 2 }])
    const { s } = await compare('wc2')
    await failOnce({ failCommands: ['update'], writeConcernError: unconfirmed })
    expect((await sync(s, { overwrite: 'set' })).r).toMatchObject({ overwritten: 1 })
    await failOnce({ failCommands: ['insert'], writeConcernError: unconfirmed })
    expect((await sync(s, { insertMissing: true })).r).toMatchObject({ inserted: 1 })
    expect(kept('wc2')).toBe(2)
    await coll('dst', 'wc2').updateOne({ _id: 1 }, { $set: { v: 5 } })
    const again = (await compare('wc2')).s
    const d = await cmp.details(again.jobId, 'different', 0)
    await failOnce({ failCommands: ['update'], writeConcernError: unconfirmed })
    await expect(cmp.apply({ jobId: again.jobId, category: 'different', index: 0, direction: 'sourceToTarget', paths: [['v']], seen: { source: d.source!.hash, target: d.target!.hash } })).rejects.toThrow('not confirmed by the other members')
    expect(kept('wc2')).toBe(3)
    expect(cmp.summary(again.jobId).settled.different).toBe(1)
  })

  it('looks what was written when the answer is lost', async () => {
    await seed('part', [{ _id: 0 }], Array.from({ length: 6 }, (_, i) => ({ _id: i })))
    const { s } = await compare('part')
    await failOnce({ failCommands: ['delete'], blockConnection: true, blockTimeMS: 700, errorCode: 8000 })
    const id = cmp.startSync(request(s, { deleteExtra: true }))
    // Two documents are gone although the server answers with an error.
    await new Promise((r) => setTimeout(r, 350))
    for (const _id of [1, 2]) await client.db('dst').command({ findAndModify: 'part', query: { _id }, remove: true })
    const p = await wait(id)
    expect(p.state).toBe('error')
    expect(p.error).toContain('Cannot write to dst.part')
    expect(cmp.syncResult(id)).toMatchObject({ deleted: 2, changed: 0, refused: 0 })
    expect(kept('part')).toBe(2)
  })

  it('is asked to confirm at least its own writes, also on a connection with w=0', async () => {
    const quiet = (await mgr.connect({ ...parseUri(server.getUri().replace(/\/?(\?.*)?$/, '/?w=0')), id: 'w0', name: 'w0' })).connId
    await seed('w0', [{ _id: 1, u: 1 }, { _id: 2, u: 2 }], [{ _id: 9, u: 1 }])
    await coll('dst', 'w0').createIndex({ u: 1 }, { unique: true })
    const { s } = await compare('w0', { targetConn: quiet })
    expect((await sync(s, { insertMissing: true })).r).toMatchObject({ inserted: 1, refused: 1 })
  })
})

describe('leftovers of groups paired by _id', () => {
  it('are skipped when the group changed on either side', async () => {
    const start = (): Promise<void> => seed('left', [{ _id: 1, k: 1 }], [{ _id: 11, k: 1 }, { _id: 12, k: 1 }, { _id: 13, k: 1 }])
    const run = async (o: Partial<SyncRequest>, before?: () => Promise<unknown>): Promise<SyncResult> => {
      await start()
      const { s } = await compare('left', { key: 'k', duplicates: 'byId' })
      expect(s).toMatchObject({ different: 1, onlyTarget: 2 })
      await before?.()
      return (await sync(s, o)).r
    }
    expect(await run({ deleteExtra: true })).toMatchObject({ deleted: 2, changed: 0 })
    expect(await run({ deleteExtra: true }, () => coll('src', 'left').insertOne({ _id: 2, k: 1 }))).toMatchObject({ deleted: 0, changed: 2 })
    expect(await run({ deleteExtra: true }, () => coll('dst', 'left').deleteOne({ _id: 11 }))).toMatchObject({ deleted: 0, changed: 2 })
    expect(await run({ direction: 'targetToSource', insertMissing: true }, () => coll('src', 'left').insertOne({ _id: 2, k: new Double(1) as never }))).toMatchObject({ inserted: 0, changed: 2 })
    expect(await run({ direction: 'targetToSource', insertMissing: true })).toMatchObject({ inserted: 2, changed: 0 })
  })

  it('can be synced one after the other', async () => {
    await seed('left', [{ _id: 1, k: 1 }], [{ _id: 11, k: 1 }, { _id: 12, k: 1 }, { _id: 13, k: 1 }])
    const { s } = await compare('left', { key: 'k', duplicates: 'byId' })
    expect((await sync(s, { deleteExtra: true, pick: { onlyTarget: { indexes: [1] } } })).r).toMatchObject({ deleted: 1, changed: 0 })
    expect((await sync(s, { deleteExtra: true })).r).toMatchObject({ deleted: 1, changed: 0 })
  })

  it('are not hidden by a filter of the other side that hides nothing of the group', async () => {
    const source = [1, 2, 3].map((_id) => ({ _id, k: 1, x: _id }))
    await seed('left', source, [{ _id: 11, k: 1, x: 9 }, { _id: 12, k: 1, x: 9 }])
    const o: Extra = { key: 'k', duplicates: 'byId', targetFilter: { x: { $gt: 0 } } }
    const { s } = await compare('left', o)
    expect(s.outsideFilter.onlySource).toBe(0)
    expect(await cmp.plan(request(s, { insertMissing: true }))).toMatchObject({ inserts: 1, leftAlone: 0 })
    expect((await sync(s, { insertMissing: true })).r.inserted).toBe(1)
    await seed('left', source, [{ _id: 11, k: 1, x: 9 }, { _id: 12, k: 1, x: 9 }, { _id: 13, k: 1, x: -1 }])
    expect((await compare('left', o)).s.outsideFilter.onlySource).toBe(1)
  })
})

describe('small things', () => {
  it('writes the types to a CSV file where the values read the same', async () => {
    await seed('csv', [{ _id: 1, n: new Int32(1), z: '5', e: null, same: 'a' }], [{ _id: 1, n: new Double(1), z: new Int32(5), e: 'null', same: 'b' }] as Doc[])
    const { s } = await compare('csv')
    const path = join(dir, 'types.csv')
    expect((await wait(cmp.startExport({ jobId: s.jobId, path, format: 'csv', categories: ['different'] }))).state).toBe('done')
    const cells = (await fs.readFile(path, 'utf8')).trim().split(/\r?\n/).slice(1).map((l) => l.split(',').slice(4, 6))
    expect(cells).toHaveLength(4)
    for (const [x, y] of cells) expect(x).not.toBe(y)
    expect(cells[3]).toEqual(['a', 'b'])
  })

  it('names a document that an overwrite of the fields cannot make equal', async () => {
    const list = (name: string): Buffer => {
      const buf = document([element(name, valOf(1))])
      return document([element('_id', valOf(1)), element('l', { type: T.array, buf, at: 0, end: buf.length })])
    }
    await seed('odd', [], [])
    await writeRaw(coll('src', 'odd') as never, [list('0')], { mode: 'insert', bypassDocumentValidation: false })
    await writeRaw(coll('dst', 'odd') as never, [list('7')], { mode: 'insert', bypassDocumentValidation: false })
    const { s } = await compare('odd')
    const { r } = await sync(s, { overwrite: 'set' })
    expect(r).toMatchObject({ overwritten: 0, refused: 1 })
    expect(r.problems[0].reason).toContain('overwrite the whole document')
    expect((await sync(s, { overwrite: 'replace' })).r.overwritten).toBe(1)
  })

  it('keeps an empty timestamp when one field is taken', async () => {
    await seed('stamp', [{ _id: 1, 'a.b': 1 }], [{ _id: 1, 'a.b': 2 }])
    const empty = new Timestamp({ t: 0, i: 0 })
    await coll('dst', 'stamp').updateOne({ _id: 1 }, { $set: { at: empty } })
    const { s } = await compare('stamp')
    const d = await cmp.details(s.jobId, 'different', 0)
    await cmp.apply({ jobId: s.jobId, category: 'different', index: 0, direction: 'sourceToTarget', paths: [['a.b']], seen: { source: d.source!.hash, target: d.target!.hash } })
    const now = await coll('dst', 'stamp').findOne()
    expect(now!['a.b']).toBe(1)
    expect((now!.at as Timestamp).equals(empty)).toBe(true)
  })

  it('says when a sync has to search without an index, and still finds everything', async () => {
    const docs = Array.from({ length: 12_000 }, (_, i) => ({ _id: i, k: i }))
    await seed('slow', docs, docs.slice(0, 1).concat(docs.slice(3000).map((d) => ({ ...d, _id: d._id + 50_000 }))))
    const { s } = await compare('slow', { key: 'k', ignore: ['_id'] })
    expect(s).toMatchObject({ onlySource: 2999, onlyTarget: 0 })
    expect((await cmp.plan(request(s, { insertMissing: true }))).noIndex).toBeUndefined()
    await coll('dst', 'slow').insertMany(Array.from({ length: 1000 }, (_, i) => ({ _id: 90_000 + i, k: 20_000 + i }) as never))
    const two = (await compare('slow', { key: 'k', ignore: ['_id'] })).s
    expect((await cmp.plan(request(two, { insertMissing: true }))).noIndex).toEqual([{ connId: conn, db: 'dst', coll: 'slow' }])
    await coll('dst', 'slow').insertOne({ _id: 99_999, k: 7 })
    const { p, r } = await sync(two, { insertMissing: true })
    expect(r).toMatchObject({ inserted: 2998, changed: 1 })
    expect(p.log!.join('\n')).toContain('dst.slow has no index on k')
    await coll('dst', 'slow').createIndex({ k: 1 })
    expect((await cmp.plan(request((await compare('slow', { key: 'k', ignore: ['_id'] })).s, { deleteExtra: true, direction: 'targetToSource', insertMissing: true }))).noIndex).toEqual([{ connId: conn, db: 'src', coll: 'slow' }])
  })

  it('tells different Int64 ids apart within a tolerance', async () => {
    await seed('ids', [{ _id: 1, order: Long.fromString('1234567890123456789') }], [{ _id: 1, order: Long.fromString('1234567890123456900') }])
    expect((await compare('ids', { options: { numbers: true, tolerance: 0.01 } })).s.different).toBe(1)
  })
})
