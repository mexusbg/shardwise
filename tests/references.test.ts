import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { Binary, DBRef, Int32, Long, MongoClient, ObjectId } from 'mongodb'
import { looksLikeRef, otherForm, parseRefMap, refKey, refPath, refValue, suggestTargets, withRef } from '@shared/references'
import { findReference, findReferrers, refFields } from '../src/main/mongo/references'

const A = new ObjectId('650000000000000000000001')
const B = new ObjectId('650000000000000000000002')

describe('names', () => {
  const colls = ['categories', 'customers', 'orders', 'users', 'shop.products', 'addresses', 'statuses', 'news']

  it('suggests collections by the name of the field', () => {
    expect(suggestTargets('customerId', colls)).toEqual(['customers'])
    expect(suggestTargets('customer_id', colls)).toEqual(['customers'])
    expect(suggestTargets('customer', colls)).toEqual(['customers'])
    expect(suggestTargets('customer.id', colls)).toEqual(['customers'])
    expect(suggestTargets('categoryIds.3', colls)).toEqual(['categories'])
    expect(suggestTargets('items.0.productId', colls)).toEqual(['shop.products'])
    expect(suggestTargets('addressId', colls)).toEqual(['addresses'])
    expect(suggestTargets('createdByUser', colls)).toEqual(['users'])
  })

  it('suggests nothing for a name that says nothing', () => {
    expect(suggestTargets('parentId', colls)).toEqual([])
    expect(suggestTargets('id', colls)).toEqual([])
  })

  it('puts the exact name first', () => {
    expect(suggestTargets('userId', ['admin_users', 'users'])).toEqual(['users', 'admin_users'])
  })

  it('leaves places in arrays out of the path', () => {
    expect(refPath('items.0.productId')).toBe('items.productId')
    expect(refPath('ids.12')).toBe('ids')
  })
})

describe('values', () => {
  it('reads ids, arrays of ids and DBRefs', () => {
    expect(refValue(A)).toEqual({ ids: [A] })
    expect(refValue([A, B, A])?.ids).toHaveLength(2)
    expect(refValue(new DBRef('users', A, 'crm'))).toEqual({ ids: [A], coll: 'users', db: 'crm' })
    expect(refValue({ $ref: 'users', $id: A })).toEqual({ ids: [A], coll: 'users' })
    expect(refValue([new DBRef('users', A), new DBRef('users', B)])).toEqual({ ids: [A, B], coll: 'users' })
  })

  it('finds no reference in documents, mixed DBRefs and empty arrays', () => {
    for (const v of [{ a: 1 }, [], [{ a: 1 }], null, new Date(), [new DBRef('users', A), new DBRef('orders', B)]]) expect(refValue(v)).toBeNull()
  })

  it('offers to follow ids always, texts and numbers only by name', () => {
    expect(looksLikeRef('anything', A, [])).toBe(true)
    expect(looksLikeRef('name', 'Ada', ['orders'])).toBe(false)
    expect(looksLikeRef('userId', 'ada', [])).toBe(true)
    expect(looksLikeRef('customer', new Int32(4), ['customers'])).toBe(true)
    expect(looksLikeRef('_id', A, [])).toBe(false)
  })

  it('knows the text form of an ObjectId and back', () => {
    expect(otherForm(A)).toBe(A.toHexString())
    expect((otherForm(A.toHexString()) as ObjectId).equals(A)).toBe(true)
    expect(otherForm('ada')).toBeUndefined()
  })
})

describe('memory', () => {
  it('keeps the newest choices and forgets on request', () => {
    const k = (n: number): string => refKey('c', 'd', 'c', `f${n}`)
    let m = {}
    for (let i = 0; i < 4; i++) m = withRef(m, k(i), { db: 'd', coll: `t${i}` }, 3)
    expect(Object.keys(m)).toEqual([k(1), k(2), k(3)])
    expect(Object.keys(withRef(m, k(2), null))).toEqual([k(1), k(3)])
    expect(parseRefMap(JSON.stringify(m))).toEqual(m)
    expect(parseRefMap('{"a": 1, "b": {"db": "x"}, "c": null}')).toEqual({})
    expect(parseRefMap('nonsense')).toEqual({})
  })

  it('uses one key for all places of an array', () => {
    expect(refKey('c', 'd', 'c', 'ids.0')).toBe(refKey('c', 'd', 'c', 'ids.7'))
  })
})

describe('on the server', () => {
  let server: MongoMemoryServer
  let client: MongoClient
  const uuid = new Binary(Uint8Array.from({ length: 16 }, (_, i) => i), 4)

  beforeAll(async () => {
    server = await MongoMemoryServer.create()
    client = await MongoClient.connect(server.getUri())
    const db = client.db('refs')
    await db.collection('customers').insertMany([{ _id: A, name: 'Ada' }, { _id: B, name: 'Bob', referredBy: A }])
    await db.collection('legacy').insertOne({ _id: B.toHexString() as never })
    await db.collection('orders').insertMany([
      { customerId: A, items: [{ productId: 1 }] },
      { customerId: A, items: [{ productId: 2 }] },
      { customerId: B, tags: [A.toHexString()] },
      { by: new DBRef('customers', A) },
      { by: new DBRef('suppliers', A) }
    ] as never[])
    await db.collection('orders').createIndex({ customerId: 1 })
    await db.collection('products').insertMany([{ _id: 1 as never }, { _id: 2 as never }])
    await db.collection('devices').insertOne({ _id: uuid as never })
    await client.db('crm').collection('people').insertOne({ _id: A })
  })
  afterAll(async () => {
    await client?.close()
    await server?.stop()
  })
  const at = (...colls: string[]): { db: string; coll: string }[] => colls.map((coll) => ({ db: 'refs', coll }))

  it('finds the collections that have the id, in the order asked for', async () => {
    const r = await findReference(client, { ids: [A], places: [...at('orders', 'products', 'customers', 'missing'), { db: 'crm', coll: 'people' }] })
    expect(r.failed).toEqual([])
    expect(r.hits.map((h) => `${h.db}.${h.coll}`)).toEqual(['refs.customers', 'crm.people'])
  })

  it('finds an ObjectId kept as text and text kept as an ObjectId', async () => {
    expect((await findReference(client, { ids: [B], places: at('legacy') })).hits[0].ids).toEqual([B.toHexString()])
    expect((await findReference(client, { ids: [A.toHexString()], places: at('customers') })).hits[0].ids).toEqual([A])
  })

  it('finds several ids at once, numbers of any type and UUIDs', async () => {
    expect((await findReference(client, { ids: [A, B], places: at('customers') })).hits[0].ids).toHaveLength(2)
    expect((await findReference(client, { ids: [Long.fromNumber(2)], places: at('products') })).hits[0].ids).toHaveLength(1)
    expect((await findReference(client, { ids: [uuid], places: at('devices') })).hits).toHaveLength(1)
  })

  it('names the collections it could not search and goes on', async () => {
    const r = await findReference(client, { ids: [A], places: [...at('customers'), { db: 'refs', coll: 'bad$name' }, { db: 'bad.db', coll: 'x' }] })
    expect(r.hits).toHaveLength(1)
    expect(r.failed.map((f) => f.coll)).toContain('x')
  })

  it('stops when asked', async () => {
    const ctl = new AbortController()
    ctl.abort(new Error('stopped'))
    await expect(findReference(client, { ids: [A], places: at('customers') }, { signal: ctl.signal })).rejects.toThrow('stopped')
  })

  it('finds the fields that refer to a document: plain, as text, as DBRef and in its own collection', async () => {
    const r = await findReferrers(client, 'refs', 'customers', A, ['customers', 'orders', 'products', 'legacy'])
    expect(r.searched).toBe(4)
    expect(r.fields.filter((f) => f.count).map((f) => [f.coll, f.field, f.count, f.indexed])).toEqual([
      ['customers', 'referredBy', 1, false],
      ['orders', 'by.$id', 1, false],
      ['orders', 'customerId', 2, true],
      ['orders', 'tags', 1, false]
    ])
  })

  it('asks for a telling name when the id is a number', () => {
    const docs = [{ _id: 9, qty: 1, productId: 1, items: [{ product: new Int32(3) }] }]
    expect(refFields(docs, 'products', 1).map((f) => f.field)).toEqual(['productId', 'items.product'])
  })
})
