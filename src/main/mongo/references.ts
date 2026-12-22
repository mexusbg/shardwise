import type { Document, Filter, MongoClient } from 'mongodb'
import { bsonTypeOf, isPlainDoc } from '@shared/bsonValue'
import { otherForm, REFERRER_MAX, referrerFilter, refStem, SMALL_COLLECTION, suggestTargets } from '@shared/references'
import type { RefFind, RefFindResult, Referrer, ReferrerReport } from '@shared/references'
import type { ReferencesApi } from '@shared/referencesApi'
import type { RunRef } from '@shared/queryRuns'
import { RAW_TYPES } from './ops'
import type { QueryRuns, RunOptions } from './runs'

/** Collections searched at the same time. */
const PARALLEL = 6
/** Longest time for one collection, so that a slow one does not hold up the others. */
const ONE_MS = 10_000
/** Documents read per collection to learn which fields hold ids. */
const SAMPLE = 100
const MAX_IDS = 1000

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))

async function each<T>(items: readonly T[], signal: AbortSignal | undefined, fn: (x: T) => Promise<void>): Promise<void> {
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      signal?.throwIfAborted()
      await fn(items[next++])
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker))
}

const limits = (o: RunOptions): { signal?: AbortSignal; comment?: string; maxTimeMS: number } => ({
  maxTimeMS: Math.min(o.maxTimeMS || ONE_MS, ONE_MS),
  ...(o.signal ? { signal: o.signal } : {}),
  ...(o.comment ? { comment: o.comment } : {})
})

/** One search by _id per collection, which every collection has an index for. */
export async function findReference(client: MongoClient, req: RefFind, o: RunOptions = {}): Promise<RefFindResult> {
  const ids = req.ids.slice(0, MAX_IDS).flatMap((id) => [id, otherForm(id)].filter((x) => x !== undefined))
  const out: RefFindResult = { hits: [], failed: [] }
  if (!ids.length) return out
  await each(req.places, o.signal, async ({ db, coll }) => {
    try {
      const found = await client
        .db(db)
        .collection(coll)
        .find({ _id: { $in: ids } } as unknown as Filter<Document>, { projection: { _id: 1 }, ...RAW_TYPES, ...limits(o) })
        .toArray()
      if (found.length) out.hits.push({ db, coll, ids: found.map((d) => d._id as unknown) })
    } catch (e) {
      o.signal?.throwIfAborted()
      out.failed.push({ coll, error: message(e) })
    }
  })
  const place = new Map(req.places.map((p, i) => [`${p.db}\0${p.coll}`, i]))
  out.hits.sort((a, b) => place.get(`${a.db}\0${a.coll}`)! - place.get(`${b.db}\0${b.coll}`)!)
  return out
}

/**
 * Fields of a sample that may refer to the document: those with a value of the type of its _id, or its text form.
 * Texts and numbers are everywhere, so for them the name of the field has to point to the collection as well.
 */
export function refFields(docs: readonly Document[], coll: string, id: unknown): Pick<Referrer, 'field' | 'value' | 'ref'>[] {
  const type = bsonTypeOf(id)
  const other = otherForm(id)
  const telling = type === 'objectId' || type === 'uuid'
  const numeric = ['int', 'long', 'double', 'decimal']
  const fields = new Map<string, unknown>()
  const refs = new Set<string>()
  const dbRef = (path: string, target: unknown): void => {
    if (target !== coll) return
    fields.set(`${path}.$id`, id)
    refs.add(`${path}.$id`)
  }
  const visit = (v: unknown, path: string, depth: number): void => {
    if (depth > 12) return
    if (Array.isArray(v)) return v.slice(0, 50).forEach((x) => visit(x, path, depth + 1))
    if (bsonTypeOf(v) === 'dbref') return dbRef(path, (v as { collection: string }).collection)
    if (isPlainDoc(v)) {
      if (typeof v.$ref === 'string' && '$id' in v) return dbRef(path, v.$ref)
      // A name with a dot or a leading $ cannot be written as a path.
      for (const [k, x] of Object.entries(v)) if (k && !k.includes('.') && !k.startsWith('$')) visit(x, path ? `${path}.${k}` : k, depth + 1)
      return
    }
    if (!path || path === '_id') return
    const t = bsonTypeOf(v)
    const named = (): boolean => refStem(path).length > 1 && suggestTargets(path, [coll]).length > 0
    if (telling ? t === type : t === type || (numeric.includes(t) && numeric.includes(type))) {
      if (telling || named()) fields.set(path, id)
    } else if (other !== undefined && !fields.has(path) && t === bsonTypeOf(other) && (t === 'objectId' || /^[0-9a-f]{24}$/i.test(String(v)))) fields.set(path, other)
  }
  for (const d of docs) visit(d, '', 0)
  return [...fields].map(([field, value]) => ({ field, value, ...(refs.has(field) ? { ref: coll } : {}) }))
}

export async function findReferrers(client: MongoClient, db: string, coll: string, id: unknown, collections: readonly string[], o: RunOptions = {}): Promise<ReferrerReport> {
  const out: ReferrerReport = { fields: [], searched: 0, failed: [] }
  await each(collections, o.signal, async (name) => {
    try {
      const c = client.db(db).collection(name)
      const size = await c.estimatedDocumentCount(limits(o))
      out.searched++
      if (!size) return
      // The first documents show the old fields, the last ones the new.
      const read = (dir: 1 | -1): Promise<Document[]> => c.find({}, { ...RAW_TYPES, ...limits(o), sort: { _id: dir }, limit: SAMPLE / 2 }).toArray()
      const fields = refFields([...(await read(1)), ...(await read(-1))], coll, id)
      if (!fields.length) return
      const indexes = await c.listIndexes().toArray()
      // A partial index does not answer every search, a hidden one none.
      const first = new Set<string>()
      for (const i of indexes) {
        const [key, kind] = Object.entries(i.key as Document)[0]
        if (!i.partialFilterExpression && !i.hidden && (typeof kind !== 'string' || kind === 'hashed')) first.add(key)
      }
      for (const f of fields) {
        const row: Referrer = { coll: name, ...f, indexed: first.has(f.field), size }
        if (row.indexed || size <= SMALL_COLLECTION) {
          try {
            // The document itself does not count.
            const self = name === coll ? { _id: { $ne: id } } : {}
            row.count = await c.countDocuments({ ...referrerFilter(f), ...self } as Filter<Document>, { ...limits(o), limit: REFERRER_MAX })
          } catch (e) {
            o.signal?.throwIfAborted()
            row.error = message(e)
          }
        }
        out.fields.push(row)
      }
    } catch (e) {
      o.signal?.throwIfAborted()
      out.failed.push({ coll: name, error: message(e) })
    }
  })
  // Found first, then those still to be searched, then the empty ones.
  const rank = (r: Referrer): number => (r.count ? 0 : r.count === undefined ? 1 : 2)
  out.fields.sort((a, b) => rank(a) - rank(b) || a.coll.localeCompare(b.coll) || a.field.localeCompare(b.field))
  return out
}

type Handlers = { [K in keyof ReferencesApi]: (...args: Parameters<ReferencesApi[K]>) => Promise<ReturnType<ReferencesApi[K]>> }

export function referenceHandlers(runs: QueryRuns, client: (connId: string) => MongoClient, timeout: (connId: string) => Promise<number>): Handlers {
  const run = async <T>(connId: string, ref: RunRef | undefined, fn: (o: RunOptions) => Promise<T>): Promise<T> => runs.run(connId, ref, await timeout(connId), fn)
  return {
    findReference: (connId, req, ref) => run(connId, ref, (o) => findReference(client(connId), req, o)),
    findReferrers: (connId, db, coll, id, collections, ref) => run(connId, ref, (o) => findReferrers(client(connId), db, coll, id, collections, o))
  }
}
