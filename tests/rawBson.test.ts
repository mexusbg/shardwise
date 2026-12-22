import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { BSON, MongoBulkWriteError, MongoClient } from 'mongodb'
import { asBuffer, idElement, readId, writeRaw } from '../src/main/mongo/rawBson'

let server: MongoMemoryServer
let c: MongoClient

beforeAll(async () => {
  server = await MongoMemoryServer.create()
  c = await MongoClient.connect(server.getUri())
})
afterAll(async () => {
  await c?.close()
  await server?.stop()
})

const enc = (d: object): Buffer => asBuffer(BSON.serialize(d))
const stored = async (coll: string): Promise<string[]> => (await c.db('raw').collection(coll).find({}, { raw: true }).sort({ _id: 1 }).toArray()).map((d) => asBuffer(d as unknown as Uint8Array).toString('hex'))

describe('idElement / readId', () => {
  it('finds _id wherever it is, and only at the top level', () => {
    expect(readId(enc({ a: /x/i, b: 'text', c: { _id: 5 }, d: [1], _id: 'last' }))).toBe('last')
    expect(readId(enc({ xid: 1, nested: { _id: 1 } }))).toBeUndefined()
    expect(idElement(enc({ _id: 7 }))!.toString('hex')).toBe('105f69640007000000')
  })
})

describe('writeRaw', () => {
  // Also guards the use of driver internals: the server must hold exactly the bytes passed in.
  it('stores the given bytes on insert and on upsert', async () => {
    const docs = [enc({ _id: 1, v: 'a' }), enc({ _id: 2, v: 'b' })]
    const target = c.db('raw').collection('t')
    expect((await writeRaw(target, docs, { mode: 'insert', bypassDocumentValidation: false })).insertedCount).toBe(2)
    expect(await stored('t')).toEqual(docs.map((d) => d.toString('hex')))
    const next = [enc({ _id: 2, v: 'changed' }), enc({ _id: 3, v: 'new' })]
    const r = await writeRaw(target, next, { mode: 'upsert', bypassDocumentValidation: true })
    expect([r.matchedCount, r.upsertedCount]).toEqual([1, 1])
    expect(await stored('t')).toEqual([docs[0], ...next].map((d) => d.toString('hex')))
  })

  it('reports each refused document with its position', async () => {
    const target = c.db('raw').collection('dup')
    await target.insertOne({ _id: 2 as never })
    const err = await writeRaw(target, [enc({ _id: 1 }), enc({ _id: 2 }), enc({ _id: 3 })], { mode: 'insert', bypassDocumentValidation: true }).catch((e) => e)
    expect(err).toBeInstanceOf(MongoBulkWriteError)
    expect(err.insertedCount).toBe(2)
    expect(err.writeErrors.map((w: { index: number; code: number }) => [w.index, w.code])).toEqual([[1, 11000]])
  })
})
