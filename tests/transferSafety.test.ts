import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import type { MongoClient } from 'mongodb'
import { Decimal128, Double, Int32, Long } from 'bson'
import type { ExportRequest, ImportRequest, JobProgress } from '@shared/api'
import { newConnectionConfig } from '@shared/connection'
import { ChangeRecorders } from '../src/main/changes/recorder'
import { ConnectionManager } from '../src/main/mongo/manager'
import { DEFAULT_SETTINGS } from '../src/main/store'
import { locateTools } from '../src/main/transfer/bsonTools'
import { idKey } from '../src/main/transfer/idKey'
import { Transfers } from '../src/main/transfer/jobs'
import { ExportMarks } from '../src/main/transfer/marks'

/** Nothing may be deleted or replaced before it is certain that the new data can take its place. */

const TOOLS_PATH = process.env.MONGO_TOOLS_PATH ?? ''
const toolsFound = !!(await locateTools(TOOLS_PATH, join(tmpdir(), 'shardwise-no-tools')))

let server: MongoMemoryReplSet
let client: MongoClient
let mgr: ConnectionManager
let transfers: Transfers
let connId: string
let dir: string
const DB = 'safety'
const finals = new Map<string, JobProgress>()
const waiters = new Map<string, (p: JobProgress) => void>()
let onProgress: ((p: JobProgress) => void) | null = null
/** Called when a restore starts to check its dump: a small one is checked before its first progress message is sent. */
const check = vi.hoisted(() => ({ started: null as (() => void) | null }))
vi.mock('../src/main/transfer/dumpCheck', async (original) => {
  const real = await original<typeof import('../src/main/transfer/dumpCheck')>()
  return {
    ...real,
    checkDump: (o: Parameters<typeof real.checkDump>[0]) => {
      check.started?.()
      return real.checkDump(o)
    }
  }
})

const wait = (id: string): Promise<JobProgress> => new Promise((res) => (finals.has(id) ? res(finals.get(id)!) : waiters.set(id, res)))
const exp = (r: Partial<ExportRequest>, taskId?: string): Promise<JobProgress> => wait(transfers.startExport({ connId, db: DB, collections: ['c'], format: 'json', target: '', ...r }, taskId))
const imp = (r: Partial<ImportRequest>): Promise<JobProgress> => wait(transfers.startImport({ connId, db: DB, collection: 'x', format: 'json', source: '', mode: 'insert', dropFirst: false, stopOnError: false, ...r }))
const logOf = (p: JobProgress): string => (p.log ?? []).join('\n')
const file = async (name: string, text: string | Buffer): Promise<string> => {
  const p = join(dir, name)
  await fs.writeFile(p, text)
  return p
}
const coll = (name: string, db = DB): ReturnType<ReturnType<MongoClient['db']>['collection']> => client.db(db).collection(name)
const numbers = (n: number, from = 0): { _id: never; n: number }[] => Array.from({ length: n }, (_, i) => ({ _id: (from + i) as never, n: i }))
const REPLACE: [string, Partial<ImportRequest>][] = [
  ['Delete them', { clearFirst: true }],
  ['Drop', { dropFirst: true }]
]

beforeAll(async () => {
  server = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
  dir = await fs.mkdtemp(join(tmpdir(), 'shardwise-safety-'))
  mgr = new ConnectionManager()
  connId = (await mgr.connect({ ...newConnectionConfig(), name: 'safety', mode: 'uri', uri: server.getUri() })).connId
  client = mgr.get(connId)
  transfers = new Transfers(mgr, { getSettings: async () => ({ ...DEFAULT_SETTINGS, toolsPath: TOOLS_PATH }) }, join(dir, 'data'), (p) => {
    onProgress?.(p)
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

describe.skipIf(!toolsFound)('restoring over existing collections', () => {
  const SRC = 'dumped'
  const plain = (): string => join(dir, 'plain')
  const zipped = (): string => join(dir, 'zipped')
  const archive = (): string => join(dir, 'all.archive')
  const restore = (r: Partial<ImportRequest>): Promise<JobProgress> => imp({ db: SRC, collection: '', format: 'bson-folder', ...r })

  beforeAll(async () => {
    await coll('a', SRC).insertMany(numbers(200))
    await coll('b', SRC).insertMany(numbers(20))
    await client.db(SRC).createCollection('empty')
    await client.db(SRC).createCollection('v', { viewOn: 'a', pipeline: [] })
    await client.db(SRC).createCollection('ts', { timeseries: { timeField: 't' } })
    await coll('ts', SRC).insertMany([{ t: new Date(), n: 1 }])
    for (const [target, format, gzip] of [[plain(), 'bson-folder', false], [zipped(), 'bson-folder', true], [archive(), 'bson-archive', false], [`${archive()}.gz`, 'bson-archive', true]] as const) {
      const p = await exp({ db: SRC, collections: ['a', 'b', 'empty', 'v', 'ts'], format, target, bson: { gzip } })
      expect(p.state, logOf(p)).toBe('done')
    }
  }, 60_000)

  /** 200 other documents, to see whether they are still there. */
  beforeEach(async () => {
    for (const c of ['a', 'b']) {
      await coll(c, SRC).deleteMany({})
      await coll(c, SRC).insertMany(numbers(200, 1000))
    }
  })
  const untouched = async (p: JobProgress, what: string): Promise<void> => {
    expect(p.state, `${what}: ${p.message}\n${logOf(p)}`).toBe('error')
    expect(p.error, what).toMatch(/nothing was changed/i)
    for (const c of ['a', 'b']) expect(await coll(c, SRC).countDocuments({ _id: { $gte: 1000 as never } }), what).toBe(200)
  }
  const damaged = async (name: string, change: (b: Buffer) => Buffer, f = 'a.bson'): Promise<string> => {
    const to = join(dir, name)
    await fs.cp(plain(), to, { recursive: true })
    const path = join(to, SRC, f)
    writeFileSync(path, change(readFileSync(path)))
    return to
  }

  it('the preview says whether the dump is compressed', async () => {
    expect((await transfers.preview('bson-folder', plain())).gzip).toBe(false)
    expect((await transfers.preview('bson-folder', zipped())).gzip).toBe(true)
    expect((await transfers.preview('bson-folder', join(zipped(), SRC))).gzip).toBe(true)
    expect((await transfers.preview('bson-archive', archive())).gzip).toBe(false)
    expect((await transfers.preview('bson-archive', `${archive()}.gz`)).gzip).toBe(true)
  })

  it('a gzip option that does not fit is refused, also when nothing would be deleted', async () => {
    for (const [what, how] of [...REPLACE, ['Keep', {}] as [string, Partial<ImportRequest>]]) {
      await untouched(await restore({ source: zipped(), ...how }), `${what}, compressed`)
      await untouched(await restore({ source: plain(), bson: { gzip: true }, ...how }), `${what}, not compressed`)
      await untouched(await restore({ source: `${archive()}.gz`, format: 'bson-archive', ...how }), `${what}, archive compressed`)
      await untouched(await restore({ source: archive(), format: 'bson-archive', bson: { gzip: true }, ...how }), `${what}, archive not compressed`)
    }
  }, 60_000)

  it('options the tool cannot do are refused first', async () => {
    await untouched(await restore({ source: plain(), db: 'other', bson: { gzip: false, usersAndRoles: true }, clearFirst: true }), 'users into another database')
    await coll('a', 'other').insertMany(numbers(5))
    const p = await restore({ source: archive(), format: 'bson-archive', db: 'other', bson: { gzip: false, usersAndRoles: true }, clearFirst: true })
    await untouched(p, 'users into another database, archive')
    expect(await coll('a', 'other').countDocuments()).toBe(5)
    await untouched(await restore({ source: plain(), bson: { gzip: false, nsInclude: ['dumped.nothing'] }, clearFirst: true }), 'no such collection')
    // The tool makes time-series collections only anew.
    await untouched(await restore({ source: plain(), clearFirst: true }), 'time series')
    expect(await coll('ts', SRC).countDocuments()).toBe(1)
  })

  it('a damaged dump costs no data', async () => {
    const b = readFileSync(archive())
    const flipped = Buffer.from(b)
    flipped.writeInt32LE(3, b.length - 60)
    const cases: [string, Partial<ImportRequest>][] = [
      ['cut off', { source: await damaged('cut', (x) => x.subarray(0, x.length - 10)) }],
      ['wrong bytes', { source: await damaged('bytes', (x) => Buffer.concat([x.subarray(0, 330), Buffer.from('garbage garbage garbage'), x.subarray(330)])) }],
      ['wrong type', { source: await damaged('type', (x) => ((x[x.length - 9] = 0x55), x[x.length - 8] = 0x55, x[4] = 0x7a, x)) }],
      ['options', { source: await damaged('options', (x) => x.subarray(0, x.length - 5), 'b.metadata.json') }],
      ['archive cut off', { source: await file('cut.archive', b.subarray(0, b.length - 30)), format: 'bson-archive' }],
      ['archive cut off between blocks', { source: await file('half.archive', b.subarray(0, 4000)), format: 'bson-archive' }],
      ['not an archive', { source: await file('text.archive', 'this is some text, not an archive'), format: 'bson-archive' }]
    ]
    for (const [what, r] of cases) for (const [name, how] of REPLACE) await untouched(await restore({ ...r, ...how }), `${what}, ${name}`)
  }, 60_000)

  it('replaces the documents when all is well', async () => {
    for (const [what, how] of REPLACE) {
      for (const r of [{ source: plain() }, { source: zipped(), bson: { gzip: true } }, { source: archive(), format: 'bson-archive' as const }, { source: `${archive()}.gz`, format: 'bson-archive' as const, bson: { gzip: true } }]) {
        const p = await restore({ ...r, ...how, ...(how.clearFirst ? { bson: { gzip: !!r.bson?.gzip, nsInclude: ['dumped.a', 'dumped.b', 'dumped.empty'] } } : {}) })
        expect(p.state, `${what} ${r.source}\n${p.error}\n${logOf(p)}`).toBe('done')
        expect(p.problems ?? 0, `${what} ${r.source}\n${logOf(p)}`).toBe(0)
        expect(await coll('a', SRC).countDocuments()).toBe(200)
        expect(await coll('a', SRC).countDocuments({ _id: { $gte: 1000 as never } })).toBe(0)
        expect(await coll('b', SRC).countDocuments()).toBe(20)
        expect(await coll('ts', SRC).countDocuments()).toBe(1)
      }
    }
  }, 120_000)

  it('leaves collections alone that are not chosen, or that are a view in the dump', async () => {
    let p = await restore({ source: plain(), clearFirst: true, bson: { gzip: false, nsInclude: ['dumped.b'] } })
    expect(p.state, p.error).toBe('done')
    expect(await coll('a', SRC).countDocuments()).toBe(200)
    expect(await coll('b', SRC).countDocuments()).toBe(20)
    await coll('v', 'second').insertMany(numbers(7))
    p = await restore({ source: plain(), db: 'second', clearFirst: true })
    expect(p.error).toMatch(/second\.v.*nothing was changed|nothing was changed.*second\.v/i)
    expect(await coll('v', 'second').countDocuments()).toBe(7)
  })

  it('restores one time-series collection, and into new collections', async () => {
    let p = await restore({ source: plain(), dropFirst: true, bson: { gzip: false, nsInclude: ['dumped.ts'] } })
    expect([p.state, p.problems ?? 0, p.done], logOf(p)).toEqual(['done', 0, 1])
    p = await restore({ source: archive(), format: 'bson-archive', db: 'fresh', clearFirst: true })
    expect([p.state, p.problems ?? 0], `${p.error}\n${logOf(p)}`).toEqual(['done', 0])
    expect(await coll('a', 'fresh').countDocuments()).toBe(200)
    expect(await coll('ts', 'fresh').countDocuments()).toBe(1)
  })

  it('collections of the same name from two databases do not drop each other', async () => {
    const both = join(dir, 'both')
    await fs.cp(plain(), both, { recursive: true })
    await fs.cp(join(plain(), SRC), join(both, 'again'), { recursive: true })
    await coll('a', 'one').insertMany(numbers(5))
    const p = await restore({ source: both, db: 'one', dropFirst: true })
    expect(p.error).toMatch(/nothing was changed.*one\.a/i)
    expect(await coll('a', 'one').countDocuments()).toBe(5)
  })

  it('users and the oplog', async () => {
    const whole = join(dir, 'whole')
    expect((await exp({ db: '', collections: [], format: 'bson-folder', target: whole, bson: { gzip: false, wholeServer: true, oplog: true } })).state).toBe('done')
    let p = await restore({ source: whole, db: '', dropFirst: true, bson: { gzip: false, oplogReplay: true } })
    expect([p.state, p.problems ?? 0], `${p.error}\n${logOf(p)}`).toEqual(['done', 0])
    const oplog = join(whole, 'oplog.bson')
    await fs.writeFile(oplog, Buffer.concat([readFileSync(oplog), Buffer.from('rest')]))
    p = await restore({ source: whole, db: '', dropFirst: true, bson: { gzip: false, oplogReplay: true } })
    expect(p.error).toMatch(/nothing was changed.*oplog\.bson/i)
    await client.db(SRC).command({ createUser: 'reader', pwd: 'x', roles: ['read'] })
    const target = join(dir, 'users')
    expect((await exp({ db: SRC, collections: ['a', 'b', 'empty', 'v', 'ts'], format: 'bson-folder', target, bson: { gzip: false, usersAndRoles: true } })).state).toBe('done')
    p = await restore({ source: target, dropFirst: true, bson: { gzip: false, usersAndRoles: true } })
    expect([p.state, p.problems ?? 0], `${p.error}\n${logOf(p)}`).toEqual(['done', 0])
  }, 60_000)

  it('cancelling during the check changes nothing', async () => {
    check.started = () => transfers.cancel([...transfers['jobs'].keys()].at(-1)!)
    const p = await restore({ source: plain(), clearFirst: true })
    check.started = null
    expect(p.state, `${p.error}\n${logOf(p)}`).toBe('cancelled')
    expect(await coll('a', SRC).countDocuments()).toBe(200)
  })
})

describe('importing files over existing documents', () => {
  const lines = (n: number): string => numbers(n).map((d) => JSON.stringify(d)).join('\n')
  const bsonOf = async (n: number): Promise<Buffer> => {
    const { serialize } = await import('bson')
    return Buffer.concat(numbers(n).map((d) => Buffer.from(serialize(d))))
  }
  beforeEach(async () => {
    await coll('x').deleteMany({})
    await coll('x').insertMany(numbers(500, 1000))
  })

  it('a file damaged far behind its beginning costs nothing', async () => {
    const list = JSON.stringify(numbers(300))
    const bson = await bsonOf(300)
    const cases: [string, Partial<ImportRequest>][] = [
      ['list cut off', { source: await file('cut.json', list.slice(0, 2600)) }],
      ['bson cut off', { source: await file('cut.bson', bson.subarray(0, bson.length - 100)), format: 'bson' }]
    ]
    for (const [what, r] of cases) {
      for (const [name, how] of REPLACE) {
        const p = await imp({ ...r, ...how })
        expect(p.state, `${what}, ${name}: ${p.message}`).toBe('error')
        expect(p.error, what).toMatch(/nothing was changed/)
        expect(await coll('x').countDocuments(), what).toBe(500)
      }
    }
  })

  it('"Stop on first error" refuses a file with one bad record; without it the log says how many are left out', async () => {
    const source = await file('one.json', `${lines(150)}\n{"_id": 150, "a": Foo()}\n{"_id": 151}`)
    for (const [name, how] of REPLACE) {
      const p = await imp({ source, stopOnError: true, ...how })
      expect(p.state, name).toBe('error')
      expect(p.error, name).toMatch(/nothing was changed/)
      expect(await coll('x').countDocuments(), name).toBe(500)
    }
    const p = await imp({ source, clearFirst: true })
    expect(p.state).toBe('done')
    expect(logOf(p)).toContain('1 of 152 records in one.json cannot be read')
    expect(p.problems).toBe(1)
    expect(await coll('x').countDocuments()).toBe(151)
  })

  it('an _id that comes twice stops the import before the delete, not after it', async () => {
    const source = await file('twice.json', `${lines(150)}\n{"_id": 3}`)
    for (const r of [{ stopOnError: true }, { mode: 'abort' as const }]) {
      const p = await imp({ source, clearFirst: true, ...r })
      expect(p.error).toMatch(/nothing was changed/)
      expect(await coll('x').countDocuments()).toBe(500)
    }
    expect((await imp({ source, clearFirst: true, mode: 'skip', stopOnError: true })).state).toBe('done')
  })

  it('a view among several targets stops everything first', async () => {
    await client.db(DB).createCollection('view', { viewOn: 'x', pipeline: [] }).catch(() => {})
    const p = await imp({ files: [{ source: await file('v1.json', lines(3)), collection: 'x' }, { source: await file('v2.json', lines(3)), collection: 'view' }], clearFirst: true })
    expect(p.error).toMatch(/view.*nothing was changed|nothing was changed.*view/)
    expect(await coll('x').countDocuments()).toBe(500)
  })

  it('cancelling during the check changes nothing', async () => {
    onProgress = (p) => {
      if (p.state === 'running' && /^Checking/.test(p.message ?? '')) transfers.cancel(p.jobId)
    }
    // Large enough that the check outlasts the interval between two progress messages.
    const p = await imp({ source: await file('many.json', lines(200_000)), dropFirst: true })
    onProgress = null
    expect(p.state).toBe('cancelled')
    expect(await coll('x').countDocuments()).toBe(500)
  })
})

describe('cancelling right before the drop', () => {
  it('leaves the collection alone', async () => {
    await coll('late').deleteMany({})
    await coll('late').insertMany(numbers(40))
    const target = mgr.get(connId)
    const real = target.db.bind(target)
    let jobId = ''
    // The indexes are the last thing read before the drop: the first run counts how often, the second cancels there.
    let reads = 0
    let readsBeforeDrop = 0
    let cancelAt = 0
    const spy = vi.spyOn(mgr, 'get').mockReturnValue(
      new Proxy(target, {
        get(t, k) {
          if (k === 'db')
            return (name: string) =>
              new Proxy(real(name), {
                get(d, q) {
                  if (q === 'collection')
                    return (c: string) =>
                      new Proxy(d.collection(c), {
                        get(x, m) {
                          const v = Reflect.get(x, m, x) as unknown
                          if (m === 'indexes')
                            return async () => {
                              const list = await x.indexes()
                              if (c === 'late' && ++reads === cancelAt) transfers.cancel(jobId)
                              return list
                            }
                          if (m === 'drop' && c === 'late') readsBeforeDrop = reads
                          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(x) : v
                        }
                      })
                  const v = Reflect.get(d, q, d) as unknown
                  return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v
                }
              })
          const v = Reflect.get(t, k, t) as unknown
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v
        }
      })
    )
    onProgress = (p) => (jobId = p.jobId)
    const run = async (): Promise<JobProgress> => imp({ collection: 'late', source: await file('late.json', '{"_id": 1}'), dropFirst: true })
    expect((await run()).state).toBe('done')
    expect(readsBeforeDrop).toBeGreaterThan(0)
    await coll('late').insertMany(numbers(39, 100))
    cancelAt = readsBeforeDrop
    reads = 0
    const p = await run().finally(() => spy.mockRestore())
    onProgress = null
    expect(reads).toBe(cancelAt)
    expect(p.state).toBe('cancelled')
    expect(await coll('late').countDocuments()).toBe(40)
  })
})

describe('exporting what is no longer there', () => {
  it('keeps the old file', async () => {
    await coll('gone').insertMany(numbers(3))
    const target = join(dir, 'gone.json')
    expect((await exp({ collections: ['gone'], target })).state).toBe('done')
    const before = await fs.readFile(target, 'utf8')
    await coll('gone').drop()
    for (const r of [{}, { pipeline: { stages: [{ $match: {} }] } }, { query: { filter: { n: 1 } } }]) {
      const p = await exp({ collections: ['gone'], target, ...r })
      expect(p.state, JSON.stringify(r)).toBe('error')
      expect(p.error).toMatch(/safety\.gone does not exist/)
      expect(await fs.readFile(target, 'utf8')).toBe(before)
    }
  })

  it('writes no file of several when one collection or database is missing', async () => {
    await coll('here').insertMany(numbers(3))
    let p = await exp({ collections: ['here', 'gone'], target: join(dir, 'several') })
    expect(p.error).toMatch(/safety\.gone does not exist/)
    p = await exp({ collections: ['here'], moreDatabases: ['no_such_db'], target: join(dir, 'several') })
    expect(p.error).toMatch(/no_such_db/)
    expect(await fs.readdir(join(dir, 'several')).catch(() => [])).toEqual([])
  })

  it('a collection dropped while it is read does not leave a file that looks complete', async () => {
    await coll('during').insertMany(numbers(400))
    const target = await file('during.json', 'old')
    let dropped = false
    onProgress = (p) => {
      if (p.state !== 'running' || !p.done || dropped) return
      dropped = true
      void coll('during').drop()
    }
    // Slow enough to need a second batch after the drop.
    const p = await exp({ collections: ['during'], target, query: { filter: { $where: 'sleep(3) || true' }, sort: { _id: 1 } } })
    onProgress = null
    expect(dropped).toBe(true)
    expect(p.state, logOf(p)).toBe('error')
    expect(await fs.readFile(target, 'utf8')).toBe('old')
  }, 30_000)

  it('an empty collection is no error', async () => {
    await client.db(DB).createCollection('nothing')
    const p = await exp({ collections: ['nothing'], target: join(dir, 'nothing.json') })
    expect(p.message).toBe('Exported 0 documents')
  })

  it.skipIf(!toolsFound)('the same for dumps', async () => {
    await coll('dump1').insertMany(numbers(3))
    await coll('dump2').insertMany(numbers(3))
    for (const [format, target] of [['bson-archive', join(dir, 'd.archive')], ['bson-folder', join(dir, 'd')]] as const) {
      await coll('dump2').updateOne({ _id: 0 as never }, { $set: { format } }, { upsert: true })
      expect((await exp({ collections: ['dump1', 'dump2'], format, target })).state).toBe('done')
      const at = format === 'bson-archive' ? target : join(target, DB, 'dump1.bson')
      const before = readFileSync(at)
      await coll('dump2').drop()
      for (const collections of [['dump1', 'dump2'], ['dump2']]) {
        const p = await exp({ collections, format, target })
        expect(p.error).toMatch(/safety\.dump2 does not exist/)
      }
      const p = await exp({ collections: [], moreDatabases: ['no_such_db'], format, target })
      expect(p.error).toMatch(/no_such_db/)
      expect(readFileSync(at).equals(before)).toBe(true)
    }
  })
})

describe('_ids', () => {
  const D = (s: string): Decimal128 => Decimal128.fromString(s)

  it('are the same exactly when the server says so', async () => {
    const values: unknown[] = [
      new Double(0.1), D('0.1'), D('0.1000000000000000055511151231257827'), new Int32(5), new Double(5), Long.fromNumber(5), D('5.00'), new Double(0.5), D('0.50'), D('5E-1'), new Double(-0), new Int32(0), D('-0'), D('0E+3'),
      new Double(NaN), D('NaN'), new Double(Infinity), D('Infinity'), D('-Infinity'), new Double(2 ** 53), Long.fromBigInt(2n ** 53n), Long.fromBigInt(2n ** 53n + 1n), D('9007199254740993'), Long.MAX_VALUE, new Double(2 ** 63),
      new Double(1e40), D('1E40'), new Double(5e-324), new Double(-1.5), D('-1.5'), '5', 'a', { a: new Int32(5) }, { a: Long.fromNumber(5) }, { a: Long.fromBigInt(2n ** 53n + 1n) }, { a: new Double(2 ** 53) }, { a: 1, b: 2 }, { b: 2, a: 1 }, { a: [new Int32(5)] }, { a: [new Double(5)] }, null, true, new Date(5), {}
    ]
    const c = coll('ids')
    const seen = new Set<string>()
    for (const v of values) {
      const isNew = await c.insertOne({ _id: v as never }).then(
        () => true,
        () => false
      )
      const key = idKey(v)
      expect(!seen.has(key), `${key}`).toBe(isNew)
      seen.add(key)
    }
  })

  it('neighbouring 64-bit integers are different documents', async () => {
    const [a, b] = [2n ** 60n, 2n ** 60n + 1n]
    await coll('long').insertOne({ _id: Long.fromBigInt(a) as never, v: 'old' })
    const source = await file('long.json', `{"_id": NumberLong("${a}"), "v": "a"}\n{"_id": NumberLong("${b}"), "v": "b"}`)
    const p = await imp({ collection: 'long', source, mode: 'skip', stopOnError: true })
    expect(p.message).toContain('1 inserted, 1 skipped')
  })

  it('Change History keeps the old version of the right document', async () => {
    const records: { before?: unknown; op: string }[] = []
    const recorders = { forConn: () => ({ begin: () => ({ remaining: 1000, cap: 1000, truncated: false, marker: () => {}, add: (e: { before?: unknown; op: string }[]) => void records.push(...e) }) }) } as unknown as ChangeRecorders
    const { runImport } = await import('../src/main/transfer/importRun')
    const { Job } = await import('../src/main/sql/job')
    const [a, b] = [2n ** 60n, 2n ** 60n + 1n]
    await coll('hist').insertMany([{ _id: Long.fromBigInt(a) as never, v: 'old a' }, { _id: Long.fromBigInt(b) as never, v: 'old b' }])
    const source = await file('hist.json', `{"_id": NumberLong("${a}"), "v": "a"}\n{"_id": NumberLong("${b}"), "v": "b"}`)
    await runImport(new Job('h', 'h', () => {}), { connId, db: DB, collection: 'hist', format: 'json', source, mode: 'upsert', dropFirst: false, stopOnError: false }, client, recorders)
    expect(records.map((r) => (r.before as { v: string }).v)).toEqual(['old a', 'old b'])
  })
})

describe('positions of incremental exports', () => {
  const key = (ns: string): Parameters<ExportMarks['save']>[1][number]['key'] => ({ configId: 'c', ns, field: '_id', filter: {} })

  it('two exports that finish together keep both', async () => {
    const m = new ExportMarks(join(dir, 'marks'))
    await Promise.all([m.save('t1', [{ key: key('a.a'), at: { value: 1 } }]), m.save('t2', [{ key: key('b.b'), at: { value: 2 } }])])
    expect([m.list('t1').length, m.list('t2').length]).toEqual([1, 1])
    await Promise.all([m.reset('t1'), m.save('t3', [{ key: key('c.c'), at: { value: 3 } }]), m.save('t2', [{ key: key('d.d'), at: { value: 4 } }])])
    expect([m.list('t1').length, m.list('t2').length, m.list('t3').length]).toEqual([0, 2, 1])
  })
})
