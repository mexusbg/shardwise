import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { build } from 'rolldown'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { Int32 } from 'bson'
import type { JobProgress } from '@shared/api'
import { parseUri } from '@shared/connection'
import type { ConnectionConfig } from '@shared/connection'
import { secretIn, secretInside } from '@shared/secretText'
import { chainLoops, deletesText, isConnectionError, repeatable, taskTargets } from '@shared/taskRules'
import type { TaskCreate, TaskJob } from '@shared/tasksApi'
import { ConnectionManager } from '../src/main/mongo/manager'
import { Masking } from '../src/main/masking/masking'
import { Playground } from '../src/main/playground/runner'
import { JobWatcher } from '../src/main/tasks/jobWatcher'
import { TaskService } from '../src/main/tasks/service'
import type { TaskConnections, TaskRunners } from '../src/main/tasks/service'

const job = (j: unknown): TaskJob => j as TaskJob

describe('what a job does to its target', () => {
  it('names the databases a run may have changed', () => {
    expect(taskTargets(job({ kind: 'export', request: { configId: 'a', db: 'x' } }))).toEqual([])
    expect(taskTargets(job({ kind: 'import', request: { configId: 'a', db: '' } }))).toEqual([{ configId: 'a', db: null }])
    expect(taskTargets(job({ kind: 'script', request: { configId: 'a', db: 'x' } }))).toEqual([{ configId: 'a', db: null }])
    expect(taskTargets(job({ kind: 'copy', request: { source: { configId: 'a', db: 'x' }, target: { configId: 'b', db: 'y' } } }))).toEqual([{ configId: 'b', db: 'y' }])
    const sides = { source: { configId: 'a', db: 'x', coll: 'c' }, target: { configId: 'b', db: 'y', coll: 'c' } }
    const sync = (direction: string, dryRun = false): TaskJob => job({ kind: 'compareSync', request: { compare: sides, sync: { direction }, dryRun } })
    expect(taskTargets(sync('sourceToTarget'))).toEqual([{ configId: 'b', db: 'y' }])
    expect(taskTargets(sync('targetToSource'))).toEqual([{ configId: 'a', db: 'x' }])
    expect(taskTargets(sync('sourceToTarget', true))).toEqual([])
    const src = { configId: 'a', db: 'x', coll: 'c' }
    expect(taskTargets(job({ kind: 'mask', request: { source: src, target: { kind: 'inPlace' } } }))).toEqual([{ configId: 'a', db: 'x' }])
    expect(taskTargets(job({ kind: 'mask', request: { source: src, target: { kind: 'file', path: 'x' } } }))).toEqual([])
  })

  it('only repeats what cannot write twice', () => {
    const imp = (o: object): TaskJob => job({ kind: 'import', request: { dropFirst: false, mode: 'insert', ...o } })
    expect(repeatable(imp({}))).toBe(false)
    expect(repeatable(imp({ mode: 'newId' }))).toBe(false)
    expect(repeatable(imp({ clearFirst: true }))).toBe(true)
    const copy = (conflict: string, items?: object[]): TaskJob => job({ kind: 'copy', request: { target: { configId: 'b', db: 'y' }, options: { conflict }, items } })
    expect(repeatable(copy('merge'))).toBe(true)
    expect(repeatable(copy('newIds'))).toBe(false)
    expect(repeatable(copy('merge', [{ conflict: 'newIds' }]))).toBe(false)
    expect(repeatable(job({ kind: 'script', request: {} }))).toBe(false)
    expect(repeatable(job({ kind: 'mask', request: { target: { kind: 'inPlace' } } }))).toBe(false)
    expect(deletesText(copy('drop'))).toMatch(/drops/)
    expect(deletesText(copy('merge'))).toBeNull()
  })

  it('tells connection errors from others', () => {
    for (const m of ['connect ECONNREFUSED 10.0.0.1:27017', 'Server selection timed out after 5000 ms', 'getaddrinfo ENOTFOUND db.example', 'connection 5 to 10.0.0.1:27017 closed', 'not primary']) expect(isConnectionError(m), m).toBe(true)
    for (const m of ['Authentication failed.', 'E11000 duplicate key error', 'not authorized on shop to execute command', 'Document failed validation', 'The script failed']) expect(isConnectionError(m), m).toBe(false)
  })

  it('finds loops of tasks that start each other', () => {
    const t = [{ id: 'a', after: 'b' }, { id: 'b', after: 'c' }, { id: 'c' }]
    expect(chainLoops('c', 'a', t)).toBe(true)
    expect(chainLoops('a', 'a', t)).toBe(true)
    expect(chainLoops('d', 'a', t)).toBe(false)
  })
})

describe('secrets in text', () => {
  it('are found', () => {
    for (const s of [
      'mongodb://bob:hunter2@db.example/shop',
      'mongodb+srv://bob:p@ss/word@db.example',
      "connect('mongodb://bob@db.example')",
      'mongodb://h/?tlsCertificateKeyFilePassword=abc',
      'postgres://u:p@host/db',
      "db.auth('bob', 'hunter2')",
      "db.createUser({ user: 'bob', pwd: 'hunter2', roles: [] })",
      'const apiKey = "abc"',
      '-----BEGIN RSA PRIVATE KEY-----',
      'AWS_SESSION_TOKEN:abc',
      'mongosh --password hunter2'
    ])
      expect(secretIn(s), s).toBeTruthy()
    expect(secretInside({ a: [{ b: 'mongodb://u:p@h' }] })).toBeTruthy()
  })

  it('ordinary queries pass', () => {
    for (const s of ['db.users.find({ password: { $exists: false } })', '{ email: "bob@example.com" }', 'mongodb://localhost:27017/?replicaSet=rs0', "db.tokens.find({ kind: 'reset' })", 'https://example.com/a?b=c', "db.orders.find({ note: 'call: bob@shop' })"])
      expect(secretIn(s), s).toBeNull()
  })
})

// ---------------------------------------------------------------------------

interface Env {
  svc: TaskService
  dir: string
  file: string
  started: string[]
  finish: (jobId: string, state?: JobProgress['state'], error?: string, problems?: number) => void
  /** Outcomes of the next jobs, in order; without one a job succeeds. */
  outcomes: (string | null)[]
  manual: { on: boolean }
  connectErrors: string[]
  wrote: unknown[]
  make: () => TaskService
}

async function fakeEnv(): Promise<Env> {
  const dir = await fs.mkdtemp(join(tmpdir(), 'shardwise-runs-'))
  const watcher = new JobWatcher()
  const started: string[] = []
  const outcomes: Env['outcomes'] = []
  const manual = { on: false }
  const connectErrors: string[] = []
  const wrote: unknown[] = []
  let seq = 0
  const finish: Env['finish'] = (jobId, state = 'done', error, problems) => watcher.feed({ jobId, title: 't', done: 1, state, error, problems, message: 'ok' } as JobProgress)
  const start = (req: { db: string }): string => {
    const jobId = `job${++seq}`
    started.push(req.db)
    if (!manual.on) {
      const err = outcomes.shift() ?? null
      queueMicrotask(() => finish(jobId, err ? 'error' : 'done', err ?? undefined))
    }
    return jobId
  }
  const runners = { transfers: { startExport: start, startImport: start, cancel: (id: string) => finish(id, 'cancelled') } } as unknown as TaskRunners
  const live = new Map([['live1', 'cfg1']])
  const connections: TaskConnections = {
    connect: async (cfg) => {
      const err = connectErrors.shift()
      if (err) throw new Error(err)
      live.set(`o-${cfg.id}`, cfg.id)
      return { connId: `o-${cfg.id}`, serverVersion: '8', topology: 'Standalone' }
    },
    disconnect: async (id) => void live.delete(id),
    liveConnections: () => [...live].map(([connId, configId]) => ({ connId, configId })),
    config: (connId) => ({ id: live.get(connId), name: 'n' }) as ConnectionConfig
  }
  const make = (): TaskService =>
    new TaskService({
      userData: dir,
      connections,
      getConnection: async (id) => ({ id, name: id }) as ConnectionConfig,
      runners,
      watcher,
      names: { connections: async () => [{ id: 'cfg1', name: 'Shop' }, { id: 'cfg2', name: 'Other' }], sqlConnections: async () => [{ id: 'sql1', name: 'Warehouse' }] },
      emit: (_id, w) => w && wrote.push(w)
    })
  return { svc: make(), dir, file: join(dir, 'definitions.json'), started, finish, outcomes, manual, connectErrors, wrote, make }
}

const input = (name: string, o: Partial<TaskCreate> = {}, kind: 'export' | 'import' = 'export'): TaskCreate => ({
  name,
  schedule: { kind: 'none' },
  enabled: true,
  catchUp: 'skip',
  notify: { success: false, failure: false },
  job: (kind === 'export'
    ? { kind, request: { connId: 'live1', db: name, collections: ['c'], format: 'json', target: '/tmp/x.json' } }
    : { kind, request: { connId: 'live1', db: name, collection: 'c', format: 'json', source: '/tmp/x.json', mode: 'insert', dropFirst: false, stopOnError: true } }) as TaskCreate['job'],
  ...o
})

describe('running tasks together', () => {
  let env: Env
  beforeEach(async () => {
    env = await fakeEnv()
  })
  afterEach(async () => {
    vi.useRealTimers()
    env.svc.stop()
    await env.svc.idle()
    await fs.rm(env.dir, { recursive: true, force: true }).catch(() => {})
  })
  /** Until neither a run nor a queue is left. */
  const quiet = async (): Promise<void> => {
    await vi.waitFor(async () => expect((await env.svc.list()).some((t) => t.running || t.queued)).toBe(false), { timeout: 5000 })
    await env.svc.idle()
  }

  it('one after another in the given order', async () => {
    const [a, b, c] = [await env.svc.create(input('a')), await env.svc.create(input('b')), await env.svc.create(input('c'))]
    env.manual.on = true
    await env.svc.runMany([c.id, a.id, b.id], { stopOnError: false })
    await vi.waitFor(() => expect(env.started).toEqual(['c']))
    expect((await env.svc.list()).map((t) => !!t.queued)).toEqual([true, true, false])
    await expect(env.svc.runMany([a.id], { stopOnError: false })).rejects.toThrow(/already running/)
    env.finish('job1', 'error', 'broken')
    await vi.waitFor(() => expect(env.started).toEqual(['c', 'a']))
    env.svc.cancelQueue()
    env.finish('job2')
    await quiet()
    expect(env.started).toEqual(['c', 'a'])
  })

  it('stops after a failure when asked to and says so', async () => {
    const [a, b] = [await env.svc.create(input('a')), await env.svc.create(input('b'))]
    env.outcomes.push('broken')
    await env.svc.runMany([a.id, b.id], { stopOnError: true })
    await quiet()
    expect(env.started).toEqual(['a'])
    expect((await env.svc.runsOf(b.id))[0]).toMatchObject({ status: 'skipped', summary: 'Skipped: “a” failed before it' })
  })

  it('a task runs after another one succeeded, not after it failed', async () => {
    const a = await env.svc.create(input('a'))
    const b = await env.svc.create(input('b', { after: a.id }))
    env.outcomes.push('broken')
    await env.svc.runNow(a.id)
    await quiet()
    expect(env.started).toEqual(['a'])
    await env.svc.runNow(a.id)
    await vi.waitFor(() => expect(env.started).toEqual(['a', 'a', 'b']))
    await quiet()
    expect((await env.svc.runsOf(b.id))[0]).toMatchObject({ status: 'success', trigger: 'chain' })
    // Chosen together, the second one runs once.
    await env.svc.runMany([a.id, b.id], { stopOnError: false })
    await quiet()
    expect(env.started).toEqual(['a', 'a', 'b', 'a', 'b'])
    // Paused tasks are not set off.
    await env.svc.update(b.id, { enabled: false })
    await env.svc.runNow(a.id)
    await quiet()
    expect(env.started.at(-1)).toBe('a')
  })

  it('refuses chains without end and forgets deleted tasks', async () => {
    const a = await env.svc.create(input('a'))
    const b = await env.svc.create(input('b', { after: a.id }))
    await expect(env.svc.update(a.id, { after: b.id })).rejects.toThrow(/without end/)
    await expect(env.svc.update(a.id, { after: a.id })).rejects.toThrow(/without end/)
    await expect(env.svc.create(input('c', { after: 'nope' }))).rejects.toThrow(/no longer exists/)
    await env.svc.remove(a.id)
    expect((await env.svc.list())[0].after).toBeNull()
  })

  it('tries again after connection errors, with a pause that can be cancelled', async () => {
    const a = await env.svc.create(input('a', { retry: { times: 2, pauseSeconds: 1 } }))
    env.outcomes.push('connect ECONNREFUSED 1.2.3.4:27017')
    await env.svc.runNow(a.id)
    await quiet()
    expect(env.started).toEqual(['a', 'a'])
    const run = (await env.svc.runsOf(a.id))[0]
    expect(run).toMatchObject({ status: 'success', summary: 'ok (try 2)' })
    expect(run.log.join('\n')).toMatch(/Try 2 of 3 in 1 s/)
    await env.svc.update(a.id, { retry: { times: 2, pauseSeconds: 600 } })
    env.outcomes.push('connect ECONNREFUSED 1.2.3.4:27017')
    await env.svc.runNow(a.id)
    await vi.waitFor(async () => expect((await env.svc.list())[0].running?.step).toMatch(/Try 2/))
    env.svc.cancel(a.id)
    await quiet()
    expect((await env.svc.runsOf(a.id))[0].status).toBe('cancelled')
  })

  it('does not repeat other errors, nor an import that had begun', async () => {
    const a = await env.svc.create(input('a', { retry: { times: 3, pauseSeconds: 1 } }))
    env.outcomes.push('E11000 duplicate key')
    await env.svc.runNow(a.id)
    await quiet()
    const b = await env.svc.create(input('b', { retry: { times: 3, pauseSeconds: 1 } }, 'import'))
    env.outcomes.push('connection 3 to 1.2.3.4:27017 closed')
    await env.svc.runNow(b.id)
    await quiet()
    expect(env.started).toEqual(['a', 'b'])
    expect((await env.svc.runsOf(b.id))[0].summary).toMatch(/Not tried again/)
    expect(env.wrote).toEqual([[{ configId: 'cfg1', db: 'b' }]])
  })

  it('an import whose connection could not be opened is tried again', async () => {
    const t = await env.svc.create({ ...input('a', { retry: { times: 1, pauseSeconds: 1 } }, 'import') })
    const file = TaskService.paths(env.dir).tasks
    await env.svc.idle()
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replaceAll('cfg1', 'cfg9'))
    env.svc = env.make()
    env.connectErrors.push('Server selection timed out after 5000 ms')
    await env.svc.runNow(t.id)
    await quiet()
    expect((await env.svc.runsOf(t.id))[0]).toMatchObject({ status: 'success' })
  })

  it('checks the settings of a retry', async () => {
    await expect(env.svc.create(input('a', { retry: { times: 0, pauseSeconds: 5 } }))).rejects.toThrow(/Try again/)
    await expect(env.svc.create(input('a', { retry: { times: 1, pauseSeconds: 0 } }))).rejects.toThrow(/Pause/)
  })

  it('on hold nothing starts by itself; the state survives a restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 3, 8, 0))
    const a = await env.svc.create(input('a', { schedule: { kind: 'daily', time: '09:00' } }))
    await env.svc.tick()
    await env.svc.setPaused(true)
    env.svc = env.make()
    expect(await env.svc.isPaused()).toBe(true)
    vi.setSystemTime(new Date(2026, 10, 3, 9, 0, 10))
    await env.svc.tick()
    expect(env.started).toEqual([])
    await env.svc.runNow(a.id)
    await quiet()
    expect(env.started).toEqual(['a'])
    // The run missed on hold follows the task's rule for missed runs.
    vi.setSystemTime(new Date(2026, 10, 3, 12, 0))
    await env.svc.setPaused(false)
    await vi.waitFor(async () => expect((await env.svc.runsOf(a.id))[0]).toMatchObject({ status: 'skipped' }))
    expect(env.started).toEqual(['a'])
  })

  it('works out the next run again on start (another time zone, a changed clock)', async () => {
    const a = await env.svc.create(input('a', { schedule: { kind: 'daily', time: '09:00' } }))
    await env.svc.idle()
    const file = TaskService.paths(env.dir).tasks
    const data = JSON.parse(await fs.readFile(file, 'utf8'))
    data.tasks[0].nextRunAt = { $date: { $numberLong: String(a.nextRunAt!.getTime() + 5 * 3_600_000) } }
    await fs.writeFile(file, JSON.stringify(data))
    env.svc = env.make()
    await env.svc.tick()
    expect((await env.svc.list())[0].nextRunAt).toEqual(a.nextRunAt)
  })

  it('definitions go to a file and come back without secrets', async () => {
    const a = await env.svc.create(input('a', { folder: ' Nightly ', schedule: { kind: 'monthly', on: { type: 'last' }, time: '03:00', from: '2026-01-01' }, retry: { times: 2, pauseSeconds: 30 } }))
    const mask = { kind: 'mask', request: { source: { connId: 'live1', db: 'x', coll: 'c', filter: { n: { $gt: new Int32(3) } } }, rules: [{ path: 'mail', kind: 'hash', salt: 'rule-salt' }], salt: 'my-salt', target: { kind: 'file', path: 'x.json' } } }
    const b = await env.svc.create(input('b', { after: a.id, job: mask as TaskCreate['job'] }))
    expect(await env.svc.exportTo([a.id, b.id], env.file)).toBe(2)
    const text = await fs.readFile(env.file, 'utf8')
    expect(text).not.toMatch(/my-salt|rule-salt/)
    const p = await env.svc.previewImport(env.file)
    expect(p.problems).toEqual([])
    expect(p.connections).toEqual([{ id: 'cfg1', name: 'Shop', match: 'cfg1' }])
    expect(p.tasks[1]).toMatchObject({ name: 'b', newSalt: true })
    const ids = await env.svc.importFrom(env.file, { tasks: [0, 1], connections: { cfg1: 'cfg2' }, sqlConnections: {} })
    const added = (await env.svc.list()).filter((t) => ids.includes(t.id))
    expect(added[0]).toMatchObject({ name: 'a', folder: 'Nightly', enabled: false, nextRunAt: null, configIds: ['cfg2'], retry: { times: 2, pauseSeconds: 30 }, schedule: { kind: 'monthly', on: { type: 'last' } } })
    expect(added[1].after).toBe(added[0].id)
    const req = added[1].request as { salt: string; source: { filter: unknown } }
    expect(req.salt).toMatch(/^[0-9a-f]{32}$/)
    expect(req.source.filter).toEqual({ n: { $gt: new Int32(3) } })
    await expect(env.svc.importFrom(env.file, { tasks: [0], connections: { cfg1: 'unknown' }, sqlConnections: {} })).rejects.toThrow(/Choose a connection/)
  })

  it('deleting on every run needs an agreement: saving, editing, running, importing', async () => {
    const drop = input('d', {}, 'import')
    ;(drop.job.request as { dropFirst: boolean }).dropFirst = true
    await expect(env.svc.create(drop)).rejects.toThrow(/Every run drops the target collections in d first/)
    const t = await env.svc.create({ ...drop, agreeToDelete: true })
    expect(t.agreement).toBe('given')
    // The agreement does not travel with the definition.
    await env.svc.exportTo([t.id], env.file)
    expect((await env.svc.previewImport(env.file)).tasks[0].deletes).toMatch(/drops/)
    const choice = { tasks: [0], connections: { cfg1: 'cfg1' }, sqlConnections: {} }
    const [without] = await env.svc.importFrom(env.file, choice)
    const [withIt] = await env.svc.importFrom(env.file, { ...choice, agreeToDelete: true })
    await env.svc.runNow(without)
    await quiet()
    expect((await env.svc.runsOf(without))[0]).toMatchObject({ status: 'error', summary: expect.stringMatching(/^Not run\. Every run drops/) })
    await env.svc.runNow(withIt)
    await quiet()
    expect(env.started).toEqual(['d'])
    // Moving and pausing are possible, other changes ask.
    await env.svc.update(without, { folder: 'x', enabled: false })
    await expect(env.svc.update(without, { enabled: true })).rejects.toThrow(/confirm/)
    await expect(env.svc.update(without, { name: 'e' })).rejects.toThrow(/confirm/)
    expect((await env.svc.update(without, { name: 'e', agreeToDelete: true })).agreement).toBe('given')
  })

  it('tasks from before that question go on when their schedule already ran, and say what is missing', async () => {
    const make = async (name: string): Promise<string> => {
      const t = input(name, { agreeToDelete: true }, 'import')
      ;(t.job.request as { clearFirst?: boolean }).clearFirst = true
      return (await env.svc.create(t)).id
    }
    const [ran, never] = [await make('ran'), await make('never')]
    await env.svc.idle()
    const p = TaskService.paths(env.dir)
    await fs.writeFile(p.tasks, (await fs.readFile(p.tasks, 'utf8')).replaceAll('"agreement":"given",', ''))
    const at = { $date: { $numberLong: '1760000000000' } }
    await fs.writeFile(p.runs, JSON.stringify({ runs: { [ran]: [{ id: 'r', taskId: ran, trigger: 'schedule', status: 'success', startedAt: at, endedAt: at, summary: '', log: [] }] } }))
    env.svc = env.make()
    expect((await env.svc.list()).map((t) => t.agreement)).toEqual(['before', 'missing'])
    await env.svc.runMany([ran, never], { stopOnError: false })
    await quiet()
    expect(env.started).toEqual(['ran'])
    // Still so after its history was cleared and the app was started again.
    await env.svc.clearRuns(ran)
    env.svc = env.make()
    expect((await env.svc.list())[0].agreement).toBe('before')
    expect((await env.svc.duplicate(ran)).agreement).toBe('missing')
    await expect(env.svc.update(ran, { name: 'x' })).rejects.toThrow(/confirm/)
  })

  it('a chain and a row of tasks stop after a run with problems', async () => {
    const a = await env.svc.create(input('a', { notify: { success: false, failure: true } }))
    const b = await env.svc.create(input('b', { after: a.id }))
    const c = await env.svc.create(input('c'))
    env.manual.on = true
    await env.svc.runMany([a.id, c.id], { stopOnError: true })
    await vi.waitFor(() => expect(env.started).toEqual(['a']))
    env.finish('job1', 'done', undefined, 3)
    await quiet()
    expect(env.started).toEqual(['a'])
    expect((await env.svc.runsOf(a.id))[0]).toMatchObject({ status: 'problems' })
    expect((await env.svc.runsOf(c.id))[0].summary).toBe('Skipped: “a” had problems before it')
    expect(await env.svc.runsOf(b.id)).toEqual([])
  })

  it('a script with a password is not exported', async () => {
    await env.svc.create(input('s', { job: { kind: 'script', request: { connId: 'live1', db: 'x', code: "connect('mongodb://u:p@h/x')", language: 'javascript', timeoutMS: 0 } } }))
    await expect(env.svc.exportTo([], env.file)).rejects.toThrow(/“s” holds a connection string/)
    await expect(fs.stat(env.file)).rejects.toThrow()
  })

  it('refuses files that are something else and leaves out broken entries', async () => {
    await fs.writeFile(env.file, '{')
    await expect(env.svc.previewImport(env.file)).rejects.toThrow(/not valid JSON/)
    await fs.writeFile(env.file, '{"format":"x","tasks":[]}')
    await expect(env.svc.previewImport(env.file)).rejects.toThrow(/not a file with Shardwise tasks/)
    const base = { id: '1', name: 'ok', schedule: { kind: 'none' }, enabled: true, kind: 'script', request: { configId: 'z', db: 'x', code: '1', language: 'javascript', timeoutMS: { $mgNum: '0' } } }
    const tasks = [base, { ...base, name: '' }, { ...base, kind: '__proto__' }, { ...base, kind: 'constructor' }, { ...base, request: { db: 1 } }, { ...base, schedule: { kind: 'weekly' } }, 7]
    await fs.writeFile(env.file, JSON.stringify({ format: 'shardwise-tasks', version: { $mgNum: '1' }, tasks, connections: 'x' }))
    const p = await env.svc.previewImport(env.file)
    expect(p.tasks.map((t) => t.name)).toEqual(['ok'])
    expect(p.tasks[0].deletes).toBeNull()
    expect(p.problems).toHaveLength(6)
    expect(p.connections).toEqual([{ id: 'z', name: '', match: null }])
  })
})

describe('script and restructure tasks (MongoDB)', () => {
  let server: MongoMemoryServer
  let client: MongoClient
  let mgr: ConnectionManager
  let svc: TaskService
  let dir: string
  let cfg: ConnectionConfig
  const script = (code: string): TaskCreate => input('script', { job: { kind: 'script', request: { connId: '', db: 'shop', code, language: 'javascript', timeoutMS: 20_000 } } })

  beforeAll(async () => {
    server = await MongoMemoryServer.create()
    client = await MongoClient.connect(server.getUri())
    dir = await fs.mkdtemp(join(tmpdir(), 'shardwise-scripts-'))
    const worker = resolve(__dirname, '../node_modules/.cache/shardwise-task-test/playgroundWorker.js')
    await build({
      input: resolve(__dirname, '../src/main/playground/worker.ts'),
      platform: 'node',
      external: (id) => !id.startsWith('.') && !id.startsWith('@shared') && !/^([a-zA-Z]:)?[\\/]/.test(id),
      logLevel: 'silent',
      resolve: { alias: { '@shared': resolve(__dirname, '../src/shared') } },
      output: { file: worker, format: 'cjs' }
    })
    cfg = { ...parseUri(server.getUri()), id: 'mem', name: 'Memory' }
    mgr = new ConnectionManager()
    const watcher = new JobWatcher()
    svc = new TaskService({
      userData: dir,
      connections: mgr,
      getConnection: async () => cfg,
      runners: { playground: new Playground(mgr, () => {}, worker), masking: new Masking(mgr, watcher.feed) } as unknown as TaskRunners,
      watcher
    })
  }, 60_000)
  afterAll(async () => {
    svc?.stop()
    await svc?.idle()
    await mgr?.closeAll()
    await client?.close()
    await server?.stop()
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  })
  beforeEach(async () => {
    cfg.readOnly = false
    await client.db('shop').dropDatabase()
    await client.db('shop').collection('items').insertMany([{ old: 1 }, { old: 2 }])
  })
  const run = async (t: TaskCreate): Promise<{ status: string; summary: string; log: string[] }> => {
    const r = await mgr.connect(cfg)
    ;(t.job.request as { connId: string }).connId = r.connId
    const task = await svc.create(t)
    await mgr.disconnect(r.connId)
    await svc.runNow(task.id)
    await svc.idle()
    return (await svc.runsOf(task.id))[0]
  }

  it('runs a script on its own connection and keeps its output', async () => {
    const r = await run(script("console.log('hello'); await db.items.insertOne({ old: 3 }); await db.items.find().toArray()"))
    expect(r).toMatchObject({ status: 'success', summary: 'Script finished: 3 documents returned' })
    expect(r.log.join('\n')).toContain('hello')
    expect(mgr.liveConnections()).toEqual([])
  })

  it('a script error fails the run', async () => {
    expect(await run(script("throw new Error('no luck')"))).toMatchObject({ status: 'error', summary: expect.stringContaining('no luck') })
  })

  it('restructures fields', async () => {
    const r = await run(input('r', { job: { kind: 'reschema', request: { connId: '', db: 'shop', coll: 'items', filter: {}, ops: [{ kind: 'rename', from: 'old', to: 'fresh' }], batchSize: 0 } }, agreeToDelete: true }))
    expect(r.status).toBe('success')
    expect(await client.db('shop').collection('items').countDocuments({ fresh: { $exists: true } })).toBe(2)
  })

  it('a connection with sensitive data: no output in the log, no export', async () => {
    cfg.sensitive = true
    try {
      const ok = await run(script("console.log('hunter2'); await db.items.find().toArray()"))
      expect(ok).toMatchObject({ status: 'success', summary: 'Script finished: 2 documents returned' })
      expect(ok.log.join('\n')).toContain('1 line of output not kept')
      const failed = await run(script("throw new Error('hunter2')"))
      expect(failed.status).toBe('error')
      const out = await run(input('x', { job: { kind: 'export', request: { connId: '', db: 'shop', collections: ['items'], format: 'json', target: join(dir, 'out.json') } } as TaskCreate['job'] }))
      expect(out).toMatchObject({ status: 'error', summary: expect.stringMatching(/keeps its data private/) })
      expect(JSON.stringify([ok, failed, out])).not.toContain('hunter2')
      await expect(fs.stat(join(dir, 'out.json'))).rejects.toThrow()
    } finally {
      delete cfg.sensitive
    }
  })

  it('read-only connections refuse both', async () => {
    cfg.readOnly = true
    expect(await run(script("await db.items.deleteMany({})"))).toMatchObject({ status: 'error', summary: expect.stringMatching(/read-only/i) })
    const r = await run(input('r', { job: { kind: 'reschema', request: { connId: '', db: 'shop', coll: 'items', filter: {}, ops: [{ kind: 'remove', path: 'old' }], batchSize: 0 } }, agreeToDelete: true }))
    expect(r).toMatchObject({ status: 'error', summary: expect.stringMatching(/read-only/i) })
    expect(await client.db('shop').collection('items').countDocuments({ old: { $exists: true } })).toBe(2)
  })
})
