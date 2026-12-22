import { setTimeout as sleep } from 'timers/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { elapsedText, isStopped, isTimeLimit, runErrorText } from '@shared/queryRuns'
import { newConnectionConfig, parseUri } from '@shared/connection'
import { QueryRuns } from '../src/main/mongo/runs'
import * as ops from '../src/main/mongo/ops'
import * as aggregation from '../src/main/mongo/aggregation'
import { runMapReduce } from '../src/main/mongo/serverCode'
import { ConnectionManager } from '../src/main/mongo/manager'

let server: MongoMemoryServer
let admin: MongoClient
let mgr: ConnectionManager
let connId: string
let runs: QueryRuns
const DB = 'runs'
/** Several seconds per document unless it is stopped. */
const slow = (ms: number): object => ({ $expr: { $function: { body: `function () { sleep(${ms}); return true }`, args: [], lang: 'js' } } })
const SLOW = slow(500) as Record<string, unknown>

beforeAll(async () => {
  server = await MongoMemoryServer.create()
  admin = await MongoClient.connect(server.getUri())
  await admin.db(DB).collection('t').insertMany(Array.from({ length: 60 }, (_, i) => ({ _id: i as never, n: i % 7 })))
  await admin.db(DB).collection('t').createIndex({ n: 1 })
  mgr = new ConnectionManager()
  // Read-only on purpose: stopping must work there too, although killOp is refused.
  connId = (await mgr.connect({ ...parseUri(server.getUri(), newConnectionConfig()), readOnly: true })).connId
  runs = new QueryRuns((id) => mgr.unguarded(id))
})
afterAll(async () => {
  await mgr?.closeAll()
  await admin?.close()
  await server?.stop()
})

const running = async (id: string): Promise<number> => {
  const list = await admin.db('admin').aggregate([{ $currentOp: { allUsers: true } }]).toArray()
  return list.filter((o) => JSON.stringify(o).includes(`shardwise ${id}`) && !JSON.stringify(o.command).includes('$currentOp')).length
}
const until = async (check: () => Promise<boolean>): Promise<boolean> => {
  for (let i = 0; i < 50; i++) {
    if (await check()) return true
    await sleep(100)
  }
  return false
}

const reads: Record<string, (o: Parameters<typeof ops.count>[4]) => Promise<unknown>> = {
  find: (o) => ops.find(mgr.get(connId), DB, 't', { filter: SLOW, skip: 0, limit: 50 }, o),
  count: (o) => ops.count(mgr.get(connId), DB, 't', SLOW, o),
  aggregate: (o) => aggregation.aggregate(mgr.get(connId), DB, 't', [{ $match: SLOW }], {}, o as object),
  explain: (o) => ops.explain(mgr.get(connId), DB, 't', { filter: SLOW, skip: 0, limit: 0 }, 'executionStats', o as object),
  explainAggregate: (o) => aggregation.explainAggregate(mgr.get(connId), DB, 't', [{ $match: SLOW }], {}, 'executionStats', o as object),
  mapReduce: (o) => runMapReduce(mgr.get(connId), DB, 't', { map: 'function () { sleep(500); emit(1, 1) }', reduce: 'function (k, v) { return Array.sum(v) }', out: { kind: 'inline' } }, o as object)
}

describe('stopping a run', () => {
  for (const [name, read] of Object.entries(reads))
    it(`${name}: fails at once and ends on the server, also on a read-only connection`, async () => {
      const id = `stop-${name}`
      const result = runs.run(connId, { id }, 0, read).then(
        () => null,
        (e: Error) => e
      )
      expect(await until(async () => (await running(id)) > 0)).toBe(true)
      const t0 = Date.now()
      expect(runs.stop(id)).toBe(true)
      const e = await result
      expect(Date.now() - t0).toBeLessThan(400)
      expect(isStopped(e)).toBe(true)
      expect(runErrorText(e)).toBe('Stopped.')
      expect(await until(async () => (await running(id)) === 0)).toBe(true)
      expect(runs.stop(id)).toBe(false)
    })

  it('leaves other runs alone, and the connection keeps working', async () => {
    const other = runs.run(connId, { id: 'other' }, 0, (o) => ops.count(mgr.get(connId), DB, 't', slow(20) as never, o))
    const stopped = runs.run(connId, { id: 'mine' }, 0, reads.find).catch((e: Error) => e)
    await until(async () => (await running('mine')) > 0)
    runs.stop('mine')
    expect(isStopped(await stopped)).toBe(true)
    expect(await other).toBe(60)
    await expect(ops.killOp(mgr.get(connId), 1)).rejects.toThrow('read-only')
  })

  it('closing a connection ends its runs', async () => {
    const r = runs.run(connId, { id: 'conn' }, 0, reads.find).catch((e: Error) => e)
    await until(async () => (await running('conn')) > 0)
    runs.stopConnection(connId)
    expect(isStopped(await r)).toBe(true)
  })
})

it('a user who may only read can stop their own explain and map-reduce', async () => {
  const locked = await MongoMemoryServer.create({ auth: { enable: true, customRootName: 'root', customRootPwd: 'test-only' } })
  const root = await MongoClient.connect(locked.getUri(), { auth: { username: 'root', password: 'test-only' } })
  await root.db(DB).command({ createUser: 'ann', pwd: 'test-only', roles: ['read'] })
  await root.db(DB).collection('t').insertMany(Array.from({ length: 60 }, (_, i) => ({ n: i })))
  const ann = await MongoClient.connect(locked.getUri(), { auth: { username: 'ann', password: 'test-only' }, authSource: DB })
  const left = async (): Promise<number> => (await root.db('admin').aggregate([{ $currentOp: { allUsers: true } }]).toArray()).filter((o) => o.ns === `${DB}.t` && o.active).length
  try {
    const own = new QueryRuns(() => ann)
    const work: Record<string, (o: object) => Promise<unknown>> = {
      explain: (o) => aggregation.explainAggregate(ann, DB, 't', [{ $match: SLOW }], {}, 'executionStats', o),
      mapReduce: (o) => runMapReduce(ann, DB, 't', { map: 'function () { sleep(500); emit(1, 1) }', reduce: 'function (k, v) { return 1 }', out: { kind: 'inline' } }, o)
    }
    for (const [name, fn] of Object.entries(work)) {
      const p = own.run('c', { id: name }, 0, fn).catch((e: Error) => e)
      expect(await until(async () => (await left()) > 0), name).toBe(true)
      own.stop(name)
      expect(isStopped(await p), name).toBe(true)
      expect(await until(async () => (await left()) === 0), name).toBe(true)
    }
  } finally {
    await ann.close()
    await root.close()
    await locked.stop()
  }
}, 60_000)

describe('time limit', () => {
  it('is reported as such, and one run can have its own', async () => {
    const e = await runs.run(connId, { id: 'limit' }, 200, reads.find).catch((x: Error) => x)
    expect(isTimeLimit(e)).toBe(true)
    expect(runErrorText(e)).toBe('Ended by the time limit of 0.2 seconds.')
    for (const name of ['count', 'aggregate', 'explain', 'explainAggregate', 'mapReduce']) expect(isTimeLimit(await runs.run(connId, { id: name }, 200, reads[name]).catch((x: Error) => x)), name).toBe(true)
    const quick = (o: Parameters<typeof ops.count>[4]): Promise<number> => ops.count(mgr.get(connId), DB, 't', slow(10) as never, o)
    expect(await runs.run(connId, { id: 'raised', maxTimeMS: 0 }, 100, quick)).toBe(60)
  })

  it('without a run the driver error stays as it is', async () => {
    await expect(runs.run(connId, undefined, 100, reads.count)).rejects.toMatchObject({ code: 50 })
  })
})

describe('index hint', () => {
  const plan = async (hint: Parameters<typeof ops.explain>[3]['hint']): Promise<string> => JSON.stringify(((await ops.explain(mgr.get(connId), DB, 't', { filter: { _id: { $gt: 5 } }, skip: 0, limit: 0, hint }, 'queryPlanner')).queryPlanner as { winningPlan: object }).winningPlan)

  it('is used by find, count and explain', async () => {
    expect(await plan('n_1')).toContain('n_1')
    expect(await plan({ n: 1 })).toContain('n_1')
    expect(await plan({ $natural: 1 })).toContain('COLLSCAN')
    expect(await plan(null)).toContain('_id_')
    const c = mgr.get(connId)
    expect((await ops.find(c, DB, 't', { filter: { n: 3 }, skip: 0, limit: 2, hint: { $natural: -1 } })).docs.map((d) => Number(d._id))).toEqual([59, 52])
    expect(await ops.count(c, DB, 't', { n: 3 }, 0, null, 'n_1')).toBe(9)
    await expect(ops.find(c, DB, 't', { filter: {}, skip: 0, limit: 1, hint: 'nope' })).rejects.toThrow(/hint/)
    await expect(ops.count(c, DB, 't', {}, 0, null, 'nope')).rejects.toThrow(/hint/)
    // An aggregation, which counting uses otherwise, does not take $where.
    expect(await ops.count(c, DB, 't', { $where: 'this.n === 3' }, 0, null, 'n_1')).toBe(9)
  })
})

it('elapsed time', () => {
  expect([0, 450, 9990, 12_400, 185_000].map(elapsedText)).toEqual(['0.0 s', '0.4 s', '9.9 s', '12 s', '3 min 05 s'])
})
