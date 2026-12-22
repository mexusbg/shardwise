import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { buildCollection, collectionNameProblem, createCollectionShell, createViewShell, emptyCollectionForm, featureProblem } from '@shared/collectionForm'
import type { CollectionForm } from '@shared/collectionForm'
import { createCollection, listCollections } from '../src/main/mongo/ops'
import { createView } from '../src/main/mongo/aggregation'
import { readOnlyClient } from '../src/main/mongo/readOnly'

const V = { version: '8.2.6' }
const form = (p: Partial<CollectionForm>): CollectionForm => ({ ...emptyCollectionForm(), name: 'c', ...p })

describe('buildCollection', () => {
  it('sends nothing for a plain collection', () => {
    expect(buildCollection(form({}), V)).toEqual({ options: {}, errors: [] })
  })
  it('checks the name', () => {
    const existing = new Set(['orders'])
    expect(collectionNameProblem(' ', existing)).toMatch(/required/)
    expect(collectionNameProblem('a$b', existing)).toMatch(/\$/)
    expect(collectionNameProblem('system.users', existing)).toMatch(/server/)
    expect(collectionNameProblem('a.', existing)).toMatch(/dot/)
    expect(collectionNameProblem('orders', existing)).toMatch(/exists/)
    expect(collectionNameProblem('orders.items', existing)).toBeNull()
  })
  it('says what is wrong with the numbers and fields', () => {
    expect(buildCollection(form({ kind: 'capped', size: '0' }), V).errors).toEqual(['Size must be a number above 0'])
    expect(buildCollection(form({ kind: 'capped', maxDocs: '1.5' }), V).errors).toHaveLength(1)
    expect(buildCollection(form({ kind: 'timeseries', timeField: '' }), V).errors).toEqual(['Time field is required'])
    expect(buildCollection(form({ kind: 'timeseries', timeField: 'a.b' }), V).errors[0]).toMatch(/top-level/)
    expect(buildCollection(form({ kind: 'timeseries', metaField: 'timestamp' }), V).errors[0]).toMatch(/differ/)
    expect(buildCollection(form({ kind: 'clustered', expireAfter: 'x' }), V).errors[0]).toMatch(/Delete after/)
    expect(buildCollection(form({ collation: '{ strength: 2 }' }), V).errors[0]).toMatch(/locale/)
    expect(buildCollection(form({ validator: '[1]' }), V).errors).toEqual(['Validator must be a document'])
    expect(buildCollection(form({ validator: '{ a: ' }), V).errors[0]).toMatch(/^Validator: /)
  })
  it('refuses what the server version does not have', () => {
    expect(buildCollection(form({ kind: 'timeseries' }), { version: '4.4.1' }).errors[0]).toMatch(/5\.0 or newer, this server has 4\.4\.1/)
    expect(buildCollection(form({ kind: 'clustered' }), { version: '5.0.9' }).errors).toHaveLength(1)
    expect(buildCollection(form({ prePostImages: true }), { version: '5.3.0' }).errors).toHaveLength(1)
    expect(buildCollection(form({ kind: 'timeseries', granularity: 'custom' }), { version: '6.0.14' }).errors).toHaveLength(1)
    expect(featureProblem('zstd', '4.2.0')).toBeNull()
  })
  it('leaves out settings the chosen kind does not take', () => {
    const { options, errors } = buildCollection(form({ kind: 'timeseries', validator: '{ broken', prePostImages: true, size: 'x' }), V)
    expect(errors).toEqual([])
    expect(Object.keys(options)).toEqual(['timeseries'])
    expect(buildCollection(form({ kind: 'normal', expireAfter: '60' }), V).options).toEqual({})
  })
  it('writes the mongosh text', () => {
    expect(createCollectionShell('a"b', {})).toBe('db.createCollection("a\\"b")')
    expect(createCollectionShell('c', { capped: true, size: 5 }).replace(/\s+/g, ' ')).toMatch(/^db\.createCollection\("c", \{ capped: true, size: .*5/)
    expect(createViewShell('v', 'c', [], { locale: 'en' }).replace(/\s+/g, ' ')).toMatch(/^db\.createView\("v", "c", \[\s*\], \{ collation: \{ locale: .en. \} \}\)$/)
  })
})

describe('creating on a server', () => {
  let mongod: MongoMemoryServer
  let client: MongoClient
  const DB = 'made'
  beforeAll(async () => {
    mongod = await MongoMemoryServer.create()
    client = await MongoClient.connect(mongod.getUri())
  }, 120_000)
  afterAll(async () => {
    await client?.close()
    await mongod?.stop()
  })
  const make = async (p: Partial<CollectionForm> & { name: string }): Promise<Record<string, unknown>> => {
    const b = buildCollection(form(p), V)
    expect(b.errors).toEqual([])
    await createCollection(client, DB, p.name, b.options)
    const [info] = await client.db(DB).listCollections({ name: p.name }).toArray()
    return info as unknown as Record<string, unknown>
  }

  it('creates every kind the dialog offers', async () => {
    expect(await make({ name: 'capped', kind: 'capped', size: '1.5', sizeUnit: 'MB', maxDocs: '10' })).toMatchObject({ options: { capped: true, size: 1572864, max: 10 } })
    expect(await make({ name: 'ts', kind: 'timeseries', timeField: 'at', metaField: 'sensor', granularity: 'minutes', expireAfter: '86400', compression: 'zlib', collation: "{ locale: 'bg' }" })).toMatchObject({
      type: 'timeseries',
      options: { expireAfterSeconds: 86400, timeseries: { timeField: 'at', metaField: 'sensor', granularity: 'minutes' }, collation: { locale: 'bg' } }
    })
    expect(await make({ name: 'ts2', kind: 'timeseries', granularity: 'custom', bucketSeconds: '900' })).toMatchObject({ options: { timeseries: { bucketMaxSpanSeconds: 900, bucketRoundingSeconds: 900 } } })
    expect(await make({ name: 'clustered', kind: 'clustered', expireAfter: '60' })).toMatchObject({ options: { clusteredIndex: { key: { _id: 1 } }, expireAfterSeconds: 60 } })
    expect(
      await make({ name: 'strict', validator: "{ $jsonSchema: { required: ['a'] } }", validationLevel: 'moderate', validationAction: 'warn', prePostImages: true, compression: 'zstd', collation: "{ locale: 'en', strength: 2 }" })
    ).toMatchObject({
      options: {
        validator: { $jsonSchema: { required: ['a'] } },
        validationLevel: 'moderate',
        validationAction: 'warn',
        changeStreamPreAndPostImages: { enabled: true },
        storageEngine: { wiredTiger: { configString: 'block_compressor=zstd' } },
        collation: { locale: 'en', strength: 2 }
      }
    })
    const stats = await client.db(DB).command({ collStats: 'strict' })
    expect(stats.wiredTiger.creationString).toMatch(/block_compressor=zstd/)
  })

  it('creates a view with a collation, and nothing on a read-only connection', async () => {
    await createView(client, DB, 'v', 'strict', [{ $match: { a: 1 } }], { locale: 'en' })
    expect((await listCollections(client, DB)).find((c) => c.name === 'v')?.type).toBe('view')
    const ro = readOnlyClient(client, () => 'prod')
    await expect(createCollection(ro, DB, 'no', { capped: true, size: 4096 })).rejects.toThrow(/read-only/)
    await expect(createView(ro, DB, 'no', 'strict', [])).rejects.toThrow(/read-only/)
  })
})
