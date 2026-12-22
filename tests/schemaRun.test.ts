import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { analyzeSchema, flattenFields, schemaAnalyzer } from '@shared/schema'
import { compareSnapshots, requestText, reversedSort, snapshotFields } from '@shared/schemaRun'
import { schemaDocument } from '@shared/schemaDoc'
import { Schemas } from '../src/main/objects/schemas'

describe('reading more documents than fit into memory', () => {
  it('merges ids used as keys while reading', () => {
    const a = schemaAnalyzer()
    for (let i = 0; i < 5000; i++) a.add({ _id: i, kind: 'x', byId: { [`k${i}`]: { n: i }, total: 1 } })
    expect(a.count).toBe(5000)
    const r = a.report()
    const byId = r.fields.find((f) => f.name === 'byId')!
    expect(byId.children.map((c) => c.name)).toEqual(['total', '*'])
    expect(byId.mapKeysCapped).toBe(true)
    const star = byId.children[1]
    expect(star).toMatchObject({ dynamic: true, count: 5000, docCount: 5000, presence: 1 })
    expect(star.children[0]).toMatchObject({ path: 'byId.*.n', count: 5000, dynamic: true, types: [{ type: 'int', number: { min: 0, max: 4999 } }] })
  })
  it('leaves wide records alone', () => {
    const wide = Object.fromEntries(Array.from({ length: 2100 }, (_, i) => [`f${i}`, i]))
    const r = analyzeSchema([wide, wide, wide])
    expect(r.fields).toHaveLength(2100)
    expect(r.fields.every((f) => f.always)).toBe(true)
  })
  it('does not keep very long texts', () => {
    const f = analyzeSchema([{ t: 'x'.repeat(5000) }, { t: 'short' }]).fields[0]
    expect(f).toMatchObject({ distinct: 1, distinctCapped: true, topValues: [] })
  })
})

describe('comparing analyses', () => {
  const snap = (docs: unknown[]): ReturnType<typeof snapshotFields> => snapshotFields(analyzeSchema(docs))
  it('finds new, gone and changed fields', () => {
    const before = snap([{ a: 1, b: 'x', c: 1 }, { a: 2, b: 'y', c: 2 }])
    const after = snap([{ a: 1, b: 5, d: { e: 1 } }, { a: 2, b: 'y', c: 1, d: { e: 2 } }])
    expect(compareSnapshots(before, after).map((d) => [d.path, d.kind])).toEqual([['b', 'types'], ['c', 'presence'], ['d', 'added'], ['d.e', 'added']])
    expect(compareSnapshots(after, before).filter((d) => d.kind === 'removed').map((d) => d.path)).toEqual(['d', 'd.e'])
    expect(compareSnapshots(before, before)).toEqual([])
  })
  it('ignores the noise between two samples', () => {
    const f = (presence: number): ReturnType<typeof snapshotFields> => [{ path: 'a', presence, types: [{ type: 'int', pct: 1 }] }]
    expect(compareSnapshots(f(0.5), f(0.54))).toEqual([])
    expect(compareSnapshots(f(1), f(0.99))).toHaveLength(1)
  })
  it('describes the request', () => {
    expect(requestText({ pick: 'last', size: 1000 }, '{ a: 1 }')).toBe('the last 1,000 documents matching { a: 1 }')
    expect(requestText({ pick: 'all', size: 5 }, ' {} ')).toBe('all documents')
    expect(reversedSort({ a: -1, b: 1 })).toEqual({ a: 1, b: -1 })
  })
})

describe('documentation', () => {
  const report = analyzeSchema([{ _id: 1, 'na|me': '<b>Ann</b>', tags: ['=1+1'] }, { _id: 2, tags: [] }])
  const o = { db: 'shop', coll: 'users', source: 'all documents', date: '2026-01-02', notes: { 'na|me': 'Full *name* <i>\nsecond line' }, examples: false }
  it('lists every field, with values only when asked', () => {
    for (const format of ['markdown', 'html', 'csv'] as const) {
      const text = schemaDocument(report, format, o)
      expect(text, format).not.toContain('Ann')
      expect(text, format).toContain('tags.')
      expect(schemaDocument(report, format, { ...o, examples: true }), format).toContain('Ann')
    }
  })
  it('keeps names, notes and values from becoming markup', () => {
    const md = schemaDocument(report, 'markdown', { ...o, examples: true })
    const row = md.split('\n').find((l) => l.includes('na&#124;me'))!
    expect(row.split('|')).toHaveLength(8)
    expect(row).not.toMatch(/<b>|<i>/)
    expect(row).toContain('<br>second line')
    const html = schemaDocument(report, 'html', { ...o, examples: true })
    expect(html).not.toMatch(/<b>|<i>/)
    expect(html).toContain('&#60;b&#62;Ann')
    const csv = schemaDocument(report, 'csv', { ...o, examples: true })
    expect(csv.split('\r\n')[0]).toBe('Field,Types,In documents,Always there,Note,Examples')
    expect(csv).toContain("'=1+1")
  })
})

describe('on a server', () => {
  let mongod: MongoMemoryServer
  let client: MongoClient
  const dir = mkdtempSync(join(tmpdir(), 'sw-schema-'))
  const s = new Schemas(dir)
  const names = (r: ReturnType<typeof analyzeSchema>): string[] => flattenFields(r.fields).map((f) => f.path)
  beforeAll(async () => {
    mongod = await MongoMemoryServer.create()
    client = await MongoClient.connect(mongod.getUri())
    await client.db('d').collection<{ _id: number }>('c').insertMany(Array.from({ length: 30_000 }, (_, i) => ({ _id: i, n: i % 7, ...(i < 10 ? { early: 1 } : {}), ...(i >= 29_990 ? { late: 'x' } : {}) })))
  }, 120_000)
  afterAll(async () => {
    await client?.close()
    await mongod?.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  it('reads the first, the last, a random part, a query or everything', async () => {
    const run = (req: Parameters<Schemas['run']>[3]): ReturnType<Schemas['run']> => s.run(client, 'd', 'c', req, 'r')
    expect(names((await run({ pick: 'first', size: 10 })).report)).toEqual(['_id', 'n', 'early'])
    expect(names((await run({ pick: 'last', size: 10 })).report)).toEqual(['_id', 'n', 'late'])
    expect(names((await run({ pick: 'last', size: 10, sort: { _id: -1 } })).report)).toEqual(['_id', 'n', 'early'])
    expect((await run({ pick: 'random', size: 50, filter: { n: 3 } })).report).toMatchObject({ docCount: 50, fields: [{}, { topValues: [{ count: 50 }] }] })
    const all = await run({ pick: 'all', size: 1 })
    expect(all).toMatchObject({ stopped: false, report: { docCount: 30_000 } })
    expect(names(all.report)).toEqual(['_id', 'n', 'early', 'late'])
    expect((await run({ pick: 'all', size: 1, filter: { n: 3 } })).report.docCount).toBe(4286)
    await expect(run({ pick: 'all', size: 1, filter: { $bad: 1 } })).rejects.toThrow(/\$bad/)
    expect(s.progress('r')).toBeNull()
  })
  it('stops with what it has read', async () => {
    const p = s.run(client, 'd', 'c', { pick: 'all', size: 1, filter: { $where: 'sleep(1) || true' } }, 'slow')
    await new Promise((r) => setTimeout(r, 400))
    expect(s.progress('slow')).not.toBeNull()
    s.stop('slow')
    const r = await p
    expect(r.stopped).toBe(true)
    expect(r.report.docCount).toBeLessThan(30_000)
  })
  it('keeps analyses without values, and notes, across restarts', async () => {
    const report = analyzeSchema([{ secret: 'hunter2' }])
    const a = await s.saveSnapshot('cfg', 'd', 'c', 'before', 'all documents', report)
    await s.setNote('cfg', 'd', 'c', 'secret', ' What it is ')
    await s.setNote('other', 'd', 'c', 'x', 'y')
    expect(readFileSync(join(dir, 'schema-notes.json'), 'utf8')).not.toContain('hunter2')
    const again = new Schemas(dir)
    expect(await again.snapshots('cfg', 'd', 'c')).toEqual([a])
    expect(await again.notes('cfg', 'd', 'c')).toEqual({ secret: 'What it is' })
    await again.setNote('cfg', 'd', 'c', 'secret', '')
    await again.deleteSnapshot('cfg', 'd', 'c', a.id)
    expect(await again.notes('cfg', 'd', 'c')).toEqual({})
    expect(await again.snapshots('cfg', 'd', 'c')).toEqual([])
    await again.forget('other')
    expect(await again.notes('other', 'd', 'c')).toEqual({})
  })
})
