import { createHash } from 'crypto'
import { MongoBulkWriteError } from 'mongodb'
import type { Collection, Document, Filter, FindCursor } from 'mongodb'
import { asBuffer, MAX_RAW_BATCH_BYTES } from '../mongo/rawBson'
import { docVal, document, element, elements, encode, keysText, LIST, RawValue, T, valOf, valueAt, valuesAt } from './raw'
import type { Val } from './raw'

/** Reads and writes of Diff & Sync, all with raw BSON. */

export const hash = (b: Buffer): Buffer => createHash('sha1').update(b).digest()

export const asRaw = (d: unknown): Buffer => asBuffer(d as Uint8Array)
const ID = [Buffer.from('_id')]
/** The `_id` of a document; null when it has none (a view can leave it out). */
export function idOf(doc: Buffer): Val | null {
  // Nearly always the first element.
  if (doc.length > 9 && doc.toString('latin1', 5, 9) === '_id\0') {
    const v = valueAt(doc, ID)
    return v === LIST ? null : v
  }
  const e = elements(doc).find((x) => x.name === '_id')
  return e ? { type: e.type, buf: e.buf, at: e.at, end: e.end } : null
}
export const valKey = (v: Val): string => `${v.type}:${v.buf.toString('latin1', v.at, v.end)}`

export const rawFind = (coll: Collection<Document>, filter: Document, o: Document = {}): FindCursor<Buffer> => coll.find(filter as Filter<Document>, { ...o, raw: true }) as unknown as FindCursor<Buffer>

/** Batches of items whose documents stay within one message together. */
export function* portions<X>(items: X[], size: (x: X) => number, max = 500): Generator<X[]> {
  let part: X[] = []
  let bytes = 0
  for (const x of items) {
    const n = size(x)
    if (part.length && (part.length >= max || bytes + n > MAX_RAW_BATCH_BYTES)) {
      yield part
      part = []
      bytes = 0
    }
    part.push(x)
    bytes += n
  }
  if (part.length) yield part
}

/** Current documents by the bytes of their `_id`. */
export async function byIds(coll: Collection<Document>, ids: Val[]): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>()
  if (!ids.length) return out
  for await (const d of rawFind(coll, { _id: { $in: ids.map((v) => new RawValue(v)) } })) {
    const doc = asRaw(d)
    const id = idOf(doc)
    if (id) out.set(valKey(id), doc)
  }
  return out
}

const equals = (v: Val): unknown => {
  // `undefined` cannot be compared with, a regular expression would be used as a pattern, null also finds missing fields.
  if (v.type === T.undefined) return { $type: 'undefined' }
  return { $eq: new RawValue(v) }
}

/** Filter for documents with these match values. */
export const keyFilter = (fields: string[], key: Val[]): Document => ({ $and: fields.map((f, i) => ({ [f]: equals(key[i]) })) })

/** Which of these match values occur in the collection (its documents outside a filter included). */
export async function existingKeys(coll: Collection<Document>, fields: string[], keys: Val[][]): Promise<Set<string>> {
  const found = new Set<string>()
  if (!keys.length) return found
  const simple = fields.length === 1 && keys.every((k) => k[0].type !== T.regex && k[0].type !== T.undefined)
  const filter = simple ? { [fields[0]]: { $in: keys.map((k) => new RawValue(k[0])) } } : { $or: keys.map((k) => keyFilter(fields, k)) }
  const projection: Document = fields.includes('_id') ? {} : { _id: 0 }
  for (const f of fields) projection[f] = 1
  const segs = fields.map((f) => f.split('.').map((s) => Buffer.from(s)))
  for await (const d of rawFind(coll, filter, { projection })) {
    const doc = asRaw(d)
    const key = segs.map((s) => valueAt(doc, s))
    if (!key.includes(LIST)) found.add(keysText(key as Val[]))
    else {
      // A list that holds the value counts as well: better leave a document alone than delete one that exists.
      const options = fields.map((f, i) => (key[i] === LIST ? valuesAt(docVal(doc), f.split('.')) : [key[i] as Val]))
      const tuples = options.reduce<Val[][]>((all, o) => all.flatMap((t) => o.map((v) => [...t, v])).slice(0, 10_000), [[]])
      for (const t of tuples) found.add(keysText(t))
    }
  }
  return found
}

export type RawOp = { op: 'insert'; doc: Buffer } | { op: 'update'; q: Buffer; u: Buffer } | { op: 'delete'; q: Buffer }

/** Filter for one document as it was read: a change in between makes the write match nothing. */
export function unchanged(doc: Buffer): Buffer {
  const id = idOf(doc)!
  // Comparing sends the whole document back; a very large one is checked by the read just before only.
  if (doc.length > GUARD_LIMIT) return document([element('_id', id)])
  const literal = document([element('$literal', docVal(doc))])
  const eq: Val = { type: T.array, buf: Buffer.alloc(0), at: 0, end: 0 }
  eq.buf = document([element('0', valOf('$$ROOT')), element('1', docVal(literal))])
  eq.end = eq.buf.length
  return document([element('_id', id), element('$expr', docVal(document([element('$eq', eq)])))])
}
const GUARD_LIMIT = 6 * 1024 * 1024
export const onlyId = (id: Val): Buffer => document([element('_id', id)])

interface BulkBatch {
  serializedOperations?: Uint8Array[]
}
interface BulkState {
  currentInsertBatch?: BulkBatch
  currentUpdateBatch?: BulkBatch
  currentRemoveBatch?: BulkBatch
}
const FALSE = valOf(false)
const ONE = element('limit', valOf(1))

export interface RawResult {
  inserted: number
  deleted: number
  matched: number
  errors: { index: number; code: number; message: string }[]
}

/**
 * Unordered bulk write of raw operations, with the driver's retries. Like `writeRaw` in mongo/rawBson.ts it swaps
 * the encoded form of placeholder operations, here also for updates and deletes with a filter.
 * Rejects when the server refused the whole write.
 */
export async function bulkRaw(coll: Collection<Document>, ops: RawOp[], bypassDocumentValidation = false): Promise<RawResult> {
  const bulk = coll.initializeUnorderedBulkOp(bypassDocumentValidation ? { bypassDocumentValidation } : {})
  const state = (bulk as unknown as { s: BulkState }).s
  const swap = (batch: BulkBatch | undefined, bytes: Buffer): void => {
    const list = batch?.serializedOperations
    if (!list?.length) throw new Error('This version of the MongoDB driver cannot write documents as raw BSON')
    list[list.length - 1] = bytes
  }
  for (const o of ops) {
    if (o.op === 'insert') {
      bulk.insert({ _id: 0 } as Document)
      swap(state.currentInsertBatch, o.doc)
    } else if (o.op === 'update') {
      bulk.raw({ replaceOne: { filter: { _id: 0 } as Document, replacement: {} } })
      swap(state.currentUpdateBatch, document([element('q', docVal(o.q)), element('u', docVal(o.u)), element('multi', FALSE), element('upsert', FALSE)]))
    } else {
      bulk.raw({ deleteOne: { filter: { _id: 0 } as Document } })
      swap(state.currentRemoveBatch, document([element('q', docVal(o.q)), ONE]))
    }
  }
  try {
    const r = await bulk.execute()
    return { inserted: r.insertedCount, deleted: r.deletedCount, matched: r.matchedCount, errors: [] }
  } catch (e) {
    if (!(e instanceof MongoBulkWriteError)) throw e
    const list = e.writeErrors ? (Array.isArray(e.writeErrors) ? e.writeErrors : [e.writeErrors]) : []
    if (!list.length) throw e
    return {
      inserted: e.insertedCount,
      deleted: e.deletedCount,
      matched: e.matchedCount,
      errors: list.map((w) => ({ index: w.index, code: Number(w.code), message: w.errmsg ?? 'write error' }))
    }
  }
}

/** `$set` / `$unset` as raw update document. */
export function updateDoc(u: { set: { path: string; val: Val }[]; unset: string[] }): Buffer {
  const parts: Buffer[] = []
  if (u.set.length) parts.push(element('$set', docVal(document(u.set.map((s) => element(s.path, s.val))))))
  if (u.unset.length) parts.push(element('$unset', docVal(encode(Object.fromEntries(u.unset.map((p) => [p, '']))))))
  return document(parts)
}

/** `doc` with another `_id`; a document keeps its own when the match fields are others. */
export function withId(doc: Buffer, id: Val): Buffer {
  const rest = elements(doc).filter((e) => e.name !== '_id')
  return document([element('_id', id), ...rest.map((e) => e.buf.subarray(e.from, e.end))])
}
