import type { MongoClient } from 'mongodb'
import type { Doc } from '@shared/api'
import { searchIndexInfo } from '@shared/searchIndexes'
import type { SearchIndexList, SearchIndexType } from '@shared/searchIndexes'

const NOT_HERE = 'This server has no search indexes. They need MongoDB Atlas, or a server set up with the search process (mongot).'

/** The server does not know the commands, or knows them without a search process behind it. */
export function isSearchUnsupported(e: unknown): boolean {
  const { code, codeName, message = '' } = (e ?? {}) as { code?: number; codeName?: string; message?: string }
  return code === 31082 || code === 40324 || code === 59 || codeName === 'SearchNotEnabled' || codeName === 'CommandNotFound' || /requires additional configuration|Unrecognized pipeline stage name|no such c(om)?m(an)?d|\$listSearchIndexes.*not (allowed|supported)/i.test(message)
}

const plainError = (e: unknown): Error => (isSearchUnsupported(e) ? new Error(NOT_HERE) : (e as Error))

export async function listSearchIndexes(client: MongoClient, db: string, coll: string): Promise<SearchIndexList> {
  try {
    const list = await client.db(db).collection(coll).aggregate([{ $listSearchIndexes: {} }], { maxTimeMS: 30_000 }).toArray()
    return { supported: true, indexes: list.map((d) => searchIndexInfo(d as Doc)).sort((a, b) => a.name.localeCompare(b.name)) }
  } catch (e) {
    if (isSearchUnsupported(e)) return { supported: false, reason: NOT_HERE }
    throw e
  }
}

export async function createSearchIndex(client: MongoClient, db: string, coll: string, name: string, type: SearchIndexType, definition: Doc): Promise<void> {
  if (!name.trim()) throw new Error('Index name is required')
  // Servers before vector search refuse the field `type`, so the default is left out.
  const index = { name: name.trim(), ...(type === 'search' ? {} : { type }), definition }
  try {
    await client.db(db).command({ createSearchIndexes: coll, indexes: [index] })
  } catch (e) {
    throw plainError(e)
  }
}

export async function updateSearchIndex(client: MongoClient, db: string, coll: string, name: string, definition: Doc): Promise<void> {
  try {
    await client.db(db).command({ updateSearchIndex: coll, name, definition })
  } catch (e) {
    throw plainError(e)
  }
}

export async function dropSearchIndex(client: MongoClient, db: string, coll: string, name: string): Promise<void> {
  try {
    await client.db(db).command({ dropSearchIndex: coll, name })
  } catch (e) {
    throw plainError(e)
  }
}
