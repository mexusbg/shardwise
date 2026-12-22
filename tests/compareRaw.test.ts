import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { BSON, MongoClient } from 'mongodb'
import type { Collection, Document } from 'mongodb'
import type { CompareOptions } from '@shared/compareApi'
import { writeRaw } from '../src/main/mongo/rawBson'
import { compareVal, docVal, document, element, elements, encode, hasOdd, keyText, LIST, RawValue, T, valOf, valText, valueAt } from '../src/main/compare/raw'
import type { Val } from '../src/main/compare/raw'
import { Names } from '../src/main/compare/rename'
import { asRaw, bulkRaw, byIds, idOf, rawFind, unchanged, valKey } from '../src/main/compare/server'
import { EntryList, Marks, SpillPool, tempFolders } from '../src/main/compare/store'
import type { Rec } from '../src/main/compare/store'
import { diffRaw, documentKey, mergeRaw, rulesOf, treeOf } from '../src/main/compare/walk'

const { Int32, Double, Long, Decimal128, ObjectId, Timestamp, MinKey, MaxKey, Binary, Code, BSONSymbol } = BSON

const val = (type: number, bytes: Buffer | string): Val => {
  const buf = typeof bytes === 'string' ? Buffer.from(bytes, 'hex') : bytes
  return { type, buf, at: 0, end: buf.length }
}
const str = (b: Buffer): Val => {
  const head = Buffer.alloc(4)
  head.writeInt32LE(b.length + 1)
  return val(T.string, Buffer.concat([head, b, Buffer.from([0])]))
}
const doc = (...f: [string, unknown][]): Buffer => document(f.map(([n, v]) => element(n, isVal(v) ? v : valOf(v))))
const isVal = (v: unknown): v is Val => !!v && typeof v === 'object' && 'buf' in v && 'at' in v
const sub = (...f: [string, unknown][]): Val => docVal(doc(...f))
const list = (...v: unknown[]): Val => {
  const buf = document(v.map((x, i) => element(String(i), isVal(x) ? x : valOf(x))))
  return { type: T.array, buf, at: 0, end: buf.length }
}
const date = (ms: bigint): Val => {
  const b = Buffer.alloc(8)
  b.writeBigInt64LE(ms)
  return val(T.date, b)
}

/** Text without the number types, to keep the expectations short. */
const brief = (v: Val): string => valText(v).replace(/NumberInt\('(-?\d+)'\)/g, '$1')

/** Values that JavaScript objects change or cannot hold. */
const ODD: Record<string, Val> = {
  'integer-like names out of order': sub(['b', 1], ['10', 1], ['2', 1]),
  'duplicate names': sub(['a', 1], ['a', 2]),
  undefined: val(T.undefined, ''),
  'DBRef with extra fields': sub(['$ref', 'c'], ['$id', 1], ['x', 5]),
  'DBRef in another order': sub(['$id', 1], ['$ref', 'c']),
  'regex with unsorted flags': val(T.regex, Buffer.from('a/b\0xi\0')),
  'date outside the range': date(9_000_000_000_000_000n),
  'negative date outside the range': date(-9_000_000_000_000_000n),
  'NaN with a payload': val(T.double, '010000000000f87f'),
  'negative zero': val(T.double, '0000000000000080'),
  'text that is not UTF-8': str(Buffer.from([0x61, 0xff, 0x62])),
  'cut surrogate': str(Buffer.from([0xed, 0xa0, 0x80])),
  symbol: valOf(new BSONSymbol('s')),
  DBPointer: val(T.dbPointer, Buffer.concat([Buffer.from([2, 0, 0, 0, 0x63, 0]), Buffer.alloc(12, 7)])),
  '__proto__ as name': sub(['__proto__', 1])
}

let server: MongoMemoryServer
let client: MongoClient
let coll: Collection<Document>

beforeAll(async () => {
  server = await MongoMemoryServer.create()
  client = await MongoClient.connect(server.getUri())
  coll = client.db('t').collection('c')
})
afterAll(async () => {
  await client?.close()
  await server?.stop()
})

const read = async (c = coll, sort: Document = { _id: 1 }): Promise<Buffer[]> => (await rawFind(c, {}, { sort }).toArray()).map((d) => Buffer.from(asRaw(d)))
const fill = async (docs: Buffer[], c = coll): Promise<void> => {
  await c.deleteMany({})
  if (!docs.length) return
  const r = await writeRaw(c, docs, { mode: 'insert', bypassDocumentValidation: false })
  expect(JSON.stringify(r)).not.toMatch(/errmsg/)
}

describe('order', () => {
  const values: Val[] = [
    ...[new MinKey(), null, new Int32(1), new Double(1), new Double(1.5), new Double(NaN), new Double(-Infinity), new Double(Infinity), new Double(0.1), Long.fromString('9007199254740993')].map(valOf),
    ...['9007199254740992', '9007199254740993', '0.1', '1.00', '-0', '1E+6000', '-1E-6000', 'NaN', 'Infinity', '9007199254740992.5'].map((s) => valOf(Decimal128.fromString(s))),
    ...[new Double(9007199254740992), Long.fromString('9223372036854775807'), new Double(9223372036854775808), new Double(1e300), new Double(5e-324)].map(valOf),
    ...['', 'B', 'a', 'ab', 'é', '😀', '\ufffd', 'a\0b'].map(valOf),
    ...[{}, { a: 1 }, { a: 1, b: 1 }, { b: 0 }, { a: 'x' }, { a: { b: 2 } }, { a: [1] }].map(valOf),
    ...[new Binary(Buffer.from([9])), new Binary(Buffer.from([1, 2])), new Binary(Buffer.from([1, 2]), 5), new Binary(Buffer.alloc(16, 1), 4)].map(valOf),
    ...[new ObjectId('0'.repeat(24)), new ObjectId('f'.repeat(24)), false, true, new Date(0), new Date(-5), new Date(5)].map(valOf),
    ...[new Timestamp({ t: 1, i: 1 }), new Timestamp({ t: 1, i: 4000000000 }), new Timestamp({ t: 4000000000, i: 0 }), new Code('x'), new Code('x', { a: 1 }), new Code('a', { a: 2 }), new MaxKey()].map(valOf),
    ...Object.values(ODD),
    val(T.regex, Buffer.from('a\0\0')),
    val(T.regex, Buffer.from('a\0i\0'))
  ]

  it('sorts values as the server does', async () => {
    const c = client.db('t').collection('order')
    // A second field makes ties stable to look at.
    await fill(values.map((v, i) => doc(['_id', new Int32(i)], ['k', v])), c)
    const docs = await read(c, { k: 1, _id: 1 })
    const keys = docs.map((d) => valueAt(d, [Buffer.from('k')]) as Val)
    expect(keys).toHaveLength(values.length)
    for (let i = 1; i < keys.length; i++) expect(compareVal(keys[i - 1], keys[i]), `${valText(keys[i - 1])} before ${valText(keys[i])}`).toBeLessThanOrEqual(0)
    // Equal for us = equal for the server, and the other way round.
    const groups = await c.aggregate([{ $sort: { k: 1, _id: 1 } }, { $group: { _id: '$k', ids: { $push: '$_id' } } }, { $project: { _id: 0 } }]).toArray()
    const same = new Map<string, number[]>()
    values.forEach((v, i) => same.set(keyText(v), [...(same.get(keyText(v)) ?? []), i]))
    const text = (g: number[][]): string[] => g.map((x) => [...x].sort((p, q) => p - q).join()).sort()
    expect(text([...same.values()])).toEqual(text(groups.map((g) => g.ids as number[])))
  })

  it('reads key fields', () => {
    const d = doc(['_id', 1], ['a', sub(['b', 5])], ['l', list(sub(['x', 1]), sub(['x', 2]))])
    const at = (p: string): unknown => {
      const v = valueAt(d, p.split('.').map((s) => Buffer.from(s)))
      return v === LIST ? 'list' : brief(v)
    }
    expect([at('a.b'), at('a.c'), at('l'), at('l.x'), at('l.1.x'), at('a.b.c')]).toEqual(['5', 'null', 'list', 'list', '2', 'null'])
  })
})

describe('raw values in commands', () => {
  it('finds documents by any _id, byte for byte', async () => {
    const ids = [...Object.entries(ODD).filter(([n]) => !/undefined|regex|DBRef|names|__proto__/.test(n)).map(([, v]) => v), valOf(new Double(7)), valOf('x'), valOf(null), valOf({ a: 1, b: 2 })]
    const docs = ids.map((id, i) => doc(['_id', id], ['n', new Int32(i)]))
    await fill(docs)
    const found = await byIds(coll, ids)
    expect(found.size).toBe(ids.length)
    for (const d of docs) expect(found.get(valKey(idOf(d)!))!.equals(d)).toBe(true)
    expect(await coll.countDocuments({ n: { $eq: new RawValue(valOf(new Int32(3))) } } as Document)).toBe(1)
  })

  it('stores and reads odd documents unchanged', async () => {
    const docs = Object.values(ODD).map((v, i) => doc(['_id', new Int32(i)], ['v', v], ['deep', list(sub(['x', v]))]))
    await fill([])
    const r = await bulkRaw(coll, docs.map((d) => ({ op: 'insert', doc: d })))
    expect(r).toMatchObject({ inserted: docs.length, errors: [] })
    const back = await read()
    docs.forEach((d, i) => expect(back[i].equals(d), Object.keys(ODD)[i]).toBe(true))
  })

  it('replaces and deletes only the document as it was read', async () => {
    const names = Object.keys(ODD)
    const docs = Object.values(ODD).map((v, i) => doc(['_id', new Int32(i)], ['v', v]))
    await fill(docs)
    const next = docs.map((_, i) => doc(['_id', new Int32(i)], ['new', Object.values(ODD)[i]]))
    // One was changed in between: the same value with another type.
    await coll.updateOne({ _id: 0 as never }, { $set: { v: 1 } })
    const r = await bulkRaw(coll, docs.map((d, i) => ({ op: 'update', q: unchanged(d), u: next[i] })))
    expect(r.errors).toEqual([])
    const back = await read()
    const missed = names.filter((_, i) => !back[i].equals(next[i]))
    expect(missed).toEqual([names[0]])
    expect(r.matched).toBe(docs.length - 1)
    const del = await bulkRaw(coll, [
      { op: 'delete', q: unchanged(next[1]) },
      { op: 'delete', q: unchanged(docs[2]) }
    ])
    expect(del.deleted).toBe(1)
  })

  it('cannot see a change of the number type only', async () => {
    // The server's comparison calls 1 and 1.0 equal; the fingerprint check before every write tells them apart.
    await fill([doc(['_id', 1], ['v', new Int32(1)])])
    expect((await bulkRaw(coll, [{ op: 'delete', q: unchanged(doc(['_id', 1], ['v', new Double(1)])) }])).deleted).toBe(1)
  })
})

const strict = (o: CompareOptions = {}, ignore: string[] = [], include: string[] = []): ReturnType<typeof rulesOf> => rulesOf({ mode: include.length ? 'include' : 'all', paths: include }, ignore, o)
const show = (a: Buffer, b: Buffer, r = strict()): string[] => diffRaw(a, b, r).diffs.map((d) => `${d.kind}:${d.segs.join('.')}`).sort()

describe('differences', () => {
  it('finds every odd difference', () => {
    const plain: Record<string, [Val, Val]> = {
      'order of integer-like names': [sub(['10', 1], ['2', 1]), sub(['2', 1], ['10', 1])],
      'second of two equal names': [sub(['a', 1], ['a', 2]), sub(['a', 1], ['a', 3])],
      'undefined against null': [ODD.undefined, valOf(null)],
      'extra field of a DBRef': [sub(['$ref', 'c'], ['$id', 1], ['x', 5]), sub(['$ref', 'c'], ['$id', 1], ['x', 6])],
      'order of regex flags': [val(T.regex, Buffer.from('a\0ix\0')), val(T.regex, Buffer.from('a\0xi\0'))],
      'two dates outside the range': [date(9_000_000_000_000_000n), date(9_000_000_000_000_001n)],
      'two NaN payloads': [val(T.double, '010000000000f87f'), val(T.double, '000000000000f87f')],
      'Int32 and Double': [valOf(new Int32(1)), valOf(new Double(1))],
      'two forms of a Decimal128': [valOf(Decimal128.fromString('1.0')), valOf(Decimal128.fromString('1.00'))],
      'two invalid texts': [str(Buffer.from([0xff])), str(Buffer.from([0xfe]))],
      'zero and negative zero': [valOf(new Double(0)), ODD['negative zero']]
    }
    for (const [name, [x, y]] of Object.entries(plain)) {
      expect(diffRaw(doc(['v', x]), doc(['v', y]), strict()).total, name).toBeGreaterThan(0)
      expect(diffRaw(doc(['v', x]), doc(['v', x]), strict()).total, name).toBe(0)
    }
  })

  it('names nested fields, list items and the field order', () => {
    const a = doc(['a', sub(['x', 1], ['y', 2])], ['t', list(1, 2, 3)], ['s', 'k'], ['z', 1])
    const b = doc(['a', sub(['x', 1], ['w', 3], ['y', 2])], ['t', list(1, 5)], ['s', 'k'], ['n', null])
    expect(show(a, b)).toEqual(['added:a.w', 'added:n', 'changed:t.1', 'removed:t.2', 'removed:z'])
    const p = doc(['a', 1], ['b', sub(['x', 1], ['y', 2])])
    const q = doc(['b', sub(['y', 2], ['x', 1])], ['a', 1])
    expect(show(p, q)).toEqual(['order:', 'order:b'])
    expect(show(p, q, strict({ ignoreFieldOrder: true }))).toEqual([])
    expect(diffRaw(a, b, strict(), 2)).toMatchObject({ total: 5, diffs: [{}, {}] })
    expect(diffRaw(a, b, strict()).diffs.map((d) => d.pattern)).toContain('t[]')
  })

  it('compares chosen fields only', () => {
    const a = doc(['_id', 1], ['a', sub(['b', 1], ['c', 2])], ['l', list(sub(['b', 1], ['c', 1]), 5)], ['u', 1])
    const b = doc(['_id', 1], ['a', sub(['b', 1], ['c', 9])], ['l', list(sub(['b', 1], ['c', 9]), 6)], ['u', 2])
    expect(show(a, b, strict({}, [], ['a.b', 'l.b']))).toEqual([])
    expect(show(a, b, strict({}, [], ['l.c']))).toEqual(['changed:l.0.c'])
    expect(show(a, b, strict({}, ['u', 'l.c', 'a.c']))).toEqual(['changed:l.1'])
  })

  it('has loose options, all off by default', () => {
    const eq = (x: unknown, y: unknown, o: CompareOptions): boolean => diffRaw(doc(['v', x]), doc(['v', y]), strict(o)).total === 0
    expect(eq(new Int32(1), Decimal128.fromString('1.00'), { numbers: true })).toBe(true)
    expect(eq(Long.fromString('9007199254740993'), new Double(9007199254740992), { numbers: true })).toBe(false)
    expect(eq(new Double(0.3), new Double(0.1 + 0.2), {})).toBe(false)
    expect(eq(new Double(0.3), new Double(0.1 + 0.2), { tolerance: 1e-9 })).toBe(true)
    expect(eq(new Double(1), new Double(1.5), { tolerance: 0.5 })).toBe(true)
    expect(eq(new Int32(1), new Double(1.1), { tolerance: 0.5 })).toBe(false)
    expect(eq(new Int32(1), new Double(1.1), { tolerance: 0.5, numbers: true })).toBe(true)
    expect(eq(list(1, 2, 2), list(2, 1, 2), { ignoreArrayOrder: true })).toBe(true)
    expect(eq(list(1, 2, 2), list(2, 1, 1), { ignoreArrayOrder: true })).toBe(false)
    expect(eq(list(new Double(1), new Double(2)), list(new Double(2.01), new Double(1.01)), { ignoreArrayOrder: true, tolerance: 0.1 })).toBe(true)
    expect(eq(list(sub(['a', 1], ['b', 2])), list(sub(['b', 2], ['a', 1])), { ignoreArrayOrder: true })).toBe(false)
    expect(eq(list(sub(['a', 1], ['b', 2])), list(sub(['b', 2], ['a', 1])), { ignoreArrayOrder: true, ignoreFieldOrder: true })).toBe(true)
    expect(diffRaw(doc(['a', 1], ['b', null]), doc(['a', 1]), strict({ missingIsNull: true })).total).toBe(0)
    expect(diffRaw(doc(['a', 1], ['b', null]), doc(['a', 1]), strict()).total).toBe(1)
    expect(diffRaw(doc(['a', 1], ['b', 0]), doc(['a', 1]), strict({ missingIsNull: true })).total).toBe(1)
  })

  it('measures the distance of two numbers exactly, except between two doubles', () => {
    const eq = (x: unknown, y: unknown, tolerance: number): boolean => diffRaw(doc(['v', x]), doc(['v', y]), strict({ numbers: true, tolerance })).total === 0
    const dec = (s: string): unknown => Decimal128.fromString(s)
    const long = (s: string): unknown => Long.fromString(s)
    expect(eq(long('1234567890123456789'), long('1234567890123456900'), 0.01)).toBe(false)
    expect(eq(long('1234567890123456789'), long('1234567890123456790'), 0.5)).toBe(false)
    expect(eq(long('1234567890123456789'), long('1234567890123456790'), 1)).toBe(true)
    expect(eq(dec('1.000000000000000000000000000000001'), dec('1.000000000000000000000000000000003'), 1e-33)).toBe(false)
    expect(eq(dec('1.000000000000000000000000000000001'), dec('1.000000000000000000000000000000003'), 2e-33)).toBe(true)
    // The bound itself counts, whatever the types.
    expect(eq(new Double(0.3), new Double(0.2), 0.1)).toBe(true)
    expect(eq(new Double(0.3), dec('0.4'), 0.1)).toBe(true)
    expect(eq(new Double(0.3), dec('0.41'), 0.1)).toBe(false)
    expect(eq(new Double(1234567890123456768), long('1234567890123456789'), 1)).toBe(false)
    expect(eq(new Int32(5), long('6'), 1)).toBe(true)
    expect(eq(dec('Infinity'), long('6'), 1)).toBe(false)
    expect(eq(dec('NaN'), dec('1E+6000'), 1)).toBe(false)
    expect(eq(dec('1E+6000'), dec('1E-6000'), 1)).toBe(false)
    expect(eq(dec('1E-6000'), new Int32(1), 1)).toBe(true)
  })

  it('pairs as many list items as the tolerance allows', () => {
    const o = { ignoreArrayOrder: true, tolerance: 1 }
    const eq = (x: number[], y: number[]): boolean => diffRaw(doc(['v', list(...x.map((n) => new Double(n)))]), doc(['v', list(...y.map((n) => new Double(n)))]), strict(o)).total === 0
    // 1.5 is close to both; taking the first one would leave 0.75 alone.
    expect(eq([1.5, 0.75], [0.5, 2.25])).toBe(true)
    expect(eq([1.5, 2.25, 3.125], [2, 3, 1])).toBe(true)
    expect(eq([1.5, 0.75], [2.25, 2.5])).toBe(false)
  })

  it('takes list positions in field names as typed from the results', () => {
    const a = doc(['l', list(sub(['p', 1], ['q', 1]), sub(['p', 1]))], ['m', sub(['0', sub(['p', 1])], ['p', 1])], ['g', list(list(sub(['p', 1])))], ['t[]', 1])
    const b = doc(['l', list(sub(['p', 2], ['q', 2]), sub(['p', 3]))], ['m', sub(['0', sub(['p', 2])], ['p', 2])], ['g', list(list(sub(['p', 2])))], ['t[]', 2])
    const only = (...paths: string[]): string[] => show(a, b, strict({}, [], paths))
    for (const p of ['l.p', 'l[].p', 'l.0.p', 'l[1].p']) expect(only(p), p).toEqual(['changed:l.0.p', 'changed:l.1.p'])
    expect(only('l.0.p', 'l.1.q')).toEqual(['changed:l.0.p', 'changed:l.0.q', 'changed:l.1.p'])
    for (const p of ['l', 'l[]', 'l.0']) expect(only(p), p).toEqual(['changed:l.0.p', 'changed:l.0.q', 'changed:l.1.p'])
    // In an object the number is the name of a field.
    expect(only('m.0.p')).toEqual(['changed:m.0.p'])
    expect(only('g[][].p')).toEqual(['changed:g.0.0.p'])
    expect(only('g.0.0.p')).toEqual(['changed:g.0.0.p'])
    expect(only('t[]')).toEqual(['changed:t[]'])
    const but = (...paths: string[]): string[] => show(a, b, strict({}, ['m', 'g', 't[]', ...paths]))
    for (const p of ['l.p', 'l[].p', 'l.0.p']) expect(but(p), p).toEqual(['changed:l.0.q'])
    for (const p of ['l[]', 'l.0']) expect(but(p), p).toEqual([])
    expect(show(a, b, strict({}, ['l', 'g', 't[]', 'm.0.p']))).toEqual(['changed:m.p'])
  })

  it('gives equal documents the same key', () => {
    const r = strict({ numbers: true, ignoreFieldOrder: true, missingIsNull: true })
    expect(documentKey(doc(['a', 1], ['b', new Double(2)]), r)).toBe(documentKey(doc(['b', new Int32(2)], ['c', null], ['a', 1]), r))
    expect(documentKey(doc(['a', 1]), strict())).not.toBe(documentKey(doc(['a', new Double(1)]), strict()))
  })

  it('knows which documents the editor would change', () => {
    for (const [name, v] of Object.entries(ODD)) expect(hasOdd(sub(['v', v])), name).toBe(true)
    for (const v of [1, 'x', null, new Double(NaN), new Date(5), { a: { b: [1, { c: 2 }] } }, { 1: 1, 2: 1, a: 1 }, new Binary(Buffer.from([1])), new Code('x', { a: 1 })]) expect(hasOdd(valOf({ v })), valText(valOf({ v }))).toBe(false)
  })
})

describe('merge', () => {
  const merged = (from: Buffer, into: Buffer, r = strict(), take?: string[][]): ReturnType<typeof mergeRaw> => mergeRaw(from, into, r, take && treeOf(take))
  const apply = async (into: Buffer, m: ReturnType<typeof mergeRaw>): Promise<Buffer> => {
    await fill([into])
    const u = document([
      ...(m.update!.set.length ? [element('$set', docVal(document(m.update!.set.map((s) => element(s.path, s.val)))))] : []),
      ...(m.update!.unset.length ? [element('$unset', docVal(encode(Object.fromEntries(m.update!.unset.map((p) => [p, ''])))))] : [])
    ])
    const r = await bulkRaw(coll, [{ op: 'update', q: unchanged(into), u }])
    expect(r).toMatchObject({ matched: 1, errors: [] })
    return (await read())[0]
  }

  it('gives the source document and an update with the same result', async () => {
    const from = doc(['_id', 1], ['a', sub(['x', 1])], ['t', list(1, 2)], ['same', ODD['duplicate names']], ['gone', 1])
    const into = doc(['_id', 1], ['a', sub(['x', 2], ['y', 1])], ['t', list(1, 3, 4)], ['same', ODD['duplicate names']], ['extra', true])
    const m = merged(from, into)
    expect(m.doc.equals(from)).toBe(true)
    expect(m.update!.set.map((s) => s.path)).toEqual(['a.x', 't', 'gone'])
    expect(m.update!.unset).toEqual(['a.y', 'extra'])
    expect((await apply(into, m)).equals(from)).toBe(true)
  })

  it('replaces when an update would give another order', () => {
    const from = doc(['_id', 1], ['new', 1], ['a', 1])
    const into = doc(['_id', 1], ['a', 1])
    const m = merged(from, into)
    expect(m.doc.equals(from)).toBe(true)
    expect(m.update).toBeNull()
    expect(merged(from, into, strict({ ignoreFieldOrder: true })).update).not.toBeNull()
    for (const name of ['a.b', '$x', '']) {
      const d = doc(['_id', 1], ['a', 1], [name, 1])
      expect(merged(d, into).update, name).toBeNull()
      expect(merged(d, into).doc.equals(d), name).toBe(true)
    }
  })

  it('leaves ignored and loosely equal fields and the _id alone', () => {
    const from = doc(['_id', 1], ['a', new Int32(1)], ['b', 2], ['at', new Date(1)])
    const into = doc(['_id', 2], ['a', new Double(1)], ['b', 3], ['at', new Date(9)])
    const m = merged(from, into, strict({ numbers: true }, ['at']))
    expect(m.doc.equals(doc(['_id', 2], ['a', new Double(1)], ['b', 2], ['at', new Date(9)]))).toBe(true)
    expect(m.update!.set.map((s) => s.path)).toEqual(['b'])
    expect(merged(from, doc(['_id', 7], ['a', new Int32(1)], ['b', 2], ['at', new Date(3)]), strict({}, ['at'])).changed).toBe(false)
  })

  it('takes single differences', () => {
    const from = doc(['_id', 1], ['a', sub(['x', 1], ['y', 1])], ['l', list(1, 2, 3)], ['n', 5])
    const into = doc(['_id', 1], ['a', sub(['x', 9], ['y', 9])], ['l', list(1, 9, 9)], ['old', 1])
    expect(brief(docVal(merged(from, into, strict(), [['a', 'x']]).doc))).toBe('{_id:1,a:{x:1,y:9},l:[1,9,9],old:1}')
    expect(brief(docVal(merged(from, into, strict(), [['l', '1']]).doc))).toBe('{_id:1,a:{x:9,y:9},l:[1,2,9],old:1}')
    expect(brief(docVal(merged(from, into, strict(), [['old'], ['n']]).doc))).toBe('{_id:1,a:{x:9,y:9},l:[1,9,9],n:5}')
  })

  it('merges odd content without touching it', () => {
    for (const [name, v] of Object.entries(ODD)) {
      const from = doc(['_id', 1], ['keep', v], ['v', v], ['n', 1])
      const into = doc(['_id', 1], ['keep', v], ['v', 0], ['n', 1])
      expect(merged(from, into).doc.equals(from), name).toBe(true)
    }
    const twice = doc(['_id', 1], ['a', 1], ['a', 2])
    expect(merged(twice, doc(['_id', 1], ['a', 1])).doc.equals(twice)).toBe(true)
  })

  it('ends equal after any merge of random documents', async () => {
    let seed = 7
    const rnd = (n: number): number => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
    const names = ['a', 'b', 'c', 'd', '1', '0']
    const value = (depth: number): Val => {
      const k = rnd(depth ? 6 : 4)
      if (k === 4) return docVal(body(depth - 1))
      if (k === 5) return list(...Array.from({ length: rnd(4) }, () => value(depth - 1)))
      return [valOf(new Int32(rnd(2))), valOf(new Double(rnd(2))), valOf(null), valOf('s')][k]
    }
    const body = (depth: number, id = false): Buffer => {
      const used = names.filter(() => rnd(2)).sort(() => rnd(3) - 1)
      return doc(...(id ? [['_id', 1] as [string, unknown]] : []), ...used.map((n): [string, unknown] => [n, value(depth)]))
    }
    const options: CompareOptions[] = [{}, { ignoreFieldOrder: true }, { numbers: true }, { missingIsNull: true }, { ignoreArrayOrder: true, ignoreFieldOrder: true, numbers: true, missingIsNull: true }]
    for (let i = 0; i < 3000; i++) {
      const [x, y, r] = [body(2, true), body(2, true), strict(options[i % options.length], i % 7 === 0 ? ['a', 'b.c'] : [], i % 11 === 0 ? ['a.b', 'c'] : [])]
      const m = merged(x, y, r)
      const text = (): string => `${valText(docVal(x))} into ${valText(docVal(y))} gave ${valText(docVal(m.doc))} (${JSON.stringify(options[i % options.length])})`
      expect(diffRaw(x, m.doc, r).total, text()).toBe(0)
      expect(m.changed, text()).toBe(diffRaw(x, y, r).total > 0)
      if (m.update && i % 5 === 0) {
        const stored = await apply(y, m)
        expect(diffRaw(m.doc, stored, strict(options[i % options.length].ignoreFieldOrder ? { ignoreFieldOrder: true } : {})).total, `${text()} stored ${valText(docVal(stored))}`).toBe(0)
      }
    }
  })
})

describe('ignored parts', () => {
  const rules = (ignore: string[], include: string[] = [], o: CompareOptions = {}): ReturnType<typeof rulesOf> => rulesOf({ mode: include.length ? 'include' : 'all', paths: include }, ignore, o)
  const run = (from: object, into: object, r: ReturnType<typeof rulesOf>): { result: string; set: string[]; unset: string[]; diffs: string[] } => {
    const [x, y] = [encode({ _id: 1, ...from }), encode({ _id: 1, ...into })]
    const m = mergeRaw(x, y, r)
    expect(diffRaw(x, m.doc, r).total).toBe(0)
    return { result: brief(docVal(m.doc)), set: m.update?.set.map((s) => s.path) ?? [], unset: m.update?.unset ?? [], diffs: diffRaw(x, y, r).diffs.map((d) => `${d.kind}:${d.segs.join('.')}`) }
  }
  const NOTE = rules(['meta.note'])

  it('stay when the object around them is missing on the other side', () => {
    expect(run({ a: 2 }, { a: 2, meta: { note: 'K', x: 1 } }, NOTE)).toEqual({ result: "{_id:1,a:2,meta:{note:'K'}}", set: [], unset: ['meta.x'], diffs: ['added:meta.x'] })
    // Only ignored content: no difference, nothing to write.
    expect(run({ a: 2 }, { a: 1, meta: { note: 'K' } }, NOTE)).toEqual({ result: "{_id:1,a:2,meta:{note:'K'}}", set: ['a'], unset: [], diffs: ['changed:a'] })
    // Nothing would be left: the object goes as a whole.
    expect(run({}, { meta: { x: 1 } }, NOTE)).toEqual({ result: '{_id:1}', set: [], unset: ['meta'], diffs: ['added:meta'] })
    expect(run({}, { meta: {} }, NOTE)).toMatchObject({ unset: ['meta'], diffs: ['added:meta'] })
    expect(run({}, { m: { n: { note: 'K', x: 1 }, y: 1 } }, rules(['m.n.note']))).toMatchObject({ result: "{_id:1,m:{n:{note:'K'}}}", unset: ['m.n.x', 'm.y'] })
  })

  it('are not brought along when the object is added', () => {
    expect(run({ meta: { note: 'S', x: 1 } }, {}, NOTE)).toEqual({ result: '{_id:1,meta:{x:1}}', set: ['meta'], unset: [], diffs: ['removed:meta.x'] })
    expect(run({ meta: { note: 'S' } }, {}, NOTE)).toMatchObject({ result: '{_id:1}', set: [], diffs: [] })
    expect(run({ meta: { note: 'S', x: 1 } }, { meta: 5 }, NOTE)).toMatchObject({ result: '{_id:1,meta:{x:1}}' })
  })

  it('stay when only some fields are compared', () => {
    const X = rules([], ['meta.x'])
    expect(run({}, { meta: { x: 1, other: 'K' } }, X)).toMatchObject({ result: "{_id:1,meta:{other:'K'}}", unset: ['meta.x'], diffs: ['added:meta.x'] })
    expect(run({}, { meta: { other: 'K' } }, X)).toMatchObject({ diffs: [], unset: [] })
    expect(run({ meta: { x: 1, other: 'S' } }, {}, X)).toMatchObject({ result: '{_id:1,meta:{x:1}}' })
  })

  it('stay inside lists', () => {
    const L = rules(['items.note'])
    expect(run({}, { items: [{ a: 1, note: 'K' }, { a: 2 }] }, L)).toMatchObject({ result: "{_id:1,items:[{note:'K'}]}", set: ['items'], diffs: ['added:items'] })
    expect(run({}, { items: [{ note: 'K' }] }, L)).toMatchObject({ diffs: [] })
    expect(run({ items: [{ a: 1 }] }, { items: [{ a: 9, note: 'K1' }, { a: 2, note: 'K2' }, { a: 3 }] }, L)).toMatchObject({ result: "{_id:1,items:[{a:1,note:'K1'},{note:'K2'}]}" })
    expect(run({ items: [{ a: 1, note: 'S' }, { a: 2, note: 'S' }] }, { items: [{ a: 1, note: 'K' }] }, L)).toMatchObject({ result: "{_id:1,items:[{a:1,note:'K'},{a:2}]}" })
    const P = rules([], ['items.price'])
    expect(run({ items: [{ price: 1 }] }, { items: ['text', { price: 9, name: 'A' }, { price: 2, name: 'B' }] }, P)).toMatchObject({ result: "{_id:1,items:['text',{price:1,name:'A'},{name:'B'}]}" })
    const any = rules(['items.note'], [], { ignoreArrayOrder: true })
    expect(run({ items: [{ a: 2, note: 'S' }, { a: 1 }] }, { items: [{ a: 1, note: 'K1' }, { a: 3, note: 'K3' }] }, any)).toMatchObject({ result: "{_id:1,items:[{a:1,note:'K1'},{a:2,note:'K3'}]}" })
  })

  it('are never replaced by a plain value', () => {
    const [x, y] = [encode({ _id: 1, meta: 5 }), encode({ _id: 1, meta: { note: 'K', x: 1 } })]
    expect(diffRaw(x, y, NOTE).total).toBe(1)
    expect(() => mergeRaw(x, y, NOTE)).toThrow(/"meta" holds fields that are not compared/)
    // Only meta.x is chosen, but the target has a plain value in its place.
    expect(() => mergeRaw(encode({ _id: 1, meta: { x: 1 } }), encode({ _id: 1, meta: 5 }), rules([], ['meta.x']))).toThrow(/"meta" holds/)
    const twice = doc(['_id', 1], ['meta', sub(['note', 'K'], ['x', 1])], ['meta', 1])
    expect(() => mergeRaw(encode({ _id: 1 }), twice, NOTE)).toThrow(/not compared/)
  })

  it('can be left out of single fields taken over', () => {
    const [x, y] = [encode({ _id: 1, meta: { note: 'S', x: 1, y: 2 } }), encode({ _id: 1 })]
    expect(diffRaw(x, y, NOTE).diffs.map((d) => d.take)).toEqual([['meta', 'x'], ['meta', 'y']])
    expect(brief(docVal(mergeRaw(x, y, NOTE, treeOf([['meta', 'y']])).doc))).toBe('{_id:1,meta:{y:2}}')
    expect(brief(docVal(mergeRaw(y, x, NOTE, treeOf([['meta', 'y']])).doc))).toBe("{_id:1,meta:{note:'S',x:1}}")
  })

  /** Everything outside the comparison, as sorted "path=value" lines (list positions left out). */
  const outside = (v: unknown, ignore: string[], include: string[], path = ''): string[] => {
    if (path && ignore.includes(path)) return [`${path}=${JSON.stringify(v)}`]
    const under = (p: string): boolean => !include.length || include.some((i) => p === i || p.startsWith(`${i}.`))
    const above = (p: string): boolean => include.some((i) => i.startsWith(`${p}.`))
    if (path === '_id') return []
    if (path && !under(path) && !above(path)) return [`${path}=${JSON.stringify(v)}`]
    if (Array.isArray(v)) return v.flatMap((x) => (path && !under(path) && (x === null || typeof x !== 'object') ? [`${path}=${JSON.stringify(x)}`] : outside(x, ignore, include, path)))
    if (v && typeof v === 'object') return Object.entries(v).flatMap(([k, x]) => outside(x, ignore, include, path ? `${path}.${k}` : k))
    return path && !under(path) ? [`${path}=${JSON.stringify(v)}`] : []
  }

  it('are the same before and after any merge of random documents', () => {
    let seed = 11
    const rnd = (n: number): number => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
    let tag = 0
    const value = (depth: number): unknown => {
      const k = rnd(depth ? 7 : 3)
      if (k >= 5) return body(depth - 1)
      if (k >= 3) return Array.from({ length: rnd(4) }, () => value(depth - 1))
      return [rnd(2), null, `t${tag++}`][k]
    }
    const body = (depth: number): Record<string, unknown> => Object.fromEntries(['a', 'b', 'c'].filter(() => rnd(3)).map((n) => [n, value(depth)]))
    const scopes: [string[], string[]][] = [[['a.b'], []], [['a.b', 'b.a.c', 'c'], []], [[], ['a.b']], [[], ['a.b.c', 'b']], [['a.b.c'], ['a.b']]]
    const options: CompareOptions[] = [{}, { ignoreFieldOrder: true }, { missingIsNull: true }, { ignoreArrayOrder: true }, { ignoreArrayOrder: true, missingIsNull: true, numbers: true, ignoreFieldOrder: true }]
    let refused = 0
    const n = 6000
    for (let i = 0; i < n; i++) {
      const [ignore, include] = scopes[i % scopes.length]
      const r = rules(ignore, include, options[(i / scopes.length | 0) % options.length])
      const [x, y] = [encode({ _id: 1, ...body(3) }), encode({ _id: 1, ...body(3) })]
      let m: ReturnType<typeof mergeRaw>
      try {
        m = mergeRaw(x, y, r)
      } catch (e) {
        expect((e as Error).message).toMatch(/not compared/)
        refused++
        continue
      }
      const text = `${brief(docVal(x))} into ${brief(docVal(y))} gave ${brief(docVal(m.doc))} (${JSON.stringify([ignore, include, options[(i / scopes.length | 0) % options.length]])})`
      expect(diffRaw(x, m.doc, r).total, text).toBe(0)
      expect(m.changed, text).toBe(diffRaw(x, y, r).total > 0)
      const kept = (b: Buffer): string[] => outside(BSON.deserialize(b), ignore, include).sort()
      expect(kept(m.doc), text).toEqual(kept(y))
    }
    expect(refused).toBeLessThan(n / 3)
  })
})

describe('different field names', () => {
  it('renames to and from, also inside lists', () => {
    const n = new Names([
      { source: 'email', target: 'mail' },
      { source: 'address.zip', target: 'address.postcode' }
    ])
    const target = doc(['_id', 1], ['mail', 'x'], ['address', list(sub(['postcode', 1]), 5)], ['v', ODD['duplicate names']])
    const source = doc(['_id', 1], ['email', 'x'], ['address', list(sub(['zip', 1]), 5)], ['v', ODD['duplicate names']])
    expect(n.toSource(target).equals(source)).toBe(true)
    expect(n.toTarget(source).equals(target)).toBe(true)
    expect(n.targetPath('address.zip')).toBe('address.postcode')
    expect(n.targetName(['address', '0'], 'zip')).toBe('postcode')
  })

  it('keeps an unrelated field that has the new name', () => {
    const n = new Names([{ source: 'email', target: 'mail' }])
    const target = doc(['_id', 1], ['mail', 'x'], ['email', 'other'])
    const s = n.toSource(target)
    expect(elements(s).map((e) => e.name)).toEqual(['_id', 'email', 'mail'])
    expect(n.toTarget(s).equals(target)).toBe(true)
    const swap = new Names([
      { source: 'a', target: 'b' },
      { source: 'b', target: 'a' }
    ])
    expect(swap.toSource(doc(['a', 1], ['b', 2])).equals(doc(['b', 1], ['a', 2]))).toBe(true)
  })

  it('refuses pairs that cannot work', () => {
    const bad = (source: string, target: string): (() => Names) => () => new Names([{ source, target }])
    expect(bad('a.b', 'c.b')).toThrow(/different places/)
    expect(bad('_id', 'id')).toThrow(/_id/)
    expect(bad('a', '')).toThrow(/both field names/)
    expect(() => new Names([{ source: 'a', target: 'x' }, { source: 'b', target: 'x' }])).toThrow(/twice/)
  })
})

describe('stored differences', () => {
  const rec = (i: number): Rec => ({
    sourceId: valOf(new Int32(i)),
    targetId: i % 2 ? valOf('x'.repeat(i % 50)) : null,
    key: i % 3 ? [] : [valOf(i), valOf(null)],
    sourceHash: Buffer.alloc(20, i),
    targetHash: i % 2 ? Buffer.alloc(20, i + 1) : null,
    sourceSize: i,
    targetSize: i * 2,
    total: i % 5,
    paths: [i % 7, i],
    outsideFilter: i % 4 === 0,
    idOnly: i % 4 === 1,
    orderOnly: i % 4 === 2,
    grouped: i % 4 === 3,
    ...(i % 8 === 3 && { group: [i, 7] as [number, number] }),
    reason: i % 9 === 0 ? 'list' : null
  })
  const text = (r: Rec): string =>
    JSON.stringify({ ...r, sourceId: r.sourceId && valText(r.sourceId), targetId: r.targetId && valText(r.targetId), key: r.key.map(valText), sourceHash: r.sourceHash?.toString('hex'), targetHash: r.targetHash?.toString('hex') })

  it('come back the same from memory and from disk', async () => {
    const pool = new SpillPool(300_000)
    const file = pool.file()
    const l = new EntryList(pool, file)
    const n = 20_000
    for (let i = 0; i < n; i++) {
      l.add(rec(i))
      if (pool.crowded) await pool.relieve()
    }
    l.seal()
    await pool.relieve()
    expect(l.chunks.filter((c) => !c.bytes).length).toBeGreaterThan(2)
    expect(tempFolders()).toHaveLength(1)
    let i = 0
    for await (const portion of l.read()) for (const p of portion) {
      if (p.index !== i || text(p.rec) !== text(rec(i))) throw new Error(`entry ${i}`)
      i++
    }
    expect(i).toBe(n)
    for (const k of [0, 1, 4999, n - 1]) expect(text((await l.get(k))!)).toBe(text(rec(k)))
    expect(await l.get(n)).toBeNull()
    const picked: number[] = []
    for await (const portion of l.pick([3, 4, 9000, 9001, n - 1])) picked.push(...portion.map((p) => p.index))
    expect(picked).toEqual([3, 4, 9000, 9001, n - 1])
    await pool.release(file, l.chunks)
    await expect(l.get(0)).rejects.toThrow(/no longer available/)
    pool.removeAll()
    expect(tempFolders()).toHaveLength(0)
  })

  it('marks positions', () => {
    const m = new Marks()
    m.set(5, true)
    m.set(100_000, true)
    m.set(5, true)
    expect([m.has(5), m.has(6), m.has(100_000), m.size]).toEqual([true, false, true, 2])
    m.set(5, false)
    expect([m.has(5), m.size]).toEqual([false, 1])
  })
})
