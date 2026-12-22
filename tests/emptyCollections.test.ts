import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { countCollections, countText, emptyCollections } from '@shared/emptyCollections'
import * as ops from '../src/main/mongo/ops'
import { readOnlyClient } from '../src/main/mongo/readOnly'

describe('counting', () => {
  it('shows the estimate first, then the exact number', async () => {
    const seen: string[] = []
    const r = await countCollections(['a', 'b', 'c'], {
      estimate: async (c) => (c === 'c' ? -1 : 10),
      exact: async (c) => {
        if (c === 'a') return 1234
        throw new Error('time limit')
      }
    }, (l) => seen.push(l.map(countText).join(' | ')))
    expect(seen[0]).toMatch(/^about 10, counting…/)
    expect(r.map(countText)).toEqual(['1,234', 'about 10', 'not known'])
  })
})

describe('emptying', () => {
  let mongod: MongoMemoryServer
  let client: MongoClient
  const DB = 'empty'
  beforeAll(async () => {
    mongod = await MongoMemoryServer.create()
    client = await MongoClient.connect(mongod.getUri())
  }, 120_000)
  afterAll(async () => {
    await client?.close()
    await mongod?.stop()
  })

  it('keeps indexes and options, and goes on after a failure', async () => {
    const db = client.db(DB)
    await db.createCollection('a', { validator: { x: { $gt: 0 } } })
    await db.collection('a').insertMany([{ x: 1 }, { x: 2 }])
    await db.collection('a').createIndex({ x: 1 })
    await db.collection('b').insertOne({ x: 1 })
    await db.createCollection('v', { viewOn: 'a', pipeline: [] })
    const started: string[] = []
    const remove = (c: string): Promise<number> => ops.deleteDocuments(client, DB, c, { kind: 'all' })
    const r = await emptyCollections(['a', 'v', 'b'], remove, { onStart: (c) => started.push(c) })
    expect(r).toMatchObject({ deleted: 3, done: ['a', 'b'], skipped: [], failed: [{ coll: 'v' }] })
    expect(started).toEqual(['a', 'v', 'b'])
    expect(await db.collection('a').countDocuments()).toBe(0)
    expect((await db.collection('a').indexes()).map((i) => i.name)).toEqual(['_id_', 'x_1'])
    expect((await db.listCollections({ name: 'a' }).toArray())[0]).toMatchObject({ options: { validator: { x: { $gt: 0 } } } })
  })
  it('stops between collections and skips declined ones', async () => {
    let n = 0
    const r = await emptyCollections(['a', 'b', 'c', 'd'], async (c) => (c === 'a' ? null : (n++, 5)), { stopped: () => n >= 1 })
    expect(r).toEqual({ deleted: 5, done: ['b'], failed: [], skipped: ['a', 'c', 'd'] })
  })
  it('is refused on a read-only connection', async () => {
    const ro = readOnlyClient(client, () => 'prod')
    const r = await emptyCollections(['b'], (c) => ops.deleteDocuments(ro, DB, c, { kind: 'all' }))
    expect(r.failed[0].error).toMatch(/read-only/)
  })
})
