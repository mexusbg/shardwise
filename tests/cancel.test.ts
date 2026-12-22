import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server'
import { Code, MongoClient } from 'mongodb'
import * as aggregation from '../src/main/mongo/aggregation'
import { CancelableRuns, inOwnSession } from '../src/main/mongo/cancel'
import { readOnlyClient } from '../src/main/mongo/readOnly'

describe.each(['standalone', 'replica set'])('stopping on the server, %s', (kind) => {
  let server: MongoMemoryServer | MongoMemoryReplSet
  let client: MongoClient
  let watcher: MongoClient
  const runs = new CancelableRuns()
  beforeAll(async () => {
    server = kind === 'standalone' ? await MongoMemoryServer.create() : await MongoMemoryReplSet.create({ replSet: { count: 1 } })
    client = await MongoClient.connect(server.getUri())
    watcher = await MongoClient.connect(server.getUri())
    await client.db('d').collection('c').insertMany(Array.from({ length: 5000 }, (_, i) => ({ i })))
  }, 120_000)
  afterAll(async () => {
    await client?.close()
    await watcher?.close()
    await server?.stop()
  })
  const running = async (mark: string): Promise<number> =>
    (await watcher.db('admin').aggregate([{ $currentOp: { allUsers: true } }]).toArray()).filter((o) => o.op !== 'none' && JSON.stringify(o.command ?? {}).includes(mark) && !JSON.stringify(o.command).includes('$currentOp')).length
  const until = async (ok: () => Promise<boolean>): Promise<boolean> => {
    for (let i = 0; i < 80; i++) {
      if (await ok()) return true
      await new Promise((r) => setTimeout(r, 100))
    }
    return false
  }
  const slow = (mark: string): Record<string, unknown>[] => [{ $match: { $expr: { $function: { body: `function(i) { /* ${mark} */ sleep(20); return true }`, args: ['$i'], lang: 'js' } } } }, { $group: { _id: null, n: { $sum: 1 } } }]
  const stops = async (mark: string, work: (signal?: AbortSignal) => Promise<unknown>): Promise<void> => {
    const p = runs.run(mark, work)
    p.catch(() => {})
    expect(await until(async () => (await running(mark)) > 0), 'started').toBe(true)
    runs.cancel(mark)
    await expect(p).rejects.toThrow('Stopped')
    expect(await until(async () => (await running(mark)) === 0), 'gone from the server').toBe(true)
  }

  it('a pipeline', () => stops('markAgg', (signal) => aggregation.aggregate(client, 'd', 'c', slow('markAgg'), {}, signal)), 30_000)
  it('an explain that runs the pipeline', () => stops('markExplain', (signal) => aggregation.explainAggregate(client, 'd', 'c', slow('markExplain'), {}, 'executionStats', signal)), 30_000)
  it('on a read-only connection too, where killOp is not allowed', async () => {
    const ro = readOnlyClient(client, () => 'prod')
    await stops('markRo', (signal) => aggregation.aggregate(ro, 'd', 'c', slow('markRo'), {}, signal))
  }, 30_000)
  it('says so when a read-only connection cannot stop an explain', async () => {
    const ro = readOnlyClient(client, () => 'prod')
    const p = runs.run('markRoExplain', (signal) => aggregation.explainAggregate(ro, 'd', 'c', slow('markRoExplain'), { maxTimeMS: 3000 }, 'executionStats', signal))
    p.catch(() => {})
    expect(await until(async () => (await running('markRoExplain')) > 0)).toBe(true)
    runs.cancel('markRoExplain')
    await expect(p).rejects.toThrow(/server goes on.*read-only/)
    expect(await until(async () => (await running('markRoExplain')) === 0), 'ended by the time limit').toBe(true)
  }, 30_000)
  it('a map-reduce', () => stops('markMr', (signal) =>
    inOwnSession(client, signal, (session) => client.db('d').command({ mapReduce: 'c', map: new Code('function() { /* markMr */ sleep(20); emit(1, 1) }'), reduce: new Code('function(k, v) { return 1 }'), out: { inline: 1 } }, { signal, session }))), 30_000)
})

it('runs without an id, and ids can be used again', async () => {
  const runs = new CancelableRuns()
  expect(await runs.run(undefined, async (s) => s)).toBeUndefined()
  expect(await runs.run('a', async () => 1)).toBe(1)
  runs.cancel('a')
  expect(await runs.run('a', async (s) => s!.aborted)).toBe(false)
  await expect(runs.run('a', async () => Promise.reject(new Error('own')))).rejects.toThrow('own')
})

it('a user with read rights only may stop its own explain', async () => {
  const server = await MongoMemoryServer.create({ auth: { enable: true, customRootName: 'root', customRootPwd: 'test-only' } })
  const root = await MongoClient.connect(server.getUri(), { auth: { username: 'root', password: 'test-only' } })
  await root.db('d').command({ createUser: 'ann', pwd: 'test-only', roles: ['read'] })
  const ann = await MongoClient.connect(server.getUri(), { auth: { username: 'ann', password: 'test-only' }, authSource: 'd' })
  try {
    await root.db('d').collection('c').insertMany(Array.from({ length: 2000 }, (_, i) => ({ i })))
    const runs = new CancelableRuns()
    const pipeline = [{ $match: { $expr: { $function: { body: 'function(i) { sleep(20); return true }', args: ['$i'], lang: 'js' } } } }]
    const p = runs.run('x', (signal) => aggregation.explainAggregate(ann, 'd', 'c', pipeline, {}, 'executionStats', signal))
    p.catch(() => {})
    await new Promise((r) => setTimeout(r, 1000))
    runs.cancel('x')
    await expect(p).rejects.toThrow(/^Stopped$/)
    const left = async (): Promise<number> => (await root.db('admin').aggregate([{ $currentOp: { allUsers: true } }]).toArray()).filter((o) => o.ns === 'd.c' && o.active).length
    for (let i = 0; i < 50 && (await left()); i++) await new Promise((r) => setTimeout(r, 100))
    expect(await left()).toBe(0)
  } finally {
    await ann.close()
    await root.close()
    await server.stop()
  }
}, 60_000)
