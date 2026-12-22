import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import type { Doc } from '@shared/api'
import { definitionProblems, isSettling, SEARCH_TEMPLATES, searchIndexInfo, statusText } from '@shared/searchIndexes'
import { createSearchIndex, dropSearchIndex, listSearchIndexes, updateSearchIndex } from '../src/main/mongo/searchIndexes'
import { readOnlyClient } from '../src/main/mongo/readOnly'

/** Stands in for a server with search: no such server is available to the tests. Answers follow MongoDB's documentation. */
class SearchServer {
  indexes: Doc[] = []
  sent: Doc[] = []
  fail?: { code: number; message: string }
  client(): MongoClient {
    const command = async (c: Doc): Promise<Doc> => {
      this.sent.push(c)
      if (this.fail) throw Object.assign(new Error(this.fail.message), { code: this.fail.code })
      const op = Object.keys(c)[0]
      if (op === 'createSearchIndexes') {
        const [ix] = c.indexes as Doc[]
        this.indexes.push({ id: String(this.indexes.length + 1), name: ix.name, type: ix.type ?? 'search', status: 'PENDING', queryable: false, latestDefinition: ix.definition })
      } else if (op === 'updateSearchIndex') Object.assign(this.indexes.find((i) => i.name === c.name)!, { latestDefinition: c.definition, status: 'BUILDING' })
      else if (op === 'dropSearchIndex') this.indexes = this.indexes.filter((i) => i.name !== c.name)
      return { ok: 1 }
    }
    const aggregate = (): { toArray: () => Promise<Doc[]> } => ({
      toArray: async () => {
        if (this.fail) throw Object.assign(new Error(this.fail.message), { code: this.fail.code })
        return structuredClone(this.indexes)
      }
    })
    return { db: () => ({ command, collection: () => ({ aggregate }) }) } as unknown as MongoClient
  }
}

describe('definitions', () => {
  it('has templates without mistakes', () => {
    for (const t of SEARCH_TEMPLATES) expect(definitionProblems(t.type, t.definition), t.id).toEqual([])
  })
  it('finds mistakes', () => {
    expect(definitionProblems('search', [])).toHaveLength(1)
    expect(definitionProblems('search', {})[0]).toMatch(/mappings/)
    expect(definitionProblems('search', { mappings: { dynamic: false } })[0]).toMatch(/No field/)
    expect(definitionProblems('search', { fields: [] })[0]).toMatch(/vector search/)
    expect(definitionProblems('vectorSearch', { fields: [] })).toHaveLength(1)
    expect(definitionProblems('vectorSearch', { fields: [{ type: 'filter', path: 'a' }] })[0]).toMatch(/hold vectors/)
    expect(definitionProblems('vectorSearch', { fields: [{ type: 'vector', path: '', numDimensions: 1.5, similarity: 'x' }] })).toHaveLength(3)
  })
})

describe('status', () => {
  it('reads messages and staged definitions of the hosts', () => {
    const i = searchIndexInfo({
      id: 'x',
      name: 'default',
      status: 'READY',
      queryable: true,
      latestDefinition: { mappings: { dynamic: true } },
      latestDefinitionVersion: { version: 1, createdAt: new Date(5) },
      statusDetail: [{ hostname: 'a', status: 'READY', mainIndex: { status: 'READY' }, stagedIndex: { status: 'BUILDING', message: 'copying' } }]
    })
    expect(i).toMatchObject({ type: 'search', updating: true, message: 'copying', createdAt: new Date(5) })
    expect(statusText(i)).toBe('Ready, new definition is building')
    expect(isSettling(i)).toBe(true)
    expect(statusText(searchIndexInfo({ name: 'v', type: 'vectorSearch', status: 'FAILED', queryable: false }))).toBe('Failed')
    expect(statusText(searchIndexInfo({ name: 'v', status: 'SOMETHING_NEW' }))).toBe('SOMETHING_NEW')
  })
})

describe('commands against a simulated search server', () => {
  it('creates, lists, changes and deletes', async () => {
    const s = new SearchServer()
    const c = s.client()
    await createSearchIndex(c, 'db', 'coll', ' text ', 'search', { mappings: { dynamic: true } })
    await createSearchIndex(c, 'db', 'coll', 'emb', 'vectorSearch', SEARCH_TEMPLATES[3].definition)
    expect(s.sent[0]).toEqual({ createSearchIndexes: 'coll', indexes: [{ name: 'text', definition: { mappings: { dynamic: true } } }] })
    expect(s.sent[1]).toMatchObject({ indexes: [{ name: 'emb', type: 'vectorSearch' }] })
    const l = await listSearchIndexes(c, 'db', 'coll')
    expect(l).toMatchObject({ supported: true, indexes: [{ name: 'emb', type: 'vectorSearch', status: 'PENDING' }, { name: 'text', type: 'search' }] })
    await updateSearchIndex(c, 'db', 'coll', 'text', { mappings: { dynamic: false, fields: { a: { type: 'token' } } } })
    expect(Object.entries(s.sent[2])[0]).toEqual(['updateSearchIndex', 'coll'])
    await dropSearchIndex(c, 'db', 'coll', 'emb')
    expect(s.sent[3]).toEqual({ dropSearchIndex: 'coll', name: 'emb' })
    expect(await listSearchIndexes(c, 'db', 'coll')).toMatchObject({ indexes: [{ name: 'text', status: 'BUILDING' }] })
    await expect(createSearchIndex(c, 'db', 'coll', ' ', 'search', {})).rejects.toThrow(/required/)
  })
  it('passes on other errors, such as missing rights', async () => {
    const s = new SearchServer()
    s.fail = { code: 13, message: 'not authorized on db to execute command' }
    await expect(listSearchIndexes(s.client(), 'db', 'coll')).rejects.toThrow(/not authorized/)
    s.fail = { code: 31082, message: 'x' }
    expect(await listSearchIndexes(s.client(), 'db', 'coll')).toMatchObject({ supported: false })
  })
})

describe('a server without search', () => {
  let mongod: MongoMemoryServer
  let client: MongoClient
  beforeAll(async () => {
    mongod = await MongoMemoryServer.create()
    client = await MongoClient.connect(mongod.getUri())
    await client.db('db').collection('coll').insertOne({ a: 1 })
  }, 120_000)
  afterAll(async () => {
    await client?.close()
    await mongod?.stop()
  })
  it('is recognised by its real answers', async () => {
    expect(await listSearchIndexes(client, 'db', 'coll')).toMatchObject({ supported: false, reason: expect.stringMatching(/Atlas/) })
    await expect(createSearchIndex(client, 'db', 'coll', 'x', 'search', { mappings: { dynamic: true } })).rejects.toThrow(/Atlas/)
  })
  it('refuses every change on a read-only connection', async () => {
    const ro = readOnlyClient(client, () => 'prod')
    await expect(createSearchIndex(ro, 'db', 'coll', 'x', 'search', { mappings: { dynamic: true } })).rejects.toThrow(/read-only/)
    await expect(updateSearchIndex(ro, 'db', 'coll', 'x', {})).rejects.toThrow(/read-only/)
    await expect(dropSearchIndex(ro, 'db', 'coll', 'x')).rejects.toThrow(/read-only/)
    expect(await listSearchIndexes(ro, 'db', 'coll')).toMatchObject({ supported: false })
  })
})
