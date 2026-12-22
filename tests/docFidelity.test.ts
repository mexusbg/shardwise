import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { BSON, MongoClient } from 'mongodb'
import { Binary, BSONRegExp, Code, DBRef, Decimal128, Double, Int32, Long, ObjectId, Timestamp } from 'bson'
import { decodeIpc, encodeIpc } from '@shared/ipcCodec'
import { bsonTypeOf, cellText, shellText } from '@shared/bsonValue'
import type { Doc, SaveDocumentResult } from '@shared/api'
import { getPath } from '@shared/docPaths'
import { editBase, readEdited } from '@shared/docEdit'
import { asBuffer, writeRaw } from '../src/main/mongo/rawBson'
import * as ops from '../src/main/mongo/ops'

/**
 * Editing one thing must leave every other byte of the document alone. The documents here are written and compared
 * as raw BSON, and every value passes the IPC codec twice, as in the app.
 */

let server: MongoMemoryServer
let c: MongoClient
const DB = 'fid'
const coll = (): ReturnType<ReturnType<MongoClient['db']>['collection']> => c.db(DB).collection('t')

beforeAll(async () => {
  server = await MongoMemoryServer.create()
  c = await MongoClient.connect(server.getUri())
})
afterAll(async () => {
  await c?.close()
  await server?.stop()
})
beforeEach(async () => {
  await coll().deleteMany({})
})

// Raw BSON elements, for documents the driver itself cannot write.
const el = (type: number, name: string, value: Buffer): Buffer => Buffer.concat([Buffer.from([type]), Buffer.from(`${name}\0`), value])
const doc = (...els: Buffer[]): Buffer => {
  const body = Buffer.concat(els)
  const head = Buffer.alloc(4)
  head.writeInt32LE(body.length + 5)
  return Buffer.concat([head, body, Buffer.from([0])])
}
const int = (name: string, n: number): Buffer => {
  const b = Buffer.alloc(4)
  b.writeInt32LE(n)
  return el(0x10, name, b)
}
const int64 = (type: number, name: string, n: bigint): Buffer => {
  const b = Buffer.alloc(8)
  b.writeBigInt64LE(n)
  return el(type, name, b)
}
const str = (name: string, s: string): Buffer => {
  const t = Buffer.from(`${s}\0`)
  const n = Buffer.alloc(4)
  n.writeInt32LE(t.length)
  return el(0x02, name, Buffer.concat([n, t]))
}
const sub = (name: string, d: Buffer): Buffer => el(0x03, name, d)

const put = async (raw: Buffer): Promise<void> => void (await writeRaw(coll(), [raw], { mode: 'insert', bypassDocumentValidation: true }))
const stored = async (): Promise<Buffer> => asBuffer((await coll().findOne({ _id: 1 as never }, { raw: true })) as unknown as Uint8Array)
const ipc = <T>(v: T): T => decodeIpc(encodeIpc(v)) as T

const open = async (): Promise<ops.OpenedDocument> => ipc((await ops.openDocument(c, DB, 't', new Int32(1)))!)

/** What the JSON editor does: show the document as text, apply an edit to the text, save what changed. */
async function saveText(edit: (t: string) => string, numbers: 'plain' | 'typed' = 'plain'): Promise<SaveDocumentResult> {
  const o = await open()
  const base = editBase(o.doc, numbers)
  const next = readEdited(edit(base.text), base)
  return ipc(await ops.saveDocument(c, DB, 't', new Int32(1), ipc({ base: { v: base.value }, next: { v: next }, version: o.version })))
}
/** What a cell editor does. */
async function saveCell(path: string, value: unknown): Promise<SaveDocumentResult> {
  const o = await open()
  return ipc(await ops.saveDocument(c, DB, 't', new Int32(1), ipc({ path, base: { v: getPath(o.doc, path) }, next: { v: value } })))
}

const odd = (): Buffer =>
  doc(
    int('_id', 1),
    str('name', 'before'),
    sub('codes', doc(int('b', 1), int('10', 2), int('2', 3))),
    int('7', 7),
    el(0x01, 'neg', Buffer.from('0000000000000080', 'hex')),
    el(0x01, 'nan', Buffer.from('000000000000f87f', 'hex')),
    el(0x01, 'whole', Buffer.from('0000000000001440', 'hex')),
    int64(0x12, 'long', 7n),
    int64(0x09, 'far', 9_000_000_000_000_000n),
    el(0x06, 'old', Buffer.alloc(0)),
    el(0x0b, 're', Buffer.from('(?<bad\0xi\0', 'latin1')),
    sub('ref', doc(int('$id', 5), str('$ref', 'users'), str('extra', 'kept'))),
    sub('oid', doc(str('_bsontype', 'ObjectID'), str('id', 'abc'))),
    str('toBSON', 'just text'),
    int('dup', 1),
    int('dup', 2),
    str('last', 'z')
  )

describe('reading unusual documents', () => {
  it('shows them and names what cannot be shown exactly', async () => {
    await put(odd())
    const r = ipc(await ops.find(c, DB, 't', { filter: {}, skip: 0, limit: 10 }))
    expect(r.docs).toHaveLength(1)
    const d = r.docs[0]
    expect(d.name).toBe('before')
    expect(Object.is((d.neg as Double).valueOf(), -0)).toBe(true)
    expect(Number.isNaN((d.nan as Double).valueOf())).toBe(true)
    expect(bsonTypeOf(d.whole)).toBe('double')
    expect(bsonTypeOf(d.long)).toBe('long')
    // Never a wrong date.
    expect(Number.isNaN((d.far as Date).getTime())).toBe(true)
    expect(d.toBSON).toBe('just text')
    // A plain object with a `_bsontype` field stays an object.
    expect(bsonTypeOf(d.oid)).toBe('object')
    expect((d.oid as Doc)._bsontype).toBe('ObjectID')
    const kinds = Object.fromEntries((r.issues?.[0] ?? []).map((i) => [i.path.join('.'), i.kind]))
    expect(kinds).toMatchObject({ '': 'order', codes: 'order', far: 'date', old: 'undefined', re: 'regex', ref: 'dbref', oid: 'bsontype', dup: 'duplicate' })
  })

  it('reports nothing for ordinary documents, and every value can be written as text', async () => {
    await coll().insertOne({ _id: 1 as never, a: [new Int32(1), { b: new Date(0) }], r: new DBRef('x', new ObjectId()), c: new Code('f'), t: new Timestamp({ t: 1, i: 2 }), b: new Binary(Buffer.from('ab'), 0) })
    expect(ipc(await ops.find(c, DB, 't', { filter: {}, skip: 0, limit: 10 })).issues).toBeUndefined()
    await coll().deleteMany({})
    await put(odd())
    const d = (await open()).doc
    for (const [k, v] of Object.entries(d)) {
      expect(typeof cellText(v), k).toBe('string')
      expect(typeof shellText(v), k).toBe('string')
    }
  })

  it('a value that cannot be decoded hides that field only', async () => {
    await put(doc(int('_id', 1), el(0x0b, 're', Buffer.from('a\0gz\0', 'latin1')), str('name', 'x')))
    const r = ipc(await ops.find(c, DB, 't', { filter: {}, skip: 0, limit: 10 }))
    expect(r.docs[0].name).toBe('x')
    expect(r.issues?.[0]).toEqual([expect.objectContaining({ path: ['re'] })])
  })
})

describe('saving a document as text', () => {
  for (const numbers of ['plain', 'typed'] as const)
    it(`changes only the edited field of an unusual document (${numbers} numbers)`, async () => {
      await put(odd())
      const r = await saveText((t) => t.replace('before', 'after!'), numbers)
      expect(r.state).toBe('saved')
      const want = Buffer.from(odd().toString('latin1').replace('before', 'after!'), 'latin1')
      expect((await stored()).toString('hex')).toBe(want.toString('hex'))
    })

  it('opening and saving without a change writes nothing', async () => {
    await put(odd())
    expect((await saveText((t) => t)).state).toBe('unchanged')
    expect((await stored()).equals(odd())).toBe(true)
  })

  it('adds, removes and changes nested fields, keeping types and order', async () => {
    const d = { _id: 1, a: new Int32(1), sub: { z: new Double(5), y: Long.fromNumber(3), x: 'q' }, list: [new Double(1), { k: new Int32(1), v: new Double(2) }], price: Decimal128.fromString('1.50'), gone: 1, end: true }
    await coll().insertOne(d as never)
    await saveText((t) => t.replace("x: 'q'", "x: 'changed'").replace(/k: 1/, 'k: 2').replace(/,\s*gone: 1/, '').replace('end: true', "end: true, added: 'new'"))
    const want = { _id: 1, a: new Int32(1), sub: { z: new Double(5), y: Long.fromNumber(3), x: 'changed' }, list: [new Double(1), { k: new Int32(2), v: new Double(2) }], price: Decimal128.fromString('1.50'), end: true, added: 'new' }
    expect((await stored()).toString('hex')).toBe(asBuffer(BSON.serialize(want)).toString('hex'))
  })

  it('a changed order of fields is stored as written', async () => {
    await coll().insertOne({ _id: 1 as never, a: 1, b: 2, c: 3 })
    await saveText((t) => t.replace('a: 1', 'x: 1').replace('b: 2', 'a: 1').replace('x: 1', 'b: 2'))
    expect(Object.keys((await coll().findOne())!)).toEqual(['_id', 'b', 'a', 'c'])
  })

  it('array elements can be added, removed and changed', async () => {
    await coll().insertOne({ _id: 1 as never, l: [new Double(1), new Double(2), new Double(3)] })
    await saveText((t) => t.replace(/3\s*\]/, '3, 4]'))
    await saveText((t) => t.replace(/1,\s*2,/, '2,'))
    expect((await stored()).toString('hex')).toBe(asBuffer(BSON.serialize({ _id: 1, l: [2, 3, 4].map((n) => new Double(n)) })).toString('hex'))
  })

  it('names with dots and dollar signs are written, never split into paths', async () => {
    await coll().insertOne({ _id: 1 as never, 'a.b': 1, n: { $x: 1, 'c.d': 2 } })
    await saveText((t) => t.replace(/'a\.b': 1/, "'a.b': 5").replace(/'c\.d': 2/, "'c.d': 6"))
    expect(await coll().findOne()).toEqual({ _id: 1, 'a.b': 5, n: { $x: 1, 'c.d': 6 } })
  })

  it('refuses a save that would rewrite something it cannot represent, and changes nothing', async () => {
    const raw = doc(int('_id', 1), sub('box', doc(str('a.b', 'before'), int64(0x09, 'far', 9_000_000_000_000_000n))))
    await put(raw)
    await expect(saveText((t) => t.replace('before', 'after!'))).rejects.toThrow(/box\.far/)
    expect((await stored()).equals(raw)).toBe(true)
  })

  it('refuses an edit of a field that exists twice', async () => {
    await put(odd())
    await expect(saveText((t) => t.replace('dup: 2', 'dup: 3'))).rejects.toThrow(/dup/)
    expect((await stored()).equals(odd())).toBe(true)
  })

  it('the _id cannot be changed', async () => {
    await coll().insertOne({ _id: 1 as never, a: 1 })
    await expect(saveText((t) => t.replace('_id: 1', '_id: 2'))).rejects.toThrow('_id')
  })
})

describe('saving one value', () => {
  it('leaves the rest of an unusual document alone', async () => {
    await put(odd())
    expect((await saveCell('name', 'after!')).state).toBe('saved')
    const want = Buffer.from(odd().toString('latin1').replace('before', 'after!'), 'latin1')
    expect((await stored()).toString('hex')).toBe(want.toString('hex'))
  })

  it('an unreadable date can be replaced on purpose', async () => {
    await put(odd())
    expect((await saveCell('far', new Date(5))).state).toBe('saved')
    expect((await open()).doc.far).toEqual(new Date(5))
  })

  it('sets a field the document does not have yet', async () => {
    await coll().insertOne({ _id: 1 as never, a: 1 })
    expect((await saveCell('b', new BSONRegExp('x', 'i'))).state).toBe('saved')
    expect((await coll().findOne())!.b).toEqual(/x/i)
  })
})

describe('someone else changed the document', () => {
  it('is noticed, and only the own changes are written when confirmed', async () => {
    await coll().insertOne({ _id: 1 as never, a: 1, b: 1 })
    const o = await open()
    await coll().updateOne({ _id: 1 as never }, { $set: { b: 2 } })
    const req = { base: { v: o.doc }, next: { v: { ...o.doc, a: new Int32(5) } }, version: o.version }
    const r = await ops.saveDocument(c, DB, 't', 1, req)
    expect(r).toMatchObject({ state: 'conflict', current: { a: new Int32(1), b: new Int32(2) }, changed: ['b'] })
    expect((await coll().findOne())!.a).toBe(1)
    expect((await ops.saveDocument(c, DB, 't', 1, { ...req, force: true })).state).toBe('saved')
    expect(await coll().findOne()).toEqual({ _id: 1, a: 5, b: 2 })
  })

  it('a cell edit only cares about its own value', async () => {
    await coll().insertOne({ _id: 1 as never, a: 1, b: 1 })
    await coll().updateOne({ _id: 1 as never }, { $set: { b: 2 } })
    expect((await ops.saveDocument(c, DB, 't', 1, { path: 'a', base: { v: new Int32(1) }, next: { v: new Int32(3) } })).state).toBe('saved')
    const r = await ops.saveDocument(c, DB, 't', 1, { path: 'b', base: { v: new Int32(1) }, next: { v: new Int32(3) } })
    expect(r).toMatchObject({ state: 'conflict', changed: ['b'] })
  })

  it('a deleted document is a conflict without a current version', async () => {
    await coll().insertOne({ _id: 1 as never, a: 1 })
    const o = await open()
    await coll().deleteOne({ _id: 1 as never })
    expect(await ops.saveDocument(c, DB, 't', 1, { base: { v: o.doc }, next: { v: { ...o.doc, a: 2 } }, version: o.version })).toMatchObject({ state: 'conflict', current: null })
  })
})

describe('ipc codec with unusual values', () => {
  it('keeps invalid dates, -0 and plain objects with _bsontype', () => {
    const back = ipc({ d: new Date(NaN), z: -0, o: { _bsontype: 'ObjectID', id: 'x' }, n: { _bsontype: 5 } })
    expect(Number.isNaN(back.d.getTime())).toBe(true)
    expect(Object.is(back.z, -0)).toBe(true)
    expect(back.o).toEqual({ _bsontype: 'ObjectID', id: 'x' })
    expect(back.n).toEqual({ _bsontype: 5 })
  })
})
