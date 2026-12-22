import { Code } from 'mongodb'
import type { Document, MongoClient } from 'mongodb'
import type { Doc } from '@shared/api'
import { shellText } from '@shared/bsonValue'
import { MAX_RESULT_DOCS } from '@shared/pipeline'
import type { MapReduceRequest, MapReduceResult, StoredFunction } from '@shared/serverCode'
import { parseFunction } from './mapReduceConvert'
import { RAW_TYPES } from './ops'
import type { RunOptions } from './runs'

const SYSTEM_JS = 'system.js'

const codeOf = (v: unknown): string | null => {
  const c = v as { _bsontype?: string; code?: unknown } | null
  return c && typeof c === 'object' && c._bsontype === 'Code' ? String(c.code) : null
}

const describe = (d: Document): StoredFunction => {
  const code = codeOf(d.value)
  return { name: String(d._id), code: code ?? shellText(d.value), isFunction: code !== null }
}

/** Functions kept in a database for `$where`, `$function` and map-reduce. */
export async function storedFunctions(client: MongoClient, db: string): Promise<StoredFunction[]> {
  const docs = await client.db(db).collection(SYSTEM_JS).find({}, RAW_TYPES).sort({ _id: 1 }).toArray()
  return docs.map(describe)
}

/** Creates a function, or changes it when it is still as `was`. */
export async function saveFunction(client: MongoClient, db: string, name: string, code: string, was: string | null): Promise<void> {
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) throw new Error('The name must be a JavaScript name: letters, digits, _ and $')
  parseFunction(code, name)
  const c = client.db(db).collection<{ _id: string; value: unknown }>(SYSTEM_JS)
  if (was === null) {
    try {
      await c.insertOne({ _id: name, value: new Code(code) })
    } catch (e) {
      if ((e as { code?: number }).code === 11000) throw new Error(`There is already a function named ${name}`)
      throw e
    }
    return
  }
  // Compared here and again by the server, which also covers a change in between.
  const now = await c.findOne({ _id: name }, RAW_TYPES)
  if (!now) throw new Error(`${name} was deleted in the meantime`)
  if (codeOf(now.value) !== was) throw new Error(`${name} was changed by someone else in the meantime. Refresh to see it.`)
  const r = await c.updateOne({ _id: name, value: now.value }, { $set: { value: new Code(code) } })
  if (!r.matchedCount) throw new Error(`${name} was changed by someone else in the meantime. Refresh to see it.`)
}

export async function deleteFunction(client: MongoClient, db: string, name: string): Promise<void> {
  const r = await client.db(db).collection<{ _id: string }>(SYSTEM_JS).deleteOne({ _id: name })
  if (!r.deletedCount) throw new Error(`${name} was already deleted`)
}

export async function runMapReduce(client: MongoClient, db: string, coll: string, req: MapReduceRequest, run: RunOptions = {}): Promise<MapReduceResult> {
  parseFunction(req.map, 'Map')
  parseFunction(req.reduce, 'Reduce')
  if (req.finalize?.trim()) parseFunction(req.finalize, 'Finalize')
  const { out } = req
  if (out.kind !== 'inline' && !out.coll.trim()) throw new Error('Name the collection for the result')
  const command: Document = {
    mapReduce: coll,
    map: new Code(req.map),
    reduce: new Code(req.reduce),
    ...(req.finalize?.trim() ? { finalize: new Code(req.finalize) } : {}),
    ...(req.query && Object.keys(req.query).length ? { query: req.query } : {}),
    ...(req.sort && Object.keys(req.sort).length ? { sort: req.sort } : {}),
    ...(req.limit ? { limit: req.limit } : {}),
    out: out.kind === 'inline' ? { inline: 1 } : { [out.kind]: out.coll, ...(out.db && out.db !== db ? { db: out.db } : {}) },
    ...(run.maxTimeMS ? { maxTimeMS: run.maxTimeMS } : {}),
    ...(run.comment ? { comment: run.comment } : {})
  }
  const t0 = performance.now()
  const r = await client.db(db).command(command, { ...RAW_TYPES, ...(run.signal ? { signal: run.signal } : {}) })
  const docs = (r.results ?? []) as Doc[]
  return { docs: docs.slice(0, MAX_RESULT_DOCS), truncated: docs.length > MAX_RESULT_DOCS, ms: Math.round(performance.now() - t0) }
}
