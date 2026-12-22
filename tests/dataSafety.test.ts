import { randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import ExcelJS from 'exceljs'
import { GridFSBucket, MongoClient } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { JobProgress } from '@shared/api'
import { buildUri, newConnectionConfig, parseUri, stripUriPassword } from '@shared/connection'
import type { ConnectionConfig } from '@shared/connection'
import { encodeIpc } from '@shared/ipcCodec'
import { AiService, aiHandlers } from '../src/main/ai'
import { driverUri } from '../src/main/auth/login'
import { exportConnections } from '../src/main/connectionTransfer'
import { GridFs } from '../src/main/gridfs/gridfs'
import { Masking } from '../src/main/masking/masking'
import { ConnectionManager } from '../src/main/mongo/manager'
import { mongoshArgs } from '../src/main/mongosh'
import { RunningJobs } from '../src/main/quitGuard'
import { DEFAULT_SETTINGS, Store } from '../src/main/store'
import { readDefinitions } from '../src/main/tasks/definitions'
import { JobWatcher } from '../src/main/tasks/jobWatcher'
import { TaskService } from '../src/main/tasks/service'
import { Transfers } from '../src/main/transfer/jobs'

let dir: string
beforeAll(async () => void (dir = await fs.mkdtemp(join(tmpdir(), 'shardwise-safety-'))))
afterAll(() => fs.rm(dir, { recursive: true, force: true }).catch(() => {}))

describe('secrets in the options of a connection string', () => {
  const raw = (uri: string): ConnectionConfig => ({ ...newConnectionConfig(), id: 'c1', name: 'raw', mode: 'uri', uri })
  const codec = { encrypt: async (x: string) => Buffer.from(x).toString('base64'), decrypt: async (x: string) => Buffer.from(x, 'base64').toString() }
  const uris = {
    'AWS token': 'mongodb://AKIA@h:27017/?authMechanism=MONGODB-AWS&authSource=$external&authMechanismProperties=AWS_SESSION_TOKEN:SECRETTOKEN',
    'TLS key': 'mongodb://h:27017/?tls=true&tlsCertificateKeyFile=/k.pem&tlsCertificateKeyFilePassword=SECRETKEY',
    proxy: 'mongodb://h:27017/?proxyHost=p&proxyUsername=u&proxyPassword=SECRETPROXY'
  }
  it.each(Object.entries(uris))('%s: not in exports, on a command line or in the settings file', async (_, uri) => {
    const c = raw(uri)
    expect(exportConnections([c], { format: 'shardwise', includePasswords: false })).not.toContain('SECRET')
    expect(exportConnections([c], { format: 'shardwise', includePasswords: true, passphrase: 'x' })).not.toContain('SECRET')
    expect(exportConnections([c], { format: 'uri', includePasswords: false })).not.toContain('SECRET')
    const sh = mongoshArgs(c)
    expect(sh.args.join(' ')).not.toContain('SECRET')
    expect(sh.notes.join(' ')).toMatch(/not passed/)
    const file = Store.path(join(dir, randomUUID()))
    await new Store(file, codec).saveConnection(c)
    expect(await fs.readFile(file, 'utf8')).not.toContain('SECRET')
    expect((await new Store(file, codec).getConnection('c1')).uri).toBe(uri)
  })

  it('the same in "Extra URI options"; the driver still gets them', async () => {
    const c = { ...newConnectionConfig(), id: 'c1', name: 'n' }
    c.options = { ...c.options, extra: 'proxyHost=p&proxyPassword=SECRETPROXY&w=1' }
    expect(exportConnections([c], { format: 'shardwise', includePasswords: false })).not.toContain('SECRET')
    expect(buildUri(c)).toMatch(/proxyHost=p&w=1$/)
    expect(driverUri(c)).toContain('proxyPassword=SECRETPROXY')
    expect(driverUri({ ...c, auth: { mechanism: 'MONGODB-AWS', username: 'AKIA', password: 'SECRETAWS' } })).toMatch(/proxyPassword=SECRETPROXY(?!.*SECRETAWS)/)
    const file = Store.path(join(dir, randomUUID()))
    await new Store(file, codec).saveConnection(c)
    expect(await fs.readFile(file, 'utf8')).not.toContain('SECRET')
    expect((await new Store(file, codec).getConnection('c1')).options.extra).toBe(c.options.extra)
  })

  it('leaves everything else as written', () => {
    for (const u of ['mongodb://h/?replicaSet=a&authMechanismProperties=SERVICE_NAME:x,CANONICALIZE_HOST_NAME:true', 'mongodb://h', 'mongodb://h/db?w=1&'])
      expect(stripUriPassword(u)).toBe(u)
    expect(stripUriPassword('mongodb://u:p@h/?authMechanismProperties=SERVICE_NAME:x,AWS_SESSION_TOKEN:s&w=1')).toBe('mongodb://u@h/?authMechanismProperties=SERVICE_NAME:x&w=1')
    expect(stripUriPassword('mongodb://h/?PROXYPASSWORD=s')).toBe('mongodb://h/')
  })
})

it('settings can be saved again after one failed write', async () => {
  const file = Store.path(await fs.mkdtemp(join(dir, 's-')))
  const s = new Store(file, { encrypt: async (x) => x, decrypt: async (x) => x })
  const conn = (id: string): ConnectionConfig => ({ ...newConnectionConfig(), id, name: id })
  await s.saveConnection(conn('a'))
  // Stands for a file that a virus scanner or a backup holds for a moment.
  await fs.mkdir(`${file}.tmp`)
  await expect(s.saveConnection(conn('b'))).rejects.toThrow()
  await fs.rmdir(`${file}.tmp`)
  await s.saveConnection(conn('c'))
  expect(await fs.readFile(file, 'utf8')).toContain('"c"')
})

it('two tasks with one id in a file become two tasks', () => {
  const task = (name: string, more: object = {}): object => ({ id: 'same', name, kind: 'script', request: { configId: 'x', db: 'd', language: 'js', code: '1', timeoutMS: 1000 }, schedule: { kind: 'none' }, enabled: false, catchUp: 'skip', notify: { success: false, failure: true }, ...more })
  const text = encodeIpc({ format: 'shardwise-tasks', version: 1, connections: [{ id: 'x', name: 'x' }], sqlConnections: [], tasks: [task('a'), task('b'), task('c', { id: 'c', after: 'same' })] })
  const got = readDefinitions(text, { tasks: [0, 1, 2], connections: { x: 'x' }, sqlConnections: {} }, [{ id: 'x', name: 'x' }], [])
  expect(new Set(got.map((t) => t.id)).size).toBe(3)
  expect(got[2].after).toBe(got[0].id)
})

describe('with a server', () => {
  let server: MongoMemoryServer
  let client: MongoClient
  let mgr: ConnectionManager
  let transfers: Transfers
  let masking: Masking
  let gridfs: GridFs
  const watcher = new JobWatcher()
  const feed = (p: JobProgress): void => watcher.feed(p)
  const cfg = (id: string, more: Partial<ConnectionConfig> = {}): ConnectionConfig => ({ ...parseUri(server.getUri()), id, name: id, ...more })
  const db = (): ReturnType<MongoClient['db']> => client.db('d')

  beforeAll(async () => {
    server = await MongoMemoryServer.create()
    client = await MongoClient.connect(server.getUri())
    mgr = new ConnectionManager()
    transfers = new Transfers(mgr, { getSettings: async () => ({ ...DEFAULT_SETTINGS }) } as never, join(dir, 'ud'), feed)
    masking = new Masking(mgr, feed)
    gridfs = new GridFs(mgr, feed)
  }, 120_000)
  afterAll(async () => {
    await mgr?.closeAll()
    await client?.close()
    await server?.stop()
  })
  beforeEach(async () => {
    await mgr.closeAll()
    await db().dropDatabase()
  })

  const service = (configs: ConnectionConfig[], playground?: object, notes: unknown[] = []): TaskService =>
    new TaskService({
      userData: join(dir, randomUUID()),
      connections: mgr,
      getConnection: async (id) => configs.find((c) => c.id === id)!,
      runners: { transfers, masking, playground } as never,
      watcher,
      notify: (n) => notes.push(n)
    })
  const base = { schedule: { kind: 'none' }, enabled: true, catchUp: 'skip', notify: { success: true, failure: true } }
  /** A saved task; its connection is closed again. */
  const add = async (svc: TaskService, c: ConnectionConfig, name: string, kind: string, request: object): Promise<string> => {
    const { connId } = await mgr.connect(c)
    const t = await svc.create({ ...base, name, job: { kind, request: { connId, db: 'd', ...request } } } as never)
    await mgr.disconnect(connId)
    return t.id
  }
  const csv = (collection: string, source: string, columnTypes: object = {}): object => ({ collection, format: 'csv', source, mode: 'insert', dropFirst: false, stopOnError: false, csv: { delimiter: ',', header: true, columnTypes } })

  it('a task does not close the connection another task works on', async () => {
    const c = cfg('shared')
    let release: (v: unknown) => void = () => {}
    const svc = service([c], { run: () => new Promise((r) => (release = r)), cancel: () => {} })
    await db().collection('items').insertMany([{ n: 1 }, { n: 2 }])
    const long = await add(svc, c, 'long', 'script', { language: 'js', code: 'x' })
    const short = await add(svc, c, 'short', 'export', { collections: ['items'], format: 'json', target: join(dir, 'short.json') })
    // Both open it at the same moment.
    await Promise.all([svc.runNow(long), svc.runNow(short)])
    await expect.poll(async () => (await svc.runsOf(short)).at(0)?.status).toBe('success')
    expect(mgr.liveConnections()).toHaveLength(1)
    release({ ok: true, logs: [] })
    await svc.idle()
    expect((await svc.runsOf(long))[0].status).toBe('success')
    expect(mgr.liveConnections()).toEqual([])
    // A connection that cannot be opened is not kept for the next run.
    const bad = service([{ ...c, id: 'bad', mode: 'uri', uri: 'mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=200' }])
    const t = await add(bad, { ...c, id: 'bad' }, 'bad', 'export', { collections: ['items'], format: 'json', target: join(dir, 'bad.json') })
    for (const n of [1, 2]) {
      await bad.runNow(t)
      await bad.idle()
      expect((await bad.runsOf(t)).filter((r) => r.status === 'error')).toHaveLength(n)
    }
  })

  it('quitting asks while a script task runs or tasks wait', async () => {
    const c = cfg('quit')
    let release: (v: unknown) => void = () => {}
    const svc = service([c], { run: () => new Promise((r) => (release = r)), cancel: () => {} })
    const jobs = new RunningJobs(() => svc.unlistedWork())
    const one = await add(svc, c, 'nightly', 'script', { language: 'js', code: 'x' })
    const two = await add(svc, c, 'after it', 'script', { language: 'js', code: 'x' })
    expect(jobs.titles()).toEqual([])
    await svc.runMany([one, two], { stopOnError: true })
    await expect.poll(() => jobs.titles()).toEqual(['Task “nightly”: Running the script…', 'Task “after it” (waiting for its turn)'])
    svc.cancelQueue()
    release({ ok: true, logs: [] })
    await svc.idle()
    expect(jobs.titles()).toEqual([])
  })

  it('a task on a connection with sensitive data keeps no values on disk or in notifications', async () => {
    const c = cfg('private', { sensitive: true })
    const notes: unknown[] = []
    const svc = service([c], undefined, notes)
    const file = join(dir, 'people.csv')
    await fs.writeFile(file, 'name,age\nAnna Rossi,ANNA-IBAN-IT60X054281\nBob,4\n')
    const strict = { validator: { $jsonSchema: { properties: { name: { enum: ['nobody'] } } } } }
    await db().createCollection('strict', strict)
    const ids = [await add(svc, c, 'types', 'import', csv('people', file, { age: 'number' })), await add(svc, c, 'rules', 'import', csv('strict', file)), await add(svc, c, 'gone', 'import', csv('people', join(dir, 'ANNA-IBAN.csv')))]
    const runs = []
    for (const id of ids) {
      await svc.runNow(id)
      await svc.idle()
      runs.push((await svc.runsOf(id))[0])
    }
    expect(runs.map((r) => r.status)).toEqual(['problems', 'problems', 'error'])
    expect(runs[0].summary).toMatch(/1 inserted.*1 failed/)
    expect(runs[2].summary).toMatch(/message is not kept/)
    expect(notes).toHaveLength(3)
    expect(JSON.stringify([runs, notes])).not.toMatch(/ANNA-IBAN|Anna Rossi/)
  })

  it('an incremental export also gets documents that come later with the last value, each once', async () => {
    const c = cfg('inc')
    const svc = service([c])
    const day = (n: number): Date => new Date(Date.UTC(2026, 11, n))
    await db().collection('inc').insertMany([{ k: 1, day: day(1) }, { k: 2, day: day(1) }])
    const id = await add(svc, c, 'inc', 'export', { collections: ['inc'], format: 'json', target: join(dir, 'inc.json'), incremental: { field: 'day' }, json: { flavor: 'relaxed', layout: 'lines', pretty: false } })
    const seen: number[][] = []
    const files = async (): Promise<string[]> => (await fs.readdir(dir)).filter((x) => /^inc.*json$/.test(x)).sort()
    const known = new Set<string>()
    const next = async (...docs: object[]): Promise<void> => {
      if (docs.length) await db().collection('inc').insertMany(docs)
      await svc.runNow(id)
      await svc.idle()
      expect((await svc.runsOf(id))[0].status).toBe('success')
      for (const f of (await files()).filter((x) => !known.has(x))) {
        known.add(f)
        seen.push([...(await fs.readFile(join(dir, f), 'utf8')).matchAll(/"k":(\d+)/g)].map((m) => Number(m[1])).sort())
      }
    }
    await next()
    await next({ k: 3, day: day(1) })
    await next()
    await next({ k: 4, day: day(2) }, { k: 5, day: day(1) })
    await next({ k: 6, day: day(2) }, { k: 7, day: day(1) })
    // k 7 is older than the last position: that is what "Hold back" is for.
    expect(seen).toEqual([[1, 2], [3], [4, 5], [6]])
  })

  it('masking through a second saved connection does not touch the source', async () => {
    const a = (await mgr.connect(cfg('m1'))).connId
    const b = (await mgr.connect(cfg('m2'))).connId
    await db().collection('cust').insertMany([{ name: 'a' }, { name: 'b' }])
    const run = (coll: string, dropFirst: boolean): Promise<JobProgress> =>
      watcher.wait(masking.start({ source: { connId: a, db: 'd', coll: 'cust', filter: {} }, rules: [{ path: 'name', kind: 'null' }], salt: 's', target: { kind: 'collection', connId: b, db: 'd', coll, dropFirst } } as never))
    for (const drop of [true, false]) expect(await run('cust', drop)).toMatchObject({ state: 'error', error: expect.stringMatching(/same server/) })
    expect(await db().collection('cust').countDocuments({ name: { $ne: null } })).toBe(2)
    expect(await run('masked', true)).toMatchObject({ state: 'done' })
  })

  it('a cancelled download keeps the file it was to replace; a finished one replaces it', async () => {
    const { connId } = await mgr.connect(cfg('files'))
    const up = new GridFSBucket(client.db('d')).openUploadStream('big.bin')
    await new Promise<void>((r) => up.end(Buffer.alloc(20_000_000, 1), () => r()))
    const folder = await fs.mkdtemp(join(dir, 'g-'))
    const target = join(folder, 'mine.bin')
    await fs.writeFile(target, 'my old content')
    // Cancelled from the stream itself: a fast disk is done before the first progress message is sent.
    const open = GridFSBucket.prototype.openDownloadStream
    let stop = ''
    let chunks = 0
    const spy = vi.spyOn(GridFSBucket.prototype, 'openDownloadStream').mockImplementation(function (this: GridFSBucket, ...a: Parameters<typeof open>) {
      const s = open.apply(this, a)
      const push = s.push.bind(s)
      s.push = (c, enc) => {
        if (++chunks === 3) gridfs.cancel(stop)
        return push(c, enc)
      }
      return s
    })
    stop = gridfs.download(connId, 'd', 'fs', [up.id], { file: target })
    const cancelled = await watcher.wait(stop).finally(() => spy.mockRestore())
    expect(cancelled.state).toBe('cancelled')
    expect(await fs.readdir(folder)).toEqual(['mine.bin'])
    expect(await fs.readFile(target, 'utf8')).toBe('my old content')
    expect((await watcher.wait(gridfs.download(connId, 'd', 'fs', [up.id], { file: target }))).state).toBe('done')
    expect((await fs.stat(target)).size).toBe(20_000_000)
    expect(await fs.readdir(folder)).toEqual(['mine.bin'])
  })

  it('columns without a name are imported and told; empty ones are not', async () => {
    const { connId } = await mgr.connect(cfg('cols'))
    const file = join(dir, 'h.csv')
    await fs.writeFile(file, ',name,qty,,\nK-1,apple,3,,\n,pear,4,,\n')
    const p = await watcher.wait(transfers.startImport({ connId, db: 'd', ...csv('csv', file) } as never))
    expect(p.log!.join('\n')).toContain('Column 1 has no name in the header: it is imported as "field1"')
    expect(p.log!.join('\n')).not.toMatch(/Column [45]/)
    expect(await db().collection('csv').find({}, { projection: { _id: 0 } }).toArray()).toEqual([{ field1: 'K-1', name: 'apple', qty: 3 }, { name: 'pear', qty: 4 }])

    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('S')
    ws.addRow([null, 'name', 'qty'])
    ws.addRow(['K-1', 'apple', { error: '#N/A' }])
    ws.addRow(['K-2', 'pear', 4])
    const xlsx = join(dir, 'a.xlsx')
    await wb.xlsx.writeFile(xlsx)
    const x = await watcher.wait(transfers.startImport({ connId, db: 'd', collection: 'xlsx', format: 'xlsx', source: xlsx, mode: 'insert', dropFirst: false, stopOnError: false, xlsx: { header: true, columnTypes: {} } } as never))
    expect(x.log!.join('\n')).toContain('Column 1 has no name')
    expect(x.log!.join('\n')).toContain('1 cell holds an Excel error')
    expect(await db().collection('xlsx').countDocuments({ field1: { $in: ['K-1', 'K-2'] } })).toBe(2)
  })

  it('the assistant gets no script of a connection with sensitive data', async () => {
    const { connId } = await mgr.connect(cfg('ai', { sensitive: true }))
    const ai = new AiService({ settingsFile: join(dir, 'ai.json'), secrets: { getSecret: async () => 'k', setSecret: async () => {} }, mongo: (id: string) => mgr.get(id), sensitive: (id: string) => !!mgr.config(id).sensitive, emit: () => {} } as never)
    let sent = ''
    ai.core.json = (async (r: { user: string }) => ((sent = r.user), { code: 'x', explanation: 'Done.' })) as never
    const r = await aiHandlers(ai).aiGenerateCode({ connId, db: 'd', prompt: 'p', language: 'js', code: 'db.c.find({iban:"IT60X054281"})', selection: 'IT60X054281' } as never)
    expect(sent).not.toContain('IT60X054281')
    expect(r.explanation).toMatch(/not sent/)
  })
})
