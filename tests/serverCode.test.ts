import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import type { MapReduceRequest } from '@shared/serverCode'
import { convertMapReduce } from '../src/main/mongo/mapReduceConvert'
import { readOnlyClient } from '../src/main/mongo/readOnly'
import * as code from '../src/main/mongo/serverCode'

const SUM = 'function (k, v) { return Array.sum(v) }'
const COUNT = 'function () { emit(this.k, 1) }'
const req = (map: string, reduce = SUM, o: Partial<MapReduceRequest> = {}): MapReduceRequest => ({ map, reduce, out: { kind: 'inline' }, ...o })
const AVG = {
  map: 'function() { emit(this.k, { count: 1, total: this.v }) }',
  reduce: 'function(key, values) {\n  var r = { count: 0, total: 0 };\n  values.forEach(function (x) { r.count += x.count; r.total += x.total; });\n  return r;\n}',
  finalize: 'function (key, value) { value.avg = value.total / value.count; return value; }'
}

let server: MongoMemoryServer
let client: MongoClient
beforeAll(async () => {
  server = await MongoMemoryServer.create()
  client = await MongoClient.connect(server.getUri())
  await client.db('d').collection('c').insertMany(Array.from({ length: 3000 }, (_, i) => ({ k: `k${i % 7}`, v: i % 13, w: 2, on: i % 2 === 0, at: { city: `c${i % 3}` }, items: [{ sku: `s${i % 4}`, qty: 2 }, { sku: 's9', qty: i % 5 }] })))
}, 60_000)
afterAll(async () => {
  await client?.close()
  await server?.stop()
})

const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v))
const byId = (l: Record<string, unknown>[]): Record<string, unknown>[] => (plain(l) as Record<string, unknown>[]).sort((a, b) => JSON.stringify(a._id).localeCompare(JSON.stringify(b._id)))

describe('map-reduce as a pipeline gives the same result', () => {
  it.each<[string, MapReduceRequest]>([
    ['count', req(COUNT)],
    ['sum', req('function() { emit(this.k, this.v); }')],
    ['nested key and a product', req('function() { emit(this.at.city, this.v * this.w) }')],
    ['object key', req('function() { emit({ k: this.k, city: this.at["city"] }, 1) }')],
    ['constant key', req('function() { emit(null, this.v) }')],
    ['array elements', req('function() { this.items.forEach(function (i) { emit(i.sku, i.qty) }) }')],
    ['array elements with an arrow and this', req('function() { this.items.forEach(i => { emit({ s: i.sku, k: this.k }, i.qty) }) }')],
    ['max', req('function() { emit(this.k, this.v) }', 'function(k, v) { return Math.max.apply(null, v) }')],
    ['min with spread', req('function() { emit(this.k, this.v) }', 'function(k, v) { return Math.min(...v) }')],
    ['Array.reduce', req(COUNT, 'function(k, v) { return v.reduce((a, b) => a + b, 0) }')],
    ['for loop', req(COUNT, 'function(k, v) { var s = 0; for (var i = 0; i < v.length; i++) { s += v[i] } return s }')],
    ['for in', req(COUNT, 'function(k, v) { var s = 0; for (var i in v) s += v[i]; return s }')],
    ['for of', req(COUNT, 'function(k, v) { let s = 0; for (const x of v) s += x; return s }')],
    ['average with finalize', req(AVG.map, AVG.reduce, { finalize: AVG.finalize })],
    ['finalize with one value', req(COUNT, SUM, { finalize: 'function(k, r) { return { n: r, half: r / 2 } }' })],
    ['query, sort and limit', req(COUNT, SUM, { query: { on: true }, sort: { _id: 1 }, limit: 100 })]
  ])('%s', async (_name, r) => {
    const mr = await code.runMapReduce(client, 'd', 'c', r, 0)
    const c = convertMapReduce(r)
    if ('why' in c) throw new Error(c.why)
    const agg = await client.db('d').collection('c').aggregate(c.pipeline).toArray()
    expect(mr.docs.length).toBeGreaterThan(0)
    expect(byId(agg)).toEqual(byId(mr.docs))
  })

  it.each(['replace', 'merge', 'reduce'] as const)('output with %s', async (kind) => {
    const db = client.db('d')
    const r = (coll: string): MapReduceRequest => req(COUNT, SUM, { out: { kind, coll } })
    for (const c of ['mr', 'agg']) {
      await db.collection(c).deleteMany({})
      await db.collection<{ _id: string; value: number }>(c).insertMany([{ _id: 'k1', value: 1000 }, { _id: 'other', value: 5 }])
    }
    expect((await code.runMapReduce(client, 'd', 'c', r('mr'), 0)).docs).toEqual([])
    const c = convertMapReduce(r('agg'))
    if ('why' in c) throw new Error(c.why)
    await db.collection('c').aggregate(c.pipeline).toArray()
    expect(byId(await db.collection('agg').find().toArray())).toEqual(byId(await db.collection('mr').find().toArray()))
  })
})

describe('map-reduce that is not converted', () => {
  it.each<[string, MapReduceRequest]>([
    ['two emits', req('function() { emit(this.a, 1); emit(this.b, 1) }')],
    ['a condition', req('function() { if (this.a) emit(this.a, 1) }')],
    ['text or sum', req('function() { emit(this.a + this.b, 1) }')],
    ['a function call', req('function() { emit(this.a.toLowerCase(), 1) }')],
    ['the length of an array', req('function() { emit(this.a, this.items.length) }')],
    ['another variable', req('function() { emit(factor, 1) }')],
    ['this in a callback', req('function() { this.items.forEach(function (i) { emit(this.k, 1) }) }')],
    ['values.length', req(COUNT, 'function(k, v) { return v.length }')],
    ['Array.avg', req(COUNT, 'function(k, v) { return Array.avg(v) }')],
    ['start value', req(COUNT, 'function(k, v) { var s = 5; v.forEach(function (x) { s += x }); return s }')],
    ['loop from 1', req(COUNT, 'function(k, v) { var s = 0; for (var i = 1; i < v.length; i++) s += v[i]; return s }')],
    ['mixed up fields', req(AVG.map, AVG.reduce.replace('x.total', 'x.count'))],
    ['missing field', req('function() { emit(this.k, { count: 1 }) }', AVG.reduce)],
    ['finalize with other fields', req(AVG.map, AVG.reduce, { finalize: 'function(k, v) { return v.other }' })],
    ['reduce into with finalize', req(COUNT, SUM, { finalize: 'function(k, v) { return v }', out: { kind: 'reduce', coll: 'x' } })]
  ])('%s', (_n, r) => expect(convertMapReduce(r)).toHaveProperty('why'))
  it('a syntax error is an error', () => {
    expect(() => convertMapReduce(req('function() { emit(this.k, }'))).toThrow(/Map: /)
    expect(() => convertMapReduce(req('5'))).toThrow('Map is not a plain function')
    expect(() => convertMapReduce(req(COUNT, '(k, v) => Array.sum(v)'))).toThrow(/Reduce is an arrow function/)
    expect(() => convertMapReduce(req(`${COUNT} drop()`))).toThrow(/Map: /)
  })
})

describe('server code', () => {
  it('lists, creates, changes and deletes functions', async () => {
    await client.db('d').collection<{ _id: string; value: unknown }>('system.js').insertOne({ _id: 'limit', value: 5 })
    await code.saveFunction(client, 'd', 'twice', 'function (x) { return x * 2 }', null)
    await expect(code.saveFunction(client, 'd', 'twice', 'function () {}', null)).rejects.toThrow(/already a function/)
    await expect(code.saveFunction(client, 'd', 'bad', 'function (', null)).rejects.toThrow(/^bad: /)
    await expect(code.saveFunction(client, 'd', 'arrow', '(x) => x', null)).rejects.toThrow(/arrow function/)
    await expect(code.saveFunction(client, 'd', 'a b', 'function () {}', null)).rejects.toThrow(/JavaScript name/)
    expect((await code.storedFunctions(client, 'd')).map((f) => [f.name, f.isFunction])).toEqual([['limit', false], ['twice', true]])
    await code.saveFunction(client, 'd', 'twice', 'function (x) { return x + x }', 'function (x) { return x * 2 }')
    await expect(code.saveFunction(client, 'd', 'twice', 'function () {}', 'function (x) { return x * 2 }')).rejects.toThrow(/changed by someone else/)
    // The server really uses it.
    const r = await code.runMapReduce(client, 'd', 'c', req('function() { emit(1, twice(this.w)) }'), 0)
    expect(Number((r.docs[0] as { value: number }).value)).toBe(12000)
    await code.deleteFunction(client, 'd', 'twice')
    await expect(code.deleteFunction(client, 'd', 'twice')).rejects.toThrow(/already deleted/)
    await expect(code.saveFunction(client, 'd', 'twice', 'function () {}', 'x')).rejects.toThrow(/was deleted/)
  })
  it('writes nothing on a read-only connection', async () => {
    const ro = readOnlyClient(client, () => 'prod')
    await expect(code.saveFunction(ro, 'd', 'f', 'function () {}', null)).rejects.toThrow(/read-only/)
    await expect(code.deleteFunction(ro, 'd', 'limit')).rejects.toThrow(/read-only/)
    await expect(code.runMapReduce(ro, 'd', 'c', req(COUNT, SUM, { out: { kind: 'replace', coll: 'x' } }), 0)).rejects.toThrow(/read-only/)
  })
  it('reports errors of the server and wrong input', async () => {
    await expect(code.runMapReduce(client, 'd', 'c', req('function() { emit(nope, 1) }'), 0)).rejects.toThrow(/nope is not defined/)
    await expect(code.runMapReduce(client, 'd', 'c', req(COUNT, SUM, { out: { kind: 'merge', coll: ' ' } }), 0)).rejects.toThrow(/Name the collection/)
  })
})
