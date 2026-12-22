import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import type { Doc } from '@shared/api'
import { newConnectionConfig, parseUri } from '@shared/connection'
import { totalUsage, usageSource, usageVerdict } from '@shared/indexAdvice'
import type { IndexUsageReport, MemberUsage } from '@shared/indexAdvice'
import { indexUsageReport } from '../src/main/mongo/indexes'
import { memberConfig, memberReader, parseHostPort } from '../src/main/mongo/members'

const NOW = Date.UTC(2026, 5, 30)
const daysAgo = (n: number): Date => new Date(NOW - n * 86_400_000)
const member = (host: string, ops: number, since: Date, more: Partial<MemberUsage> = {}): MemberUsage => ({ host, usage: { a_1: { ops, since } }, ...more })
const one = (ops: number, since: Date): IndexUsageReport => ({ topology: 'standalone', members: [member('h:1', ops, since)] })
const a1 = { name: 'a_1', key: { a: 1 } }
const verdict = (ix: Doc, r: IndexUsageReport | null) => usageVerdict({ ...a1, ...ix } as never, r, NOW)

describe('usageVerdict', () => {
  it('calls an index unused only after enough days without use', () => {
    expect(verdict({}, one(0, daysAgo(30)))).toEqual({ kind: 'unused', ops: 0, since: daysAgo(30) })
    expect(verdict({}, one(0, daysAgo(3)))).toMatchObject({ kind: 'unsure', since: daysAgo(3), why: expect.stringMatching(/younger than 7 days/) })
    expect(verdict({}, one(12, daysAgo(1)))).toMatchObject({ kind: 'used', ops: 12 })
    expect(verdict({}, { topology: 'standalone', members: [] })).toEqual({ kind: 'unknown' })
  })
  it('never suggests dropping an index with another job', () => {
    const old = one(0, daysAgo(300))
    for (const ix of [{ unique: true }, { expireAfterSeconds: 0 }, { name: '_id_', key: { _id: 1 } }]) {
      const r = { ...old, members: old.members.map((m) => ({ ...m, usage: { a_1: m.usage.a_1, _id_: m.usage.a_1 } })) }
      expect(verdict(ix, r).kind).toBe('needed')
    }
    const sharded = (shardKey: Doc): IndexUsageReport => ({ topology: 'sharded', shardKey, members: [member('s1:1', 0, daysAgo(300), { shard: 's1' })] })
    expect(verdict({ key: { a: 1, b: 1 } }, sharded({ a: 'hashed' }))).toMatchObject({ kind: 'needed', why: expect.stringMatching(/shard key/) })
    expect(verdict({ key: { b: 1, a: 1 } }, sharded({ a: 1 }))).toMatchObject({ kind: 'unsure', why: expect.stringMatching(/one member of each shard/) })
  })
  it('adds the members up and counts from the youngest one', () => {
    const r: IndexUsageReport = { topology: 'replicaSet', members: [member('h:1', 0, daysAgo(90), { state: 'primary' }), member('h:2', 7, daysAgo(2), { state: 'secondary' })] }
    expect(totalUsage('a_1', r)).toEqual({ ops: 7, since: daysAgo(2), members: 2 })
    expect(verdict({}, r)).toMatchObject({ kind: 'used', ops: 7 })
    expect(usageSource(r)).toBe('Use is the sum of all 2 members: h:1 (primary), h:2 (secondary).')
    r.members[1].usage.a_1.ops = 0
    expect(verdict({}, r)).toMatchObject({ kind: 'unsure' })
    r.members[1].usage.a_1.since = daysAgo(20)
    expect(verdict({}, r)).toEqual({ kind: 'unused', ops: 0, since: daysAgo(20) })
  })
  it('says which members are missing instead of guessing', () => {
    const r: IndexUsageReport = { topology: 'replicaSet', members: [member('h:1', 0, daysAgo(90)), { host: 'h:2', error: 'down', usage: {} }] }
    expect(verdict({}, r)).toMatchObject({ kind: 'unsure', why: expect.stringMatching(/Not read: h:2/) })
    expect(usageSource(r)).toBe('Use is the sum of 1 of 2 members: h:1.')
    expect(verdict({ ops: 0, since: daysAgo(90) }, null)).toMatchObject({ kind: 'unsure' })
  })
  it('does not call a hidden index unused', () => {
    expect(verdict({ hidden: true }, one(0, daysAgo(90)))).toMatchObject({ kind: 'unsure', why: expect.stringMatching(/hidden/) })
  })
})

describe('memberConfig', () => {
  it('reads member addresses', () => {
    expect(parseHostPort('db1.example.net:27018')).toEqual({ host: 'db1.example.net', port: 27018 })
    expect(parseHostPort('db1')).toEqual({ host: 'db1', port: 27017 })
    expect(parseHostPort('[::1]:27019')).toEqual({ host: '::1', port: 27019 })
  })
  it('keeps how to log in and drops what finds the other members', () => {
    const cfg = parseUri('mongodb://ann:pw@h1:1,h2:2/shop?replicaSet=rs0&tls=true&readPreference=secondary&authSource=users&maxStalenessSeconds=120&comment=x')
    const m = memberConfig(cfg, 'h2:2')
    expect(m).toMatchObject({ mode: 'standalone', directConnection: true, hosts: [{ host: 'h2', port: 2 }], auth: { username: 'ann', password: 'pw', authSource: 'users' }, tls: { enabled: true } })
    expect(m.replicaSet).toBeUndefined()
    expect(m.options.readPreference).toBe('primaryPreferred')
    expect(m.options.extra ?? '').not.toMatch(/maxStaleness/)
  })
  it('works for connection strings and for SRV addresses', () => {
    expect(memberConfig({ ...newConnectionConfig(), mode: 'uri', uri: 'mongodb://ann:pw@h1:1,h2:2/?replicaSet=rs0' }, 'h1:1')).toMatchObject({ mode: 'standalone', auth: { username: 'ann', password: 'pw' }, hosts: [{ host: 'h1', port: 1 }] })
    const srv = parseUri('mongodb+srv://ann:pw@cluster0.example.net/')
    expect(memberConfig(srv, 'shard-00-01.example.net:27017')).toMatchObject({ mode: 'standalone', srvHost: undefined, tls: { enabled: true }, auth: { authSource: 'admin' } })
  })
})

describe('indexUsageReport', () => {
  let set: MongoMemoryReplSet
  let client: MongoClient
  beforeAll(async () => {
    set = await MongoMemoryReplSet.create({ replSet: { count: 2 } })
    client = await MongoClient.connect(set.getUri(), { writeConcern: { w: 2 } })
    const c = client.db('shop').collection('orders')
    await c.insertMany([{ a: 1, b: 1 }, { a: 2, b: 2 }])
    await c.createIndexes([{ key: { a: 1 } }, { key: { b: 1 } }])
    await c.find({ a: 1 }).toArray()
    for (let i = 0; i < 3; i++) await c.find({ b: 1 }, { readPreference: 'secondary' }).toArray()
  }, 120_000)
  afterAll(async () => {
    await client?.close()
    await set?.stop()
  })
  it('reads every member of a replica set', async () => {
    const r = await indexUsageReport(client, 'shop', 'orders', memberReader(parseUri(set.getUri())))
    expect(r.topology).toBe('replicaSet')
    expect(r.members.map((m) => [m.error, m.connected, m.state]).sort()).toEqual([[undefined, false, 'secondary'], [undefined, true, 'primary']].sort())
    expect(totalUsage('a_1', r)).toMatchObject({ ops: 1, members: 2 })
    expect(totalUsage('b_1', r)).toMatchObject({ ops: 3, members: 2 })
    expect(r.members.find((m) => m.state === 'primary')!.usage.b_1.ops).toBe(0)
  })
  it('names members it could not read, and falls back to its own', async () => {
    const real = memberReader(parseUri(set.getUri()))
    const primary = String((await client.db('admin').command({ hello: 1 })).me)
    const half = await indexUsageReport(client, 'shop', 'orders', (h, f) => (h === primary ? real(h, f) : Promise.reject(new Error('unreachable'))))
    expect(half.members.filter((m) => m.error)).toMatchObject([{ error: 'unreachable' }])
    const none = await indexUsageReport(client, 'shop', 'orders', () => Promise.reject(new Error('unreachable')))
    expect(none.members.filter((m) => !m.error)).toMatchObject([{ host: primary, state: 'primary' }])
    expect(none.members).toHaveLength(2)
  })
  it('reads the shard key on a cluster', async () => {
    const mongos = {
      db: (d: string) => ({
        command: async () => ({ msg: 'isdbgrid' }),
        collection: () => ({
          aggregate: () => ({ toArray: async () => [{ name: 'a_1', host: 's1:1', shard: 's1', accesses: { ops: 2 } }, { name: 'a_1', host: 's2:1', shard: 's2', accesses: { ops: 3 } }] }),
          findOne: async () => (d === 'config' ? { _id: 'shop.orders', key: { a: 1 } } : null)
        })
      })
    } as unknown as MongoClient
    const r = await indexUsageReport(mongos, 'shop', 'orders')
    expect(r).toMatchObject({ topology: 'sharded', shardKey: { a: 1 }, members: [{ shard: 's1' }, { shard: 's2' }] })
    expect(totalUsage('a_1', r)!.ops).toBe(5)
  })
})
