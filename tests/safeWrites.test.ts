import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DatabaseSync } from 'node:sqlite'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import type { Collection } from 'mongodb'
import { Int32 } from 'bson'
import type { Doc, SaveDocumentRequest } from '@shared/api'
import { parseUri } from '@shared/connection'
import { mergeEdit } from '@shared/docMerge'
import { addedBefore } from '@shared/insertErrors'
import { trackUndo } from '../src/main/changes/recorder'
import { Restorer } from '../src/main/changes/restore'
import { ChangeHistory } from '../src/main/changes/store'
import { ConnectionManager } from '../src/main/mongo/manager'
import * as ops from '../src/main/mongo/ops'
import { DocWriter } from '../src/main/transfer/importer'
import { encodeBson } from '../src/main/transfer/bsonCodec'
import { between as betweenCalls } from './helpers/between'

/** Writes that meet a change somebody else made at the same time: it stays, or it is named. */

let server: MongoMemoryServer
let client: MongoClient
let mgr: ConnectionManager
let connId: string
let dir: string
let h: ChangeHistory
let restorer: Restorer
const DB = 'safe'
type Row = { _id: number | string } & Record<string, unknown>
const coll = (name = 't'): Collection<Row> => client.db(DB).collection<Row>(name)

/** A client whose collection is changed by somebody else in between, see helpers/between.ts. */
const between = (name: string, ...how: Parameters<typeof betweenCalls> extends [unknown, ...infer R] ? R : never): MongoClient =>
  ({ db: () => ({ collection: () => betweenCalls(coll(name), ...how) }) }) as unknown as MongoClient

beforeAll(async () => {
  server = await MongoMemoryServer.create()
  client = await MongoClient.connect(server.getUri())
  mgr = new ConnectionManager()
  connId = (await mgr.connect({ ...parseUri(server.getUri()), id: 'cfg', name: 'Local' })).connId
  dir = await fs.mkdtemp(join(tmpdir(), 'mg-safe-'))
  h = new ChangeHistory(dir, mgr)
  restorer = new Restorer(h)
})
afterAll(async () => {
  h?.close()
  await mgr?.closeAll()
  await client?.close()
  await server?.stop()
  if (dir) await fs.rm(dir, { recursive: true, force: true })
})
beforeEach(async () => {
  await coll().drop().catch(() => {})
})

describe('saving a document that somebody else changed', () => {
  /** I opened it, they changed it, I save. */
  async function start(stored: Doc, mine: (d: Doc) => Doc, theirs: object): Promise<SaveDocumentRequest> {
    await coll().insertOne(stored as Row)
    const o = (await ops.openDocument(client, DB, 't', stored._id))!
    await coll().updateOne({ _id: stored._id as number }, theirs)
    const req = { base: { v: o.doc }, next: { v: mine({ ...o.doc }) }, version: o.version }
    expect((await ops.saveDocument(client, DB, 't', stored._id, req)).state).toBe('conflict')
    return req
  }
  const stored = async (): Promise<string> => JSON.stringify(await coll().findOne())

  it('puts an inserted, renamed or removed field on top of the other change', async () => {
    const base = { _id: 1, name: 'x', price: 1 }
    const theirs = { $set: { price: 99, paid: true } }
    let req = await start(base, (d) => ({ _id: d._id, name: d.name, note: 'n', price: d.price }), theirs)
    expect((await ops.saveDocument(client, DB, 't', 1, { ...req, force: true })).state).toBe('saved')
    expect(await stored()).toBe('{"_id":1,"name":"x","note":"n","price":99,"paid":true}')
    await coll().deleteMany({})
    req = await start(base, (d) => ({ _id: d._id, title: d.name, price: d.price }), theirs)
    await ops.saveDocument(client, DB, 't', 1, { ...req, force: true })
    expect(await stored()).toBe('{"_id":1,"title":"x","price":99,"paid":true}')
    await coll().deleteMany({})
    req = await start({ _id: 1, tags: ['a', 'b'] }, (d) => ({ ...d, tags: ['b'] }), { $push: { tags: 'c' } })
    await ops.saveDocument(client, DB, 't', 1, { ...req, force: true })
    expect(await stored()).toBe('{"_id":1,"tags":["b","c"]}')
  })

  it('writes nothing where both changed the same, names it, and overwrites only what was named', async () => {
    const req = await start({ _id: 1, name: 'x', price: 1, n: 1 }, (d) => ({ ...d, name: 'mine', price: 5 }), { $set: { price: 99, paid: true } })
    const r = await ops.saveDocument(client, DB, 't', 1, { ...req, force: true })
    expect(r).toMatchObject({ state: 'conflict', lost: ['price'], changed: ['price', 'paid'] })
    expect(await stored()).toBe('{"_id":1,"name":"x","price":99,"n":1,"paid":true}')
    if (r.state !== 'conflict') return
    // "Overwrite the whole document": from the state that was shown to mine.
    const over = { base: { v: r.current }, next: { v: mergeEdit(req.base.v as Doc, req.next.v as Doc, req.base.v as Doc).doc }, version: r.version }
    await coll().updateOne({ _id: 1 }, { $set: { late: 1 } })
    expect(await ops.saveDocument(client, DB, 't', 1, over)).toMatchObject({ state: 'conflict', changed: ['late'] })
    await coll().updateOne({ _id: 1 }, { $unset: { late: 1 } })
    expect((await ops.saveDocument(client, DB, 't', 1, over)).state).toBe('saved')
    expect(await stored()).toBe('{"_id":1,"name":"mine","price":5,"n":1}')
  })

  it('merges again when the document changes between reading and writing', async () => {
    const req = await start({ _id: 1, a: 1, z: 1 }, (d) => ({ _id: d._id, a: d.a, mid: 1, z: d.z }), { $set: { z: 2 } })
    const racing = between('t', 'findOne', () => coll().updateOne({ _id: 1 }, { $set: { z: 3, more: 1 } }))
    expect((await ops.saveDocument(racing, DB, 't', 1, { ...req, force: true })).state).toBe('saved')
    expect(await stored()).toBe('{"_id":1,"a":1,"mid":1,"z":3,"more":1}')
  })
})

describe('Update Documents, only the first match, with Change History', () => {
  const run = (req: object, c = client): ReturnType<typeof ops.updateDocuments> => ops.updateDocuments(c, DB, 't', { multi: false, upsert: false, ...req } as never, undefined, h.forConn(connId))

  it('keeps the filter for the positional operator, also with _id in it', async () => {
    await coll().insertOne({ _id: 1, items: [{ k: 'a', n: 1 }, { k: 'b', n: 1 }] })
    expect((await run({ filter: { 'items.k': 'b' }, update: { $set: { 'items.$.n': 5 } } })).modified).toBe(1)
    expect((await run({ filter: { _id: { $gte: 1 }, 'items.k': 'a' }, update: { $set: { 'items.$.n': 7 } } })).modified).toBe(1)
    expect((await coll().findOne())!.items).toEqual([{ k: 'a', n: 7 }, { k: 'b', n: 5 }])
  })

  it('works with $text, $near and $expr', async () => {
    await coll().createIndexes([{ key: { words: 'text' } }, { key: { at: '2dsphere' } }])
    await coll().insertMany([
      { _id: 1, words: 'green apple', at: { type: 'Point', coordinates: [23.3, 42.7] }, a: 1, b: 2 },
      { _id: 2, words: 'red apple', at: { type: 'Point', coordinates: [24.7, 42.1] }, a: 2, b: 1 }
    ])
    const near = { at: { $near: { $geometry: { type: 'Point', coordinates: [24.7, 42.1] } } } }
    const filters: Doc[] = [{ $text: { $search: 'red' } }, near, { $expr: { $gt: ['$a', '$b'] } }]
    for (const f of [...filters, ...filters.map((x) => ({ ...x, _id: { $in: [2] } }))]) {
      expect(await run({ filter: f, update: { $inc: { hits: 1 } } }), JSON.stringify(f)).toEqual({ matched: 1, modified: 1, upserted: 0 })
    }
    expect((await coll().find().sort({ _id: 1 }).toArray()).map((d) => d.hits)).toEqual([undefined, 6])
  })

  it('leaves a document alone that does not match any more', async () => {
    await coll().insertMany([{ _id: 1, s: 'new' }, { _id: 2, s: 'new' }])
    const update = { $set: { mine: true } }
    const racing = between('t', 'findOne', () => coll().updateOne({ _id: 1 }, { $set: { s: 'done' } }))
    expect(await run({ filter: { s: 'new' }, update }, racing)).toEqual({ matched: 1, modified: 1, upserted: 0 })
    expect(await coll().find().sort({ _id: 1 }).toArray()).toEqual([{ _id: 1, s: 'done' }, { _id: 2, s: 'new', mine: true }])
    const last = between('t', 'findOne', () => coll().updateOne({ _id: 2 }, { $set: { s: 'done' } }))
    expect(await run({ filter: { s: 'new' }, update: { $set: { mine: 2 } } }, last)).toEqual({ matched: 0, modified: 0, upserted: 0 })
    expect((await run({ filter: { s: 'none' }, update: { $set: { x: 1 } }, upsert: true })).upserted).toBe(1)
  })
})

describe('fields whose name contains a dot', () => {
  it('are not mistaken for the nested field of the same path', async () => {
    const docs = [{ _id: 1, 'a.b': 'literal', a: { b: 'nested' } }, { _id: 2, a: { b: 'nested' } }]
    await coll().insertMany(docs)
    for (const op of [{ kind: 'unset', path: 'a.b' }, { kind: 'rename', path: 'a.b', newName: 'c' }, { kind: 'set', path: 'a.b.c', value: 1 }] as const) {
      await expect(ops.updateField(client, DB, 't', { kind: 'all' }, op)).rejects.toThrow('name contains a dot')
    }
    expect(await coll().find().sort({ _id: 1 }).toArray()).toEqual(docs)
    // Not among the documents that are meant.
    expect((await ops.updateField(client, DB, 't', { kind: 'filter', filter: { _id: 2 } }, { kind: 'unset', path: 'a.b' })).modified).toBe(1)
  })
  it('are found at every level, also in lists', async () => {
    await coll().insertMany([{ _id: 1, x: { 'b.c': 1, b: { c: 2 } } }, { _id: 2, l: [{}, { 'p.q': 1 }] }, { _id: 3, l: [1], x: 5 }])
    const hits = async (path: string): Promise<unknown[]> => (await coll().find(ops.dottedNameOnPath(path)!).toArray()).map((d) => d._id)
    expect(await hits('x.b.c')).toEqual([1])
    expect(await hits('l.1.p.q')).toEqual([2])
    expect(await hits('l.0.p.q')).toEqual([])
    expect(await hits('ref.$id')).toEqual([])
    expect(ops.dottedNameOnPath('x')).toBeUndefined()
  })
})

describe('inserting several documents', () => {
  it('says how many are stored when one is refused', async () => {
    await coll().createIndex({ k: 1 }, { unique: true })
    await coll().insertOne({ _id: 9, k: 3 })
    const e = await ops.insertDocuments(client, DB, 't', [{ k: 1 }, { k: 2 }, { k: 3 }, { k: 4 }]).catch((x: Error) => x)
    expect((e as Error).message).toMatch(/^2 of 4 documents were added\. Document 3 was refused, and the ones after it were not tried: E11000/)
    expect(addedBefore(e)).toBe(2)
    expect(await coll().countDocuments()).toBe(3)
    const one = await ops.insertDocuments(client, DB, 't', [{ k: 3 }]).catch((x: Error) => x)
    expect((one as Error).message).toMatch(/^E11000/)
    expect(addedBefore(one)).toBe(0)
  })
})

describe('Undo', () => {
  const plan = (batchId: string): ReturnType<Restorer['plan']> => restorer.plan(connId, { batchIds: [batchId] })
  const update = async (n: number): Promise<string> => {
    await coll().insertMany(Array.from({ length: n }, (_, i) => ({ _id: i, s: 'old', who: 'nobody' })))
    const { rec, undo } = trackUndo(h.forConn(connId))
    await ops.updateDocuments(client, DB, 't', { filter: {}, update: { $set: { s: 'new' } }, multi: true, upsert: false } as never, undefined, rec)
    return undo().batchId!
  }

  it('checks every document of a large update', async () => {
    const id = await update(1500)
    expect((await plan(id)).conflicts).toEqual([])
    await coll().updateOne({ _id: 1400 }, { $set: { who: 'colleague' } })
    await coll().deleteOne({ _id: 6 })
    const p = await plan(id)
    expect(p.documents).toBe(1500)
    expect(p.conflicts.map((c) => [Number(c.docId), c.reason, c.unchecked]).sort()).toEqual([[1400, 'Changed since this change', undefined], [6, 'Deleted since this change', undefined]])
    const r = await restorer.restore(connId, { batchIds: [id] }, false)
    expect([r.restored, r.conflicts.length]).toEqual([1498, 2])
    expect(await coll().findOne({ _id: 1400 })).toEqual({ _id: 1400, s: 'new', who: 'colleague' })
    expect(await coll().findOne({ _id: 0 })).toEqual({ _id: 0, s: 'old', who: 'nobody' })
  }, 60_000)

  it('reads a history of an older version, and says what cannot be checked', async () => {
    const old = await fs.mkdtemp(join(tmpdir(), 'mg-old-'))
    try {
      const db = new DatabaseSync(ChangeHistory.dbPath(old))
      db.exec(
        'CREATE TABLE changes (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, configId TEXT NOT NULL, connName TEXT NOT NULL, db TEXT NOT NULL, coll TEXT NOT NULL, op TEXT NOT NULL, source TEXT NOT NULL, batchId TEXT NOT NULL, docId TEXT NOT NULL, label TEXT, before BLOB, after BLOB, size INTEGER NOT NULL)'
      )
      const add = db.prepare("INSERT INTO changes (at, configId, connName, db, coll, op, source, batchId, docId, before, after, size) VALUES (?, 'cfg', 'Local', 'safe', 't', 'update', 'bulk', 'b1', ?, ?, ?, 100)")
      add.run(Date.now(), '{"$numberInt":"1"}', encodeBson({ _id: new Int32(1), s: 'old' }), null)
      add.run(Date.now(), '{"$numberInt":"2"}', encodeBson({ _id: new Int32(2), s: 'old' }), encodeBson({ _id: new Int32(2), s: 'new' }))
      db.close()
      const older = new ChangeHistory(old, mgr)
      try {
        await coll().insertMany([{ _id: 1, s: 'new' }, { _id: 2, s: 'new' }])
        const res = new Restorer(older)
        const p = await res.plan(connId, { batchIds: ['b1'] })
        expect(p.conflicts).toMatchObject([{ unchecked: true, reason: expect.stringContaining('Cannot be checked') }])
        expect((await res.detail(connId, 1)).unchecked).toBe(true)
        expect((await res.restore(connId, { batchIds: ['b1'] }, false)).restored).toBe(1)
        expect((await res.restore(connId, { batchIds: ['b1'] }, true)).restored).toBe(1)
        expect(await coll().find().sort({ _id: 1 }).toArray()).toEqual([{ _id: 1, s: 'old' }, { _id: 2, s: 'old' }])
      } finally {
        older.close()
      }
    } finally {
      await fs.rm(old, { recursive: true, force: true })
    }
  })

  it('does not overwrite what changes while it runs', async () => {
    const id = await update(4)
    await coll().insertOne({ _id: 'x' })
    const { rec, undo } = trackUndo(h.forConn(connId))
    await ops.deleteDocuments(client, DB, 't', { kind: 'ids', ids: ['x'] }, undefined, rec)
    const racing = between(
      't',
      'bulkWrite',
      async () => {
        await coll().updateOne({ _id: 1 }, { $set: { who: 'colleague' } })
        await coll().deleteOne({ _id: 2 })
        await coll().insertOne({ _id: 'x', other: 1 })
      },
      'before'
    )
    const mine = new Restorer(Object.create(h, { mgr: { value: { get: () => racing, config: (c: string) => mgr.config(c) } } }) as ChangeHistory)
    const r = await mine.restore(connId, { batchIds: [id, undo().batchId!] }, true)
    expect(r.restored).toBe(2)
    expect(r.failed).toEqual([])
    expect(r.conflicts.map((c) => [String(c.docId), c.reason]).sort()).toEqual([
      ['1', 'Changed while it was being restored'],
      ['2', 'Deleted while it was being restored'],
      ['x', 'The document exists again']
    ])
    expect(await coll().find().sort({ _id: 1 }).toArray()).toEqual([
      { _id: 0, s: 'old', who: 'nobody' },
      { _id: 1, s: 'new', who: 'colleague' },
      { _id: 3, s: 'old', who: 'nobody' },
      { _id: 'x', other: 1 }
    ])
  })

  it('writes nothing when more changed than the question said', async () => {
    const id = await update(3)
    const sel = { batchIds: [id] }
    const theirs = (_id: number, who: string): Promise<unknown> => coll().updateOne({ _id }, { $set: { who } })
    await theirs(1, 'colleague')
    const asked = await restorer.plan(connId, sel)
    expect(asked.conflicts).toHaveLength(1)

    await theirs(2, 'colleague')
    let r = await restorer.restore(connId, sel, true, asked.state)
    expect([r.restored, r.batchIds]).toEqual([0, []])
    expect(r.changed!.conflicts.map((c) => Number(c.docId)).sort()).toEqual([1, 2])
    expect(await coll().countDocuments({ s: 'new' })).toBe(3)

    // The same document once more: as many as before, but not what the user has agreed to.
    await theirs(1, 'boss')
    let next = await restorer.restore(connId, sel, true, r.changed!.state)
    expect(next.changed!.conflicts).toHaveLength(2)
    await coll().deleteOne({ _id: 1 })
    next = await restorer.restore(connId, sel, true, next.changed!.state)
    expect(next.changed!.conflicts.map((c) => c.reason)).toContain('Deleted since this change')

    r = await restorer.restore(connId, sel, true, next.changed!.state)
    expect([r.restored, r.changed]).toEqual([3, undefined])
    expect(await coll().find().sort({ _id: 1 }).toArray()).toEqual([0, 1, 2].map((_id) => ({ _id, s: 'old', who: 'nobody' })))
  })

  it('works in a collection with a default collation', async () => {
    await client.db(DB).createCollection('t', { collation: { locale: 'en', strength: 2 } })
    const id = await update(3)
    expect((await restorer.restore(connId, { batchIds: [id] }, false)).restored).toBe(3)
    expect(await coll().countDocuments({ s: 'old' })).toBe(3)
  })

  it('knows whether an imported document changed since, wherever its _id stood in the file', async () => {
    const batch = h.forConn(connId)!.begin(DB, 't', 'import', 'Import')!
    const w = new DocWriter(coll() as never, 'upsert', false, () => {}, batch)
    await w.add({ name: 'a', _id: 1, n: 1 })
    await w.add({ _id: 2, name: 'b' })
    await w.flush()
    expect((await plan(batch.id)).conflicts).toEqual([])
    await coll().updateOne({ _id: 2 }, { $set: { name: 'c' } })
    expect((await plan(batch.id)).conflicts).toMatchObject([{ reason: 'Changed since this change' }])
  })
})
