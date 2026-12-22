import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { Double, Long, MongoClient } from 'mongodb'
import type { Doc } from '@shared/api'
import { buildIndex } from '@shared/indexForm'
import { currentIndex, editFormOf, planIndexEdit, wantedFromForm } from '@shared/indexEdit'
import type { IndexEditRequest, IndexEditResult, WantedIndex } from '@shared/indexEdit'
import { createWanted, editIndex, findDuplicates } from '../src/main/mongo/indexEdit'
import type { DroppedIndexes } from '../src/main/mongo/indexEdit'
import { IndexSafety } from '../src/main/mongo/indexSafety'
import { indexDetails } from '../src/main/mongo/indexes'
import { readOnlyClient } from '../src/main/mongo/readOnly'

const V8 = { version: '8.0.4' }
const ix = (name: string, keys: [string, unknown][], options: Doc = {}): WantedIndex => ({ name, keys, options })

describe('planIndexEdit', () => {
  const a = ix('a_1', [['a', 1]])
  it('changes in place what the server can change in place', () => {
    expect(planIndexEdit(a, a, V8).method).toBe('none')
    expect(planIndexEdit(a, ix('a_1', [['a', 1]], { hidden: true }), V8)).toMatchObject({ method: 'inPlace', hidden: true, changes: ['Hidden: no → yes'] })
    expect(planIndexEdit(ix('a_1', [['a', 1]], { hidden: true, expireAfterSeconds: 60 }), ix('a_1', [['a', 1]], { expireAfterSeconds: 0 }), V8)).toMatchObject({ method: 'inPlace', hidden: false, expireAfterSeconds: 0 })
    expect(planIndexEdit(a, ix('a_1', [['a', 1]], { expireAfterSeconds: 60 }), V8)).toMatchObject({ method: 'inPlace', expireAfterSeconds: 60 })
    expect(planIndexEdit(a, ix('a_1', [['a', 1]], { unique: true }), V8)).toMatchObject({ method: 'inPlace', unique: true })
  })
  it('knows what older servers and sharded clusters cannot do in place', () => {
    const ttl = ix('a_1', [['a', 1]], { expireAfterSeconds: 60 })
    expect(planIndexEdit(a, ttl, { version: '5.0.9' }).method).toBe('dropThenCreate')
    expect(planIndexEdit(a, ix('a_1', [['a', 1]], { unique: true }), { version: '5.0.9' }).method).toBe('dropThenCreate')
    expect(planIndexEdit(a, ix('a_1', [['a', 1]], { unique: true }), { ...V8, sharded: true }).method).toBe('dropThenCreate')
    expect(planIndexEdit(a, ix('a_1', [['a', 1]], { hidden: true }), { version: '4.2.0' }).method).toBe('dropThenCreate')
    // Taking a TTL or uniqueness away needs a new index everywhere.
    expect(planIndexEdit(ttl, a, V8).method).toBe('dropThenCreate')
    expect(planIndexEdit(ix('a_1', [['a', 1]], { unique: true }), a, V8).method).toBe('dropThenCreate')
  })
  it('builds the new index first when both can exist', () => {
    expect(planIndexEdit(a, ix('a_1_b_1', [['a', 1], ['b', 1]]), V8).method).toBe('createThenDrop')
    expect(planIndexEdit(a, ix('a_en', [['a', 1]], { collation: { locale: 'en' } }), V8).method).toBe('createThenDrop')
    expect(planIndexEdit(a, ix('a_sparse', [['a', 1]], { sparse: true }), V8).method).toBe('createThenDrop')
    expect(planIndexEdit(a, ix('a_sparse', [['a', 1]], { sparse: true }), { version: '4.4.0' }).method).toBe('dropThenCreate')
    expect(planIndexEdit(ix('ab', [['a', 1], ['b', 1]]), ix('ba', [['b', 1], ['a', 1]]), V8)).toMatchObject({ method: 'createThenDrop', changes: ['Keys: { a: 1, b: 1 } → { b: 1, a: 1 }', 'Name: ab → ba'] })
  })
  it('says why the old one has to go first', () => {
    expect(planIndexEdit(a, ix('a_1', [['b', 1]]), V8)).toMatchObject({ method: 'dropThenCreate', reason: expect.stringMatching(/same name/) })
    expect(planIndexEdit(a, ix('other', [['a', 1]]), V8)).toMatchObject({ method: 'dropThenCreate', reason: expect.stringMatching(/same keys/) })
    expect(planIndexEdit(ix('t', [['a', 'text']]), ix('t2', [['b', 'text']]), V8)).toMatchObject({ method: 'dropThenCreate', reason: expect.stringMatching(/one text index/) })
  })
})

describe('the dialog form of an existing index', () => {
  const roundTrip = (spec: Doc): WantedIndex => {
    const e = editFormOf(spec)
    const b = buildIndex(e.form)
    expect(b.errors).toEqual([])
    return wantedFromForm(e, b.pairs, b.options)
  }
  it.each<[string, Doc]>([
    ['plain', { v: 2, name: 'a_1', key: { a: 1, b: -1 } }],
    ['everything the dialog shows', { v: 2, name: 'u', key: { a: 1 }, unique: true, hidden: true, partialFilterExpression: { a: { $gt: 5 } }, collation: { locale: 'de', strength: 2, caseLevel: false } }],
    ['finer collation settings', { v: 2, name: 'c', key: { a: 1 }, collation: { locale: 'de', strength: 1, numericOrdering: true, alternate: 'shifted', maxVariable: 'space', backwards: true } }],
    ['TTL', { v: 2, name: 't', key: { at: 1 }, expireAfterSeconds: 0 }],
    ['text', { v: 2, name: 'txt', key: { x: 1, _fts: 'text', _ftsx: 1 }, weights: { body: 1, title: 10 }, default_language: 'german', language_override: 'lang', textIndexVersion: 3 }],
    ['whole-document text', { v: 2, name: 'all', key: { _fts: 'text', _ftsx: 1 }, weights: { '$**': 1 }, default_language: 'english', language_override: 'language' }],
    ['wildcard', { v: 2, name: 'w', key: { 'attrs.$**': 1 } }],
    ['wildcard projection', { v: 2, name: 'wp', key: { '$**': 1 }, wildcardProjection: { a: 1 } }],
    ['2d with bounds', { v: 2, name: 'g', key: { loc: '2d' }, bits: 20, min: -10, max: 10 }],
    ['key values the dialog has no name for', { v: 2, name: 'n', key: { a: 5, b: -1 } }]
  ])('%s: opening and saving changes nothing', (_, spec) => {
    expect(planIndexEdit(currentIndex(spec), roundTrip(spec), V8)).toEqual({ method: 'none', changes: [] })
  })
  it('drops settings that belong to a text index with the text index', () => {
    const e = editFormOf({ name: 'txt', key: { _fts: 'text', _ftsx: 1 }, weights: { a: 1 }, language_override: 'lang' })
    expect(wantedFromForm(e, [['a', 1]], { name: 'a_1' })).toEqual({ name: 'a_1', keys: [['a', 1]], options: {} })
  })
})

describe('editIndex', () => {
  let server: MongoMemoryServer
  let client: MongoClient
  let dir: string
  let safety: IndexSafety
  let dropped: DroppedIndexes
  const DB = 'ixedit'
  let coll = ''
  let n = 0

  beforeAll(async () => {
    server = await MongoMemoryServer.create()
    client = await MongoClient.connect(server.getUri())
    dir = mkdtempSync(join(tmpdir(), 'ixedit-'))
    safety = new IndexSafety(dir)
    dropped = { keep: (...a) => safety.keep('cfg', ...a), note: (...a) => safety.note(...a), forget: (id) => safety.forget(id) }
  })
  afterAll(async () => {
    await client?.close()
    await server?.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  beforeEach(async () => {
    coll = `c${++n}`
    await client.db(DB).collection(coll).insertMany([
      { a: 1, b: 1, tag: ['x', 'x'] },
      { a: 2, b: 1, tag: ['y'] },
      { a: 3, tag: [] }
    ])
  })
  const c = () => client.db(DB).collection(coll)
  const spec = async (name: string): Promise<Doc> => (await c().listIndexes().toArray()).find((i) => i.name === name) as Doc
  const names = async (): Promise<string[]> => (await c().listIndexes().toArray()).map((i) => i.name as string).sort()
  const edit = async (name: string, change: (w: WantedIndex) => Partial<WantedIndex>, o: Partial<IndexEditRequest> = {}, over = client): Promise<IndexEditResult> => {
    const w = currentIndex(await spec(name))
    return editIndex(over, DB, coll, { name, to: { ...w, ...change(w) }, ...o }, dropped)
  }
  const saved = () => safety.list('cfg', DB, coll)

  it('changes hidden and TTL in place, and turns a normal index into TTL and unique', async () => {
    await c().createIndex({ a: 1 })
    expect(await edit('a_1', () => ({ options: { hidden: true, expireAfterSeconds: 60 } }))).toMatchObject({ status: 'done', method: 'inPlace' })
    expect(await spec('a_1')).toMatchObject({ hidden: true, expireAfterSeconds: 60 })
    expect(await edit('a_1', () => ({ options: { expireAfterSeconds: 0, unique: true } }))).toMatchObject({ status: 'done', method: 'inPlace' })
    const now = await spec('a_1')
    expect(now).toMatchObject({ unique: true, expireAfterSeconds: 0 })
    expect(now.hidden).toBeUndefined()
  })

  it('builds a different index first and then drops the old one', async () => {
    await c().createIndex({ a: 1 }, { partialFilterExpression: { a: { $gt: Long.fromNumber(0) } } })
    const r = await edit('a_1', () => ({ name: 'b_1_a_1', keys: [['b', 1], ['a', 1]] }))
    expect(r).toMatchObject({ status: 'done', method: 'createThenDrop', name: 'b_1_a_1' })
    expect(await names()).toEqual(['_id_', 'b_1_a_1'])
    expect(Object.keys((await spec('b_1_a_1')).key as Doc)).toEqual(['b', 'a'])
    // Untouched settings keep their exact types.
    const [, raw] = await c().listIndexes({ promoteValues: false, promoteLongs: false }).toArray()
    expect(((raw.partialFilterExpression as Doc).a as Doc).$gt).toBeInstanceOf(Long)
  })

  it('keeps the order of field names that look like numbers', async () => {
    await c().createIndex({ a: 1 })
    await edit('a_1', () => ({ name: 'years', keys: [['b', 1], ['2024', 1]] }))
    const [, raw] = (await c().listIndexes({ raw: true }).toArray()) as unknown as Buffer[]
    expect(raw.indexOf('2024')).toBeGreaterThan(raw.indexOf('\x10b\0'))
    expect(raw.indexOf('\x10b\0')).toBeGreaterThan(0)
  })

  it('asks before it drops first, and saves nothing when all goes well', async () => {
    await c().createIndex({ a: 1 }, { expireAfterSeconds: 5 })
    expect(await edit('a_1', () => ({ options: {} }))).toMatchObject({ status: 'needsDropFirst', reason: expect.stringMatching(/same keys/) })
    expect(await spec('a_1')).toMatchObject({ expireAfterSeconds: 5 })
    expect(await edit('a_1', () => ({ options: {} }), { dropFirst: true })).toMatchObject({ status: 'done', method: 'dropThenCreate' })
    expect((await spec('a_1')).expireAfterSeconds).toBeUndefined()
    expect(await saved()).toEqual([])
  })

  it('edits text indexes', async () => {
    await c().createIndex({ title: 'text', body: 'text' }, { name: 'txt', weights: { title: 10 }, default_language: 'german' })
    expect(await edit('txt', () => ({ options: { weights: { title: 3 }, default_language: 'german' } }), { dropFirst: true })).toMatchObject({ status: 'done' })
    expect(await spec('txt')).toMatchObject({ weights: { title: 3, body: 1 }, default_language: 'german' })
    // Same keys, only hidden: in place.
    expect(await edit('txt', (w) => ({ options: { ...w.options, hidden: true } }))).toMatchObject({ method: 'inPlace' })
  })

  it('creates the old index again, exactly, when the new one fails', async () => {
    await c().createIndex({ a: 1 }, { partialFilterExpression: { a: { $gte: new Double(1) } }, collation: { locale: 'de', numericOrdering: true } })
    const before = await c().listIndexes({ raw: true }).toArray()
    const r = await edit('a_1', () => ({ keys: [['tag', 'nonsense']] }), { dropFirst: true })
    expect(r).toMatchObject({ status: 'restored', error: expect.stringMatching(/plugin|nonsense/i) })
    expect(await c().listIndexes({ raw: true }).toArray()).toEqual(before)
    expect(await saved()).toEqual([])
  })

  it('keeps the definition when the old index cannot come back, and restores it later', async () => {
    await c().createIndex({ a: 1 }, { unique: true })
    const over = failing(client, 'createIndexes')
    const r = await edit('a_1', () => ({ keys: [['b', 1]], options: {} }), { dropFirst: true }, over)
    expect(r).toMatchObject({ status: 'lost', error: 'no createIndexes today' })
    expect(await names()).toEqual(['_id_'])
    const [s] = await new IndexSafety(dir).list('cfg', DB, coll)
    expect(s).toMatchObject({ name: 'a_1', spec: { key: { a: 1 }, unique: true }, why: expect.stringMatching(/no createIndexes today/) })
    expect(await safety.restore(client, 'cfg', s.id)).toBe('a_1')
    expect(await spec('a_1')).toMatchObject({ unique: true })
    expect(await saved()).toEqual([])
  })

  it('keeps the simple collation on a collection with a default one', async () => {
    await client.db(DB).createCollection(`${coll}_fr`, { collation: { locale: 'fr' } })
    coll = `${coll}_fr`
    await c().createIndex({ a: 1 }, { collation: { locale: 'simple' }, name: 'plain' })
    const listed = (await indexDetails(client, DB, coll)).find((i) => i.name === 'plain') as unknown as Doc
    expect(listed.collation).toEqual({ locale: 'simple' })
    const w = currentIndex(listed)
    expect(await editIndex(client, DB, coll, { name: 'plain', to: { ...w, name: 'plain2', keys: [['a', -1]] } }, dropped)).toMatchObject({ status: 'done' })
    expect((await spec('plain2')).collation).toBeUndefined()
  })

  it('finds duplicates before it touches anything', async () => {
    await c().createIndex({ b: 1 })
    const r = await edit('b_1', () => ({ options: { unique: true } }))
    expect(r).toMatchObject({ status: 'duplicates', report: { checked: true, fields: ['b'], more: false } })
    const report = (r as Extract<IndexEditResult, { status: 'duplicates' }>).report
    expect(report.checked && report.groups.map((g) => [Number(g.values[0]), g.count, g.ids.length])).toEqual([[1, 2, 2]])
    expect((await spec('b_1')).unique).toBeUndefined()
    // Going on anyway: the server refuses, and the index is as before.
    await expect(edit('b_1', () => ({ options: { unique: true } }), { skipDuplicateCheck: true })).rejects.toThrow(/nothing was changed/)
    expect(await spec('b_1')).not.toHaveProperty('prepareUnique')
  })

  it('refuses unknown indexes, _id, taken names and read-only connections', async () => {
    await c().createIndexes([{ key: { a: 1 }, name: 'a' }, { key: { b: 1 }, name: 'b' }])
    await expect(edit('_id_', () => ({}))).rejects.toThrow(/_id index/)
    await expect(edit('a', () => ({ name: 'b' }))).rejects.toThrow(/already exists/)
    await expect(editIndex(client, DB, coll, { name: 'gone', to: ix('x', [['a', 1]]) }, dropped)).rejects.toThrow(/does not exist/)
    const ro = readOnlyClient(client, () => 'prod')
    await expect(edit('a', () => ({ options: { hidden: true } }), {}, ro)).rejects.toThrow(/read-only/)
    await expect(edit('a', () => ({ name: 'z', keys: [['z', 1]] }), {}, ro)).rejects.toThrow(/read-only/)
    await expect(edit('a', () => ({ keys: [['z', 1]] }), { dropFirst: true }, ro)).rejects.toThrow(/read-only/)
    expect(await names()).toEqual(['_id_', 'a', 'b'])
    expect(await saved()).toEqual([])
  })

  it('creates an index with its keys in order and the usual name', async () => {
    expect(await createWanted(client, DB, coll, ix('', [['b', -1], ['2024', 1]], { sparse: true, unique: false }))).toBe('b_-1_2024_1')
    expect(await spec('b_-1_2024_1')).toMatchObject({ sparse: true })
    const [, raw] = (await c().listIndexes({ raw: true }).toArray()) as unknown as Buffer[]
    expect(raw.indexOf('\x102024\0')).toBeGreaterThan(raw.indexOf('\x10b\0'))
    await expect(createWanted(readOnlyClient(client, () => 'prod'), DB, coll, ix('', [['q', 1]]))).rejects.toThrow(/read-only/)
  })

  it('looks at duplicates the way a unique index does', async () => {
    const dup = async (keys: [string, unknown][], options: Doc = {}): Promise<[unknown[], number][]> => {
      const r = await findDuplicates(client, DB, coll, keys, options)
      if (!r.checked) throw new Error(r.reason)
      return r.groups.map((g) => [g.values, g.count])
    }
    await c().deleteMany({})
    await c().insertMany([
      { t: ['x', 'x'], s: 'Ann', o: [{ p: 1 }, { p: 2 }] },
      { t: ['y'], s: 'ann', o: [{ p: 3 }] },
      { t: ['z', 'y'], s: 'Bob', o: [{ p: 2 }] },
      { t: [], n: 1 }
    ] as Doc[])
    // Twice in one document is fine, shared between two is not.
    expect(await dup([['t', 1]])).toEqual([[['y'], 2]])
    expect(await dup([['s', 1]])).toEqual([])
    expect(await dup([['s', 1]], { collation: { locale: 'en', strength: 2 } })).toMatchObject([[[expect.stringMatching(/ann/i)], 2]])
    expect((await dup([['o.p', 1]]))[0][1]).toBe(2)
    // Missing counts as null, unless the index is sparse or partial.
    expect(await dup([['n', 1]])).toEqual([[[null], 3]])
    expect(await dup([['n', 1]], { sparse: true })).toEqual([])
    expect(await dup([['n', 1]], { partialFilterExpression: { n: { $exists: true } } })).toEqual([])
    expect(await dup([['zz', 1], ['yy', 1]], { sparse: true })).toEqual([])
    expect(await findDuplicates(client, DB, coll, [['o.0', 1]], {})).toMatchObject({ checked: false, reason: expect.stringMatching(/o\.0/) })
    expect(await findDuplicates(client, DB, 'nothing_here', [['a', 1]], {})).toMatchObject({ checked: true, groups: [] })
  })
})

/** The client, but the given command always fails. */
function failing(client: MongoClient, name: string): MongoClient {
  return new Proxy(client, {
    get(t, p) {
      if (p !== 'db') return Reflect.get(t, p, t)
      return (d: string) =>
        new Proxy(t.db(d), {
          get(x, q) {
            if (q === 'command') return (cmd: Doc, o?: Doc) => (name in cmd ? Promise.reject(new Error(`no ${name} today`)) : x.command(cmd, o))
            const v = Reflect.get(x, q, x) as unknown
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(x) : v
          }
        })
    }
  })
}
