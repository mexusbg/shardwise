import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import type { MongoClient } from 'mongodb'
import { Double, Int32, ObjectId } from 'bson'
import type { Doc, ExportRequest, ImportRequest, JobProgress } from '@shared/api'
import { newConnectionConfig } from '@shared/connection'
import { ConnectionManager } from '../src/main/mongo/manager'
import { DEFAULT_SETTINGS } from '../src/main/store'
import { locateTools } from '../src/main/transfer/bsonTools'
import { Transfers } from '../src/main/transfer/jobs'
import { readRaw } from '../src/main/transfer/reader'
import type { ReadSpec } from '../src/main/transfer/reader'
import { OutputFiles } from '../src/main/transfer/target'

/** BSON tool tests need mongodump / mongorestore (MONGO_TOOLS_PATH), as in transferJobs.test.ts. */
const TOOLS_PATH = process.env.MONGO_TOOLS_PATH ?? ''
const toolsFound = !!(await locateTools(TOOLS_PATH, join(tmpdir(), 'shardwise-no-tools')))

let server: MongoMemoryReplSet
let client: MongoClient
let mgr: ConnectionManager
let transfers: Transfers
let connId: string
let dir: string
const DB = 'runs'
const finals = new Map<string, JobProgress>()
const waiters = new Map<string, (p: JobProgress) => void>()

const wait = (id: string): Promise<JobProgress> => new Promise((res) => (finals.has(id) ? res(finals.get(id)!) : waiters.set(id, res)))
const exp = (r: Partial<ExportRequest>, taskId?: string): Promise<JobProgress> => wait(transfers.startExport({ connId, db: DB, collections: ['c'], format: 'json', target: '', ...r }, taskId))
const imp = (r: Partial<ImportRequest>): Promise<JobProgress> => wait(transfers.startImport({ connId, db: DB, collection: 'x', format: 'json', source: '', mode: 'insert', dropFirst: false, stopOnError: false, ...r }))
const logOf = (p: JobProgress): string => (p.log ?? []).join('\n')
const file = async (name: string, text: string): Promise<string> => {
  const p = join(dir, name)
  await fs.writeFile(p, text)
  return p
}
const coll = (name: string, db = DB): ReturnType<ReturnType<MongoClient['db']>['collection']> => client.db(db).collection(name)
const read = (p: string): Promise<string> => fs.readFile(p, 'utf8')

beforeAll(async () => {
  server = await MongoMemoryReplSet.create({ replSet: { count: 1, args: ['--setParameter', 'enableTestCommands=1'] } })
  dir = await fs.mkdtemp(join(tmpdir(), 'shardwise-runs-'))
  mgr = new ConnectionManager()
  connId = (await mgr.connect({ ...newConnectionConfig(), name: 'My: server', mode: 'uri', uri: server.getUri() })).connId
  client = mgr.get(connId)
  transfers = new Transfers(mgr, { getSettings: async () => ({ ...DEFAULT_SETTINGS, toolsPath: TOOLS_PATH }) }, join(dir, 'data'), (p) => {
    if (p.state === 'running') return
    finals.set(p.jobId, p)
    waiters.get(p.jobId)?.(p)
  })
}, 60_000)

afterAll(async () => {
  transfers?.cleanupSync()
  await mgr?.closeAll()
  await server?.stop()
  if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
})

describe('replacing the contents of a collection', () => {
  const setup = async (name: string): Promise<void> => {
    await client.db(DB).createCollection(name, { validator: { n: { $type: 'int' } } })
    await coll(name).createIndex({ n: 1 }, { unique: true, name: 'by_n' })
    await coll(name).insertMany([{ _id: 1 as never, n: new Int32(1) }, { _id: 2 as never, n: new Int32(2) }])
  }

  it('deletes the documents and keeps indexes and rules', async () => {
    await setup('keep')
    expect(await transfers.importTargetInfo(connId, DB, 'keep')).toEqual({ exists: true, type: 'collection', documents: 2, indexes: ['by_n'], options: ['validation rules'] })
    const p = await imp({ collection: 'keep', source: await file('keep.json', '{"_id": 5, "n": 7}'), clearFirst: true })
    expect(p.message).toBe('Imported into runs.keep: 1 inserted')
    expect(logOf(p)).toContain('Deleted 2 documents of runs.keep; its indexes and settings stay')
    expect(await coll('keep').find().toArray()).toEqual([{ _id: 5, n: 7 }])
    expect(await transfers.importTargetInfo(connId, DB, 'keep')).toMatchObject({ indexes: ['by_n'], options: ['validation rules'] })
  })

  it('a full drop names what is lost', async () => {
    await setup('gone')
    const p = await imp({ collection: 'gone', source: await file('gone.json', '{"_id": 5, "n": 7}'), dropFirst: true })
    expect(logOf(p)).toMatch(/Dropped runs\.gone with 2 documents\nLost with runs\.gone: validation rules\nLost index of runs\.gone: \{"key":\{"n":1\},"name":"by_n","unique":true\}/)
    expect(await transfers.importTargetInfo(connId, DB, 'gone')).toMatchObject({ indexes: [], options: [] })
  })

  it('a file that cannot be read costs no data', async () => {
    await setup('safe')
    const bad: [string, Partial<ImportRequest>][] = [
      ['missing', { source: join(dir, 'nope.json') }],
      ['broken', { source: await file('broken.json', '[{"_id": 1, "n": ') }],
      ['not JSON', { source: await file('text.json', 'hello world') }],
      ['only bad documents', { source: await file('foo.json', '{"a": Foo()}') }],
      ['empty', { source: await file('empty.json', '') }],
      ['empty list', { source: await file('list.json', '[]') }],
      ['header only', { source: await file('head.csv', 'a,b\n'), format: 'csv' }],
      ['not a workbook', { source: await file('x.xlsx', 'nope'), format: 'xlsx' }],
      ['not BSON', { source: await file('x.bson', 'this is text'), format: 'bson' }]
    ]
    for (const [what, r] of bad) {
      for (const how of [{ clearFirst: true }, { dropFirst: true }]) {
        const p = await imp({ collection: 'safe', ...r, ...how })
        expect(p.state, what).toBe('error')
        expect(p.error, what).toMatch(/nothing was changed/)
        expect(await coll('safe').countDocuments(), what).toBe(2)
      }
    }
    // One bad file among several stops everything before the first write.
    const p = await imp({ files: [{ source: await file('ok.json', '{"n": 9}'), collection: 'safe' }, { source: join(dir, 'nope.json'), collection: 'other' }], clearFirst: true })
    expect(p.error).toMatch(/nope\.json cannot be imported/)
    expect(await coll('safe').countDocuments()).toBe(2)
  })
})

describe('import modes', () => {
  const src = '{"_id": 1, "u": 10}\n{"_id": 2, "u": 1}\n{"_id": 3, "u": 30}\n'
  const setup = async (name: string): Promise<string> => {
    await coll(name).createIndex({ u: 1 }, { unique: true })
    await coll(name).insertOne({ _id: 1 as never, u: 1 })
    return file(`${name}.json`, src)
  }
  const left = async (name: string): Promise<unknown[]> => (await coll(name).find().sort({ _id: 1 }).toArray()).map((d) => [d._id, d.u])

  it('insert counts every clash as a failure and names the document', async () => {
    const p = await imp({ collection: 'm_insert', source: await setup('m_insert') })
    expect(p.message).toBe('Imported into runs.m_insert: 1 inserted, 2 failed')
    expect(p.problems).toBe(2)
    expect(logOf(p)).toMatch(/Document #1 \(_id 1\): E11000/)
    expect(await left('m_insert')).toEqual([[1, 1], [3, 30]])
  })

  it('skip leaves existing _ids alone; a clash on another index is a failure', async () => {
    for (const stopOnError of [false, true]) {
      const name = `m_skip_${stopOnError}`
      const p = await imp({ collection: name, source: await setup(name), mode: 'skip', stopOnError })
      if (stopOnError) {
        expect(p.state).toBe('error')
        expect(p.error).toMatch(/Document #2 \(_id 2\).*E11000/)
        expect(await left(name)).toEqual([[1, 1]])
      } else {
        expect(p.message).toBe('Imported into runs.m_skip_false: 1 inserted, 1 skipped (their _id exists), 1 failed')
        expect(p.problems).toBe(1)
        expect(await left(name)).toEqual([[1, 1], [3, 30]])
      }
    }
  })

  it('upsert replaces by _id; a clash on another index is a failure', async () => {
    const p = await imp({ collection: 'm_up', source: await setup('m_up'), mode: 'upsert', stopOnError: true })
    expect(p.message).toBe('Imported into runs.m_up: 2 inserted, 1 replaced')
    expect(await left('m_up')).toEqual([[1, 10], [2, 1], [3, 30]])
  })

  it('new _ids insert everything', async () => {
    await coll('m_new').insertOne({ _id: 1 as never, u: 1 })
    const p = await imp({ collection: 'm_new', source: await file('m_new.json', src), mode: 'newId' })
    expect(p.message).toBe('Imported into runs.m_new: 3 inserted')
    const docs = await coll('m_new').find({ _id: { $type: 'objectId' } } as never).sort({ u: 1 }).toArray()
    expect(docs.map((d) => [d._id._bsontype, Object.keys(d)])).toEqual(Array(3).fill(['ObjectId', ['_id', 'u']]))
  })

  it('abort stops at the first clash, and only at a clash', async () => {
    await client.db(DB).createCollection('m_abort', { validator: { u: { $lt: 100 } } })
    await coll('m_abort').insertOne({ _id: 3 as never, u: 1 })
    const p = await imp({ collection: 'm_abort', mode: 'abort', source: await file('m_abort.json', '{"_id":1,"u":5}\n{"_id":2,"u":500}\n{"_id":3,"u":6}\n{"_id":4,"u":7}\n') })
    expect(p.state).toBe('error')
    expect(p.error).toMatch(/Stopped on error: Document #3 \(_id 3\)/)
    expect(logOf(p)).toMatch(/Document #2 \(_id 2\): refused by the validation rules/)
    expect(await left('m_abort')).toEqual([[1, 5], [3, 1]])
  })

  it('names documents a validator refuses, and can write them on request', async () => {
    await client.db(DB).createCollection('m_val', { validator: { $jsonSchema: { required: ['name'] } } })
    const source = await file('m_val.json', '{"_id": 1, "name": "a"}\n{"_id": {"k": 2}}\n')
    const p = await imp({ collection: 'm_val', source })
    expect(p.message).toBe('Imported into runs.m_val: 1 inserted, 1 failed')
    expect(logOf(p)).toMatch(/Document #2 \(_id \{"k":2\}\): refused by the validation rules of the collection: .*required.*name/)
    const all = await imp({ collection: 'm_val', source, bypassValidation: true, mode: 'skip' })
    expect(all.message).toBe('Imported into runs.m_val: 1 inserted, 1 skipped (their _id exists)')
  })

  it('counts positions across batches and reports documents that are too large', async () => {
    const lines = Array.from({ length: 2500 }, (_, i) => `{"_id": ${i === 2400 ? 0 : i}}`)
    const p = await imp({ collection: 'm_pos', source: await file('m_pos.json', lines.join('\n')) })
    expect(logOf(p)).toMatch(/Document #2401 \(_id 0\)/)
    const big = await imp({ collection: 'm_big', source: await file('m_big.json', `{"_id": 1, "t": "${'x'.repeat(17 * 1024 * 1024)}"}\n{"_id": 2}`) })
    expect(big.message).toBe('Imported into runs.m_big: 1 inserted, 1 failed')
    expect(logOf(big)).toMatch(/Document #1 \(_id 1\) has 17\.0 MB/)
  })

  it('a user without write rights gets an error, not a silent zero', async () => {
    const admin = client.db('admin')
    await admin.command({ configureFailPoint: 'failCommand', mode: 'alwaysOn', data: { failCommands: ['insert'], errorCode: 13 } })
    try {
      const p = await imp({ collection: 'm_auth', source: await file('m_auth.json', '{"_id": 1}') })
      expect(p.state).toBe('error')
    } finally {
      await admin.command({ configureFailPoint: 'failCommand', mode: 'off' })
    }
  })
})

describe('export sources', () => {
  it('exports the result of an aggregation, on a collection or the database', async () => {
    await coll('agg').insertMany([{ k: 'a', n: 1 }, { k: 'a', n: 2 }, { k: 'b', n: 3 }])
    const target = join(dir, 'agg.csv')
    const p = await exp({ collections: ['agg'], format: 'csv', target, pipeline: { stages: [{ $group: { _id: '$k', sum: { $sum: '$n' } } }, { $sort: { _id: 1 } }] } })
    expect(p.message).toBe('Exported 2 documents')
    expect(await read(target)).toBe('_id,sum\na,3\nb,3\n')
    // The index hint goes to the server, which knows no such index.
    const hinted = await exp({ collections: ['agg'], format: 'csv', target: join(dir, 'hinted.csv'), pipeline: { stages: [{ $match: {} }], hint: 'missing_1' } })
    expect(hinted.state).toBe('error')
    const db = await exp({ collections: [''], target: join(dir, 'aggdb.json'), pipeline: { stages: [{ $documents: [{ x: 1 }] }] } })
    expect(db.message, db.error).toBe('Exported 1 document')
    expect(() => transfers.startExport({ connId, db: DB, collections: ['agg'], format: 'json', target, pipeline: { stages: [{ $out: 'x' }] } })).toThrow(/writes to a collection/)
    expect(() => transfers.startExport({ connId, db: DB, collections: ['agg'], format: 'bson-folder', target, pipeline: { stages: [] } })).toThrow(/mongodump cannot/)
  })

  it('exports several databases in one job, one folder each', async () => {
    await coll('a', 'multi1').insertOne({ x: 1 })
    await coll('a', 'multi2').insertOne({ x: 2 })
    await coll('b', 'multi2').insertOne({ x: 3 })
    await client.db('multi2').createCollection('v', { viewOn: 'a', pipeline: [] })
    const target = join(dir, 'multi')
    const p = await exp({ db: 'multi1', collections: ['a'], moreDatabases: ['multi2'], target })
    expect(p.message, p.error).toBe('Exported 3 documents')
    expect(p.files?.map((f) => f.slice(target.length + 1).replaceAll('\\', '/')).sort()).toEqual(['multi1/a.json', 'multi2/a.json', 'multi2/b.json'])
    expect(logOf(p)).toMatch(/views of multi2 are not exported: v/)
  })

  it('reports fields that appear after the sampled documents, and can look through all of them', async () => {
    await coll('late').insertMany([...Array.from({ length: 1000 }, (_, i) => ({ _id: i as never, a: 1 })), { _id: 1000 as never, a: 1, zz: 9 }, { _id: 1001 as never, a: { b: 2 } }])
    const target = join(dir, 'late.csv')
    const p = await exp({ collections: ['late'], format: 'csv', target })
    expect(logOf(p)).toMatch(/2 fields not in the file.*: zz, a\.b/)
    expect(p.problems).toBe(2)
    const all = await exp({ collections: ['late'], format: 'csv', target, csv: { fields: [], delimiter: ',', header: true, allFields: true } })
    expect(all.problems).toBeUndefined()
    const lines = (await read(target)).split('\n')
    expect(lines[0]).toBe('_id,a,zz,a.b')
    expect(lines.slice(1001, 1003)).toEqual(['1000,1,9,', '1001,,,2'])
  })
})

describe('file names', () => {
  it('writes under a temporary name and leaves nothing behind when it fails', async () => {
    const folder = join(dir, 'partial')
    await fs.mkdir(folder)
    await coll('part').insertMany(Array.from({ length: 5 }, (_, i) => ({ i })))
    await fs.writeFile(join(folder, 'part.json'), 'old')
    const p = await exp({ collections: ['part'], target: join(folder, 'part.json'), query: { filter: { $bad: 1 } } })
    expect(p.state).toBe('error')
    expect(await fs.readdir(folder)).toEqual(['part.json'])
    expect(await read(join(folder, 'part.json'))).toBe('old')
  })

  it('overwrites (old tasks), numbers, or refuses', async () => {
    await coll('names').insertOne({ _id: 1 as never })
    const target = join(dir, 'names.json')
    const run = (ifExists?: ExportRequest['ifExists']): Promise<JobProgress> => exp({ collections: ['names'], target, ifExists })
    expect((await run()).files).toEqual([target])
    expect((await run()).files).toEqual([target])
    expect((await run('number')).files).toEqual([join(dir, 'names (2).json')])
    expect((await run('number')).files).toEqual([join(dir, 'names (3).json')])
    expect((await run('fail')).error).toMatch(/already exists/)
  })

  it('fills in placeholders and shows the names before', async () => {
    const req: ExportRequest = { connId, db: DB, collections: ['names'], format: 'json', target: join(dir, '{connection}-{database}-{collection}-{date}-{counter}.json') }
    const [preview] = await transfers.previewExportTarget(req)
    expect(preview.exists).toBe(false)
    expect(preview.path.slice(dir.length + 1)).toMatch(/^My_ server-runs-names-\d{4}-\d\d-\d\d-1\.json$/)
    expect((await exp(req)).files).toEqual([preview.path])
    expect((await transfers.previewExportTarget(req))[0].path).toMatch(/-2\.json$/)
  })

  it('collections whose names differ only in characters a file cannot have get files of their own', async () => {
    await coll('q?1').insertOne({ x: 1 })
    await coll('q*1').insertOne({ x: 2 })
    await coll('Case').insertOne({ x: 3 })
    await coll('case').insertOne({ x: 4 })
    await coll('nul').insertOne({ x: 5 })
    const p = await exp({ collections: ['q?1', 'q*1', 'Case', 'case', 'nul'], target: join(dir, 'clash') })
    expect(p.message, p.error).toBe('Exported 5 documents')
    expect((await fs.readdir(join(dir, 'clash'))).sort()).toEqual(['Case.json', '_nul.json', 'case (2).json', 'q_1 (2).json', 'q_1.json'].sort())
  })

  it('saves under another name when the file is open elsewhere', async () => {
    const lines: string[] = []
    const o = new OutputFiles('overwrite', (l) => lines.push(l))
    const path = join(dir, 'locked')
    // A folder that is not empty refuses to be replaced like a file another program holds open.
    await fs.mkdir(path)
    await fs.writeFile(join(path, 'x'), '')
    const f = await o.open(await o.claim(path))
    await fs.writeFile(f.temp, 'data')
    const got = await o.commit(f).catch((e: NodeJS.ErrnoException) => e.code)
    if (process.platform === 'win32') {
      expect(got).toBe(`${path} (2)`)
      expect(lines[0]).toMatch(/could not be replaced/)
    }
  })
})

describe('incremental export', () => {
  it('exports only what is new, remembers the position after success, and can start again', async () => {
    const day = (d: number): Date => new Date(Date.UTC(2026, 0, d))
    await coll('inc').insertMany([{ _id: 1 as never, at: day(1) }, { _id: 2 as never, at: day(2) }, { _id: 3 as never, at: 'x' }, { _id: 4 as never }])
    const req: Partial<ExportRequest> = { collections: ['inc'], target: join(dir, 'inc.json'), incremental: { field: 'at' }, json: { flavor: 'relaxed', layout: 'lines', pretty: false } }
    expect(() => transfers.startExport({ connId, db: DB, format: 'json', ...req } as ExportRequest)).toThrow(/save it as a task/)

    const first = await exp(req, 't1')
    // The highest value decides the type: texts sort before dates.
    expect(first.message, first.error).toBe('Exported 2 documents')
    expect(first.problems).toBe(2)
    expect(logOf(first)).toMatch(/2 documents have no date in "at"/)
    expect(transfers.exportMarks('t1')).toMatchObject([{ ns: 'runs.inc', field: 'at', value: "ISODate('2026-01-02T00:00:00.000Z')" }])

    const none = await exp(req, 't1')
    expect(none.message).toMatch(/Nothing new/)
    expect(none.files).toBeUndefined()

    await coll('inc').insertMany([{ _id: 5 as never, at: day(3) }, { _id: 6 as never, at: day(1) }])
    // A failed run does not move the position.
    const failed = await exp({ ...req, target: join(dir, 'inc.json', 'sub', 'x.json') }, 't1')
    expect(failed.state).toBe('error')
    const second = await exp(req, 't1')
    expect(second.files).toEqual([join(dir, 'inc (2).json')])
    expect(await read(join(dir, 'inc (2).json'))).toBe('{"_id":5,"at":{"$date":"2026-01-03T00:00:00Z"}}\n')

    // Another task, or another filter, has a position of its own.
    expect((await exp({ ...req, query: { filter: { _id: { $lt: 3 } } } }, 't1')).message).toBe('Exported 2 documents')
    await transfers.resetExportMarks('t1')
    expect(transfers.exportMarks('t1')).toEqual([])
    expect((await exp(req, 't1')).message).toBe('Exported 4 documents')
  })

  it('goes by _id by default and can hold back the newest documents', async () => {
    const id = (minutesAgo: number): ObjectId => ObjectId.createFromTime(Math.floor(Date.now() / 1000) - minutesAgo * 60)
    await coll('hold').insertMany([{ _id: id(60) }, { _id: id(30) }, { _id: id(1) }])
    const req: Partial<ExportRequest> = { collections: ['hold'], target: join(dir, 'hold.json'), incremental: { field: '_id', holdBackMinutes: 10 } }
    expect((await exp(req, 't2')).message).toBe('Exported 2 documents')
    expect((await exp({ ...req, incremental: { field: '_id' } }, 't2')).message).toBe('Exported 1 document')
  })

  it('refuses fields without a useful order', async () => {
    await coll('inc_arr').insertOne({ tags: ['a', 'b'] })
    const p = await exp({ collections: ['inc_arr'], target: join(dir, 'inc_arr.json'), incremental: { field: 'tags' } }, 't3')
    expect(p.error).toMatch(/holds lists/)
  })
})

describe('long reads', () => {
  const N = 2000
  const failGetMore = (times: number, data: Doc = { closeConnection: true }): Promise<unknown> => client.db('admin').command({ configureFailPoint: 'failCommand', mode: { times }, data: { failCommands: ['getMore'], ...data } })
  const ids = async (spec: ReadSpec, log: string[] = [], retryDelays = [1, 1, 1]): Promise<number[]> => {
    const out: number[] = []
    for await (const b of readRaw(client, DB, 'long', spec, { signal: new AbortController().signal, log: (l) => log.push(l), retryDelays })) out.push(b.readInt32LE(b.indexOf('\x10_id\0', 0, 'latin1') + 5))
    return out
  }
  beforeAll(async () => {
    await coll('long').insertMany(Array.from({ length: N }, (_, i) => ({ _id: new Int32(i) as never, p: 'x'.repeat(10) })))
  })

  it('goes on after a broken connection when the order allows it', async () => {
    const up = Array.from({ length: N }, (_, i) => i)
    for (const [spec, want] of [
      [{ sort: { _id: 1 } }, up],
      [{ sort: { _id: -1 } }, [...up].reverse()],
      [{ sort: { _id: 1 }, limit: 500 }, up.slice(0, 500)],
      [{ sort: { _id: 1 }, filter: { _id: { $gte: 700 } } }, up.slice(700)]
    ] as [ReadSpec, number[]][]) {
      await failGetMore(2)
      const log: string[] = []
      expect(await ids(spec, log)).toEqual(want)
      expect(log[0]).toMatch(/going on after document 101/)
    }
  })

  it('goes on after a lost cursor', async () => {
    await failGetMore(1, { errorCode: 43 })
    expect(await ids({ sort: { _id: 1 } })).toHaveLength(N)
  })

  it('fails clearly when it cannot go on', async () => {
    await failGetMore(1)
    await expect(ids({})).rejects.toThrow(/broke after 101 documents and the export cannot go on.*Reading in _id order/)
    await failGetMore(1)
    await expect(ids({ sort: { p: 1 } })).rejects.toThrow(/cannot go on in the middle/)
    await client.db('admin').command({ configureFailPoint: 'failCommand', mode: 'alwaysOn', data: { failCommands: ['find', 'getMore'], closeConnection: true } })
    await expect(ids({ sort: { _id: 1 } })).rejects.toThrow(/could not be restored after 3 attempts/)
    await client.db('admin').command({ configureFailPoint: 'failCommand', mode: 'off' })
  })

  it('does without noCursorTimeout where it is refused', async () => {
    await client.db('admin').command({ configureFailPoint: 'failCommand', mode: { times: 1 }, data: { failCommands: ['find'], errorCode: 8000 } })
    // The fail point has a text of its own, so this only checks that other errors are not swallowed.
    await expect(ids({ sort: { _id: 1 } })).rejects.toThrow()
  })

  it('an export with "in _id order" survives a break', async () => {
    await failGetMore(1)
    const p = await exp({ collections: ['long'], target: join(dir, 'long.json'), resume: true })
    expect(p.message, p.error).toBe('Exported 2,000 documents')
    expect(logOf(p)).toMatch(/Connection problem/)
    expect((await read(join(dir, 'long.json'))).split('\n').length).toBe(N + 1)
  })
})

describe('several files and the clipboard', () => {
  it('imports each file into its collection, or all into one', async () => {
    const a = await file('fa.csv', 'x\n1\n')
    const b = await file('fb.csv', 'x\n2\n3\n')
    const p = await imp({ format: 'csv', files: [{ source: a, collection: 'fa' }, { source: b, collection: 'fb' }] })
    expect(p.message, p.error).toBe('Imported into runs from 2 files: 3 inserted')
    expect([await coll('fa').countDocuments(), await coll('fb').countDocuments()]).toEqual([1, 2])
    const one = await imp({ format: 'csv', files: [{ source: a, collection: 'fa' }, { source: b, collection: 'fa' }], clearFirst: true })
    expect(one.state).toBe('done')
    expect(await coll('fa').countDocuments()).toBe(3)
  })

  it('a file damaged further on does not stop the others, and the job says so', async () => {
    const bad = await file('late-bad.json', `${'{"a": 1}\n'.repeat(200)}{"a": `)
    const good = await file('good.json', '{"b": 1}')
    const p = await imp({ files: [{ source: bad, collection: 'fbad' }, { source: good, collection: 'fgood' }] })
    expect(p.state).toBe('error')
    expect(p.error).toBe('1 of 2 files not imported completely: late-bad.json')
    expect(await coll('fbad').countDocuments()).toBe(200)
    expect(await coll('fgood').countDocuments()).toBe(1)
  })

  it('takes JSON, CSV and ranges copied from Excel from the clipboard', async () => {
    expect(await transfers.clipboardFile('  \n')).toBeNull()
    expect(await transfers.clipboardFile('[{"a": 1}]')).toMatchObject({ format: 'json' })
    expect(await transfers.clipboardFile('{a: ObjectId()}')).toMatchObject({ format: 'json' })
    expect(await transfers.clipboardFile('a;b\n1;2\n')).toMatchObject({ format: 'csv', delimiter: ';' })
    const f = (await transfers.clipboardFile('Name\tNote\r\nIvan\t"two\nlines"\r\nMaria\t\r\n'))!
    expect(f).toMatchObject({ format: 'csv', delimiter: '\t' })
    const p = await imp({ format: 'csv', source: f.path, collection: 'clip', csv: { delimiter: f.delimiter, columnTypes: {} } })
    expect(p.title).toBe('Import clipboard → runs.clip')
    expect((await coll('clip').find({}, { projection: { _id: 0 } }).toArray())).toEqual([{ Name: 'Ivan', Note: 'two\nlines' }, { Name: 'Maria' }])
    await expect(fs.access(f.path)).rejects.toThrow()
  })
})

describe.skipIf(!toolsFound)('mongodump / mongorestore options', () => {
  it('dumps to a temporary folder first and restores with the chosen options', async () => {
    await client.db('d1').command({ createUser: 'dumped', pwd: 'x', roles: [] })
    await client.db('d1').createCollection('a', { validator: { n: { $gte: 0 } } })
    await coll('a', 'd1').createIndex({ n: 1 })
    await coll('a', 'd1').insertMany(Array.from({ length: 20 }, (_, n) => ({ _id: n as never, n })))
    await coll('b', 'd1').insertOne({ x: new Double(1) })
    const target = join(dir, 'dump')
    const p = await exp({ db: 'd1', collections: ['a', 'b'], format: 'bson-folder', target, bson: { gzip: false, usersAndRoles: true, parallel: 1 } })
    expect(p.state, p.error).toBe('done')
    expect(await fs.readdir(target)).toEqual(['d1'])
    expect(await transfers.preview('bson-folder', target)).toMatchObject({ namespaces: ['d1.a', 'd1.b'], hasUsers: true, hasOplog: false })

    // Numbered instead of mixing two dumps.
    const again = await exp({ db: 'd1', collections: ['a'], format: 'bson-folder', target, ifExists: 'number' })
    expect(again.files, again.error).toEqual([`${target} (2)`])
    const mixed = await exp({ db: 'd1', collections: ['b'], format: 'bson-folder', target })
    expect(logOf(mixed)).toMatch(/still holds .* files? of an earlier dump.*a\.bson/)

    const plain = await imp({ db: 'd2', collection: '', format: 'bson-folder', source: target, bson: { gzip: false, noIndexes: true, noOptions: true, keepOrder: true } })
    expect(plain.state, `${plain.error}\n${logOf(plain)}`).toBe('done')
    expect(await transfers.importTargetInfo(connId, 'd2', 'a')).toMatchObject({ documents: 20, indexes: [], options: [] })

    // Delete the documents, keep the collection.
    await coll('a', 'd2').insertOne({ _id: 'old' as never })
    await coll('a', 'd2').createIndex({ own: 1 })
    const cleared = await imp({ db: 'd2', collection: '', format: 'bson-folder', source: target, clearFirst: true, bson: { gzip: false, parallel: 2 }, bypassValidation: true })
    expect(cleared.state, cleared.error).toBe('done')
    expect(await coll('a', 'd2').countDocuments()).toBe(20)
    expect((await transfers.importTargetInfo(connId, 'd2', 'a')).indexes).toContain('own_1')

    await client.db('d1').command({ dropUser: 'dumped' })
    const users = await imp({ db: 'd1', collection: '', format: 'bson-folder', source: target, dropFirst: true, bson: { gzip: false, usersAndRoles: true } })
    expect(users.state, `${users.error}\n${logOf(users)}`).toBe('done')
    expect((await client.db('d1').command({ usersInfo: 'dumped' })).users).toHaveLength(1)

    const uuid = await imp({ db: 'd1', collection: '', format: 'bson-folder', source: target, dropFirst: true, bson: { gzip: false, preserveUUID: true } })
    expect(uuid.state, `${uuid.error}\n${logOf(uuid)}`).toBe('done')
    expect(() => transfers.startImport({ connId, db: 'd1', collection: '', format: 'bson-folder', source: target, mode: 'insert', dropFirst: false, stopOnError: false, bson: { gzip: false, preserveUUID: true } })).toThrow(/dropped first/)
  }, 60_000)

  it('dumps several databases, and the whole server with the oplog', async () => {
    const archives = await exp({ db: 'multi1', collections: ['a'], moreDatabases: ['multi2'], format: 'bson-archive', target: join(dir, 'arch'), bson: { gzip: true } })
    expect(archives.state, archives.error).toBe('done')
    expect((await fs.readdir(join(dir, 'arch'))).sort()).toEqual(['multi1.archive.gz', 'multi2.archive.gz'])

    const target = join(dir, 'whole')
    const p = await exp({ collections: [], format: 'bson-folder', target, bson: { gzip: false, wholeServer: true, oplog: true } })
    expect(p.state, p.error).toBe('done')
    const seen = await transfers.preview('bson-folder', target)
    expect(seen.hasOplog).toBe(true)
    expect(seen.namespaces).toContain('multi2.b')
    const back = await imp({ db: '', collection: '', format: 'bson-folder', source: target, bson: { gzip: false, oplogReplay: true } })
    expect(back.state, `${back.error}\n${logOf(back)}`).toBe('done')
  }, 60_000)
})
