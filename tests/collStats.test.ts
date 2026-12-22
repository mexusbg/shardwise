import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { mergeStorageStats, sortStats, statsCsv, totalStats } from '@shared/collStats'
import type { CollStats } from '@shared/collStats'
import { collectionStats } from '../src/main/mongo/collStats'

describe('numbers of a collection', () => {
  it('adds up the shards', () => {
    const s = mergeStorageStats('orders', [
      { shard: 'a', storageStats: { count: 30, size: 3000, storageSize: 1000, freeStorageSize: 10, totalIndexSize: 50, indexSizes: { _id_: 30, x_1: 20 } } },
      { shard: 'b', storageStats: { count: 10, size: 1000, storageSize: 500, freeStorageSize: 0, totalIndexSize: 30, indexSizes: { _id_: 30 } } }
    ])
    expect(s).toMatchObject({ documents: 40, avgSize: 100, dataSize: 4000, storageSize: 1500, freeSize: 10, indexSize: 80, sharded: true, indexes: [{ name: '_id_', size: 60 }, { name: 'x_1', size: 20 }] })
    expect(s.shards).toEqual([{ shard: 'a', documents: 30, dataSize: 3000, storageSize: 1000 }, { shard: 'b', documents: 10, dataSize: 1000, storageSize: 500 }])
  })
  it('sorts with unknown numbers last, totals and writes CSV', () => {
    const rows: CollStats[] = [
      { name: 'a', kind: 'collection', documents: 5, dataSize: 10, indexes: [{ name: '_id_' }] },
      { name: '=b', kind: 'collection', missing: 'not allowed, sorry' },
      { name: 'c', kind: 'capped', documents: 50, dataSize: 1, indexes: [{ name: '_id_', size: 7 }, { name: 'x', size: 3 }] }
    ]
    expect(sortStats(rows, 'documents', true).map((r) => r.name)).toEqual(['c', 'a', '=b'])
    expect(sortStats(rows, 'documents', false).map((r) => r.name)).toEqual(['a', 'c', '=b'])
    expect(sortStats(rows, 'indexCount', true).map((r) => r.name)).toEqual(['c', 'a', '=b'])
    expect(totalStats(rows)).toMatchObject({ documents: 55, dataSize: 11, indexCount: 3 })
    const csv = statsCsv('shop', rows).split('\r\n')
    expect(csv[0]).toMatch(/^database,collection,kind,documents,/)
    expect(csv[2]).toBe(`shop,'=b,collection,,,,,,,,,,,,"not allowed, sorry"`)
    expect(csv[3]).toContain('_id_=7; x=3')
  })
})

describe('from a server', () => {
  let mongod: MongoMemoryServer
  let admin: MongoClient
  let limited: MongoClient
  const DB = 'numbers'
  beforeAll(async () => {
    mongod = await MongoMemoryServer.create({ auth: { enable: true, customRootName: 'root', customRootPwd: 'test-only' } })
    admin = await MongoClient.connect(mongod.getUri(), { auth: { username: 'root', password: 'test-only' } })
    const db = admin.db(DB)
    await db.collection('things').insertMany(Array.from({ length: 200 }, (_, i) => ({ i, text: 'x'.repeat(100) })))
    await db.collection('things').createIndex({ i: 1 })
    await db.createCollection('log', { capped: true, size: 8192, max: 5 })
    await db.createCollection('ts', { timeseries: { timeField: 'at', metaField: 'm' } })
    await db.collection('ts').insertMany([1, 2, 3].map((i) => ({ at: new Date(i * 1000), m: 1, v: i })))
    await db.command({ createRole: 'finder', privileges: [{ resource: { db: DB, collection: '' }, actions: ['find', 'listIndexes'] }], roles: [] })
    await db.command({ createUser: 'limited', pwd: 'test-only', roles: ['finder'] })
    limited = await MongoClient.connect(mongod.getUri(), { auth: { username: 'limited', password: 'test-only' }, authSource: DB })
  }, 120_000)
  afterAll(async () => {
    await limited?.close()
    await admin?.close()
    await mongod?.stop()
  })

  it('reads sizes, indexes and kinds', async () => {
    const s = await collectionStats(admin, DB, 'things')
    expect(s).toMatchObject({ kind: 'collection', documents: 200, compression: 'snappy' })
    expect(s.estimated).toBeUndefined()
    expect(s.avgSize).toBeGreaterThan(100)
    expect(s.dataSize).toBe(s.avgSize! * 200)
    expect(s.indexes!.map((i) => i.name).sort()).toEqual(['_id_', 'i_1'])
    expect(s.indexSize).toBeGreaterThan(0)
    expect(s.freeSize).toBeGreaterThanOrEqual(0)
    expect(s.missing).toBeUndefined()
    expect(await collectionStats(admin, DB, 'log')).toMatchObject({ kind: 'capped', capped: { size: 8192, max: 5 } })
    expect(await collectionStats(admin, DB, 'ts')).toMatchObject({ kind: 'timeseries', documents: 3, estimated: true, buckets: 1 })
  })
  it('says what is missing with fewer rights', async () => {
    const s = await collectionStats(limited, DB, 'things')
    expect(s).toMatchObject({ documents: 200, estimated: true, denied: true, missing: expect.stringMatching(/collStats/) })
    expect(s.dataSize).toBeUndefined()
    expect(s.indexes!.map((i) => i.name).sort()).toEqual(['_id_', 'i_1'])
  })
})
