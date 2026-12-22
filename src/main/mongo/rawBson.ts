import type { Collection, Document } from 'mongodb'
import { BSON, ObjectId } from 'mongodb'

/**
 * Documents as the bytes the server sent. Decoding a document into a JavaScript object and encoding it again is
 * not lossless: integer-like field names move to the front, regular expressions lose options or are not valid in
 * JavaScript, DBRef-shaped values are rewritten, `undefined` becomes null, invalid UTF-8 cannot be read at all.
 * Whatever moves documents unchanged (copy) reads them with `raw: true` and writes the same bytes.
 */

/** Length of an element's value by BSON type; `at` is the offset of the value. */
export function valueLength(b: Buffer, type: number, at: number): number {
  switch (type) {
    case 0x01: // double
    case 0x09: // date
    case 0x11: // timestamp
    case 0x12: // int64
      return 8
    case 0x02: // string
    case 0x0d: // code
    case 0x0e: // symbol
      return 4 + b.readInt32LE(at)
    case 0x03: // document
    case 0x04: // array
    case 0x0f: // code with scope
      return b.readInt32LE(at)
    case 0x05: // binary
      return 5 + b.readInt32LE(at)
    case 0x06: // undefined
    case 0x0a: // null
    case 0x7f: // max key
    case 0xff: // min key
      return 0
    case 0x07: // ObjectId
      return 12
    case 0x08: // boolean
      return 1
    case 0x0b: // regular expression: two C strings
      return b.indexOf(0, b.indexOf(0, at) + 1) + 1 - at
    case 0x0c: // DBPointer
      return 4 + b.readInt32LE(at) + 12
    case 0x10: // int32
      return 4
    case 0x13: // decimal128
      return 16
    default:
      throw new Error(`Unknown BSON type 0x${type.toString(16)}`)
  }
}

export const asBuffer = (d: Uint8Array): Buffer => (Buffer.isBuffer(d) ? d : Buffer.from(d.buffer, d.byteOffset, d.byteLength))

/** The bytes of the top-level `_id` element (type, name and value), or undefined when the document has none. */
export function idElement(doc: Buffer): Buffer | undefined {
  const end = doc.readInt32LE(0) - 1
  let at = 4
  while (at < end) {
    const value = doc.indexOf(0, at + 1) + 1
    const next = value + valueLength(doc, doc[at], value)
    if (value - at === 5 && doc.toString('latin1', at + 1, value - 1) === '_id') return doc.subarray(at, next)
    at = next
  }
  return undefined
}

/** The top-level fields of a document, each with the bytes of its element. */
export function* topElements(doc: Buffer): Generator<{ name: string; element: Buffer }> {
  const end = doc.readInt32LE(0) - 1
  let at = 4
  while (at < end) {
    const value = doc.indexOf(0, at + 1) + 1
    const next = value + valueLength(doc, doc[at], value)
    yield { name: doc.toString('utf8', at + 1, value - 1), element: doc.subarray(at, next) }
    at = next
  }
}

/** A document made of already encoded elements. */
export function wrap(...elements: Buffer[]): Buffer {
  const size = elements.reduce((n, e) => n + e.length, 5)
  const head = Buffer.alloc(4)
  head.writeInt32LE(size)
  return Buffer.concat([head, ...elements, Buffer.from([0])], size)
}

/** The `_id` of a raw document for messages; undefined when it has none or it cannot be decoded. */
export function readId(doc: Buffer): unknown {
  try {
    const id = idElement(doc)
    return id && BSON.deserialize(wrap(id), { bsonRegExp: true })._id
  } catch {
    return undefined
  }
}

/**
 * An `_id` element as `{ _id: value }` for a command, or undefined when the driver would not send the same bytes (a
 * string that is not valid UTF-8): the server would look for another value.
 */
export function idQuery(id: Buffer): Map<string, unknown> | undefined {
  try {
    const doc = wrap(id)
    const map = orderedDoc(doc)
    return doc.equals(BSON.serialize(map)) ? map : undefined
  } catch {
    return undefined
  }
}

/** The document as the server stores it: `_id` comes first, wherever it was. */
export function idFirst(doc: Buffer): Buffer {
  const id = idElement(doc)
  if (!id) return doc
  const at = id.byteOffset - doc.byteOffset
  return at === 4 ? doc : wrap(id, doc.subarray(4, at), doc.subarray(at + id.length, doc.length - 1))
}

/** The document with a new ObjectId as `_id`, in the place of the old one (first when it had none); nothing else changes. */
export function withNewId(doc: Buffer): Buffer {
  const id = idElement(doc)
  const fresh = Buffer.concat([Buffer.from('\x07_id\0', 'latin1'), new ObjectId().id])
  const end = doc.length - 1
  if (!id) return wrap(fresh, doc.subarray(4, end))
  const at = id.byteOffset - doc.byteOffset
  return wrap(doc.subarray(4, at), fresh, doc.subarray(at + id.length, end))
}

/**
 * A raw document as nested Maps, which the driver encodes again in the same order. A plain object moves integer-like
 * names to the front, and in an index key, a $sort or a $group the order has a meaning. Values keep their BSON type.
 */
export function orderedDoc(doc: Buffer): Map<string, unknown> {
  return new Map(elements(doc))
}

function* elements(doc: Buffer): Generator<[string, unknown]> {
  const end = doc.readInt32LE(0) - 1
  let at = 4
  while (at < end) {
    const type = doc[at]
    const value = doc.indexOf(0, at + 1) + 1
    const next = value + valueLength(doc, type, value)
    const name = doc.toString('utf8', at + 1, value - 1)
    if (type === 0x03) yield [name, orderedDoc(doc.subarray(value, next))]
    else if (type === 0x04) yield [name, [...elements(doc.subarray(value, next))].map(([, v]) => v)]
    else yield [name, Object.values(BSON.deserialize(wrap(doc.subarray(at, next)), { promoteValues: false, bsonRegExp: true }))[0]]
    at = next
  }
}

const embedded = (name: string, doc: Buffer): Buffer => Buffer.concat([Buffer.from(`\x03${name}\0`, 'latin1'), doc])
const flag = (name: string, on: boolean): Buffer => Buffer.from(`\x08${name}\0${on ? '\x01' : '\0'}`, 'latin1')

interface DriverBatch {
  serializedOperations?: Uint8Array[]
}
interface DriverBulkState {
  currentInsertBatch?: DriverBatch
  currentUpdateBatch?: DriverBatch
  /** Ordered bulk writes have a single batch. */
  currentBatch?: DriverBatch
}

export interface RawWriteResult {
  insertedCount: number
  matchedCount: number
  upsertedCount: number
}

/**
 * Bulk write of raw documents, unordered unless `ordered` (stops at the first error). `upsert` replaces the document with the same `_id` or inserts it.
 * Rejects with MongoBulkWriteError like the driver's own bulk writes, with the same retryable-write behaviour.
 * Keep the documents of one call within MAX_RAW_BATCH_BYTES (one larger document is fine).
 *
 * The driver encodes each operation when it is added and later sends those bytes; it has no public way to pass
 * bytes in, so a placeholder is added and its encoded form is swapped for the original. tests/rawBson.test.ts
 * fails if a driver update changes that.
 */
export async function writeRaw(target: Collection, docs: Buffer[], o: { mode: 'insert' | 'upsert'; bypassDocumentValidation: boolean; ordered?: boolean }): Promise<RawWriteResult> {
  const options = { bypassDocumentValidation: o.bypassDocumentValidation }
  const bulk = o.ordered ? target.initializeOrderedBulkOp(options) : target.initializeUnorderedBulkOp(options)
  const state = (bulk as unknown as { s: DriverBulkState }).s
  const swap = (batch: DriverBatch | undefined, bytes: Buffer): void => {
    const list = batch?.serializedOperations
    if (!list?.length) throw new Error('This version of the MongoDB driver cannot write documents as raw BSON')
    list[list.length - 1] = bytes
  }
  for (const doc of docs) {
    const id = o.mode === 'upsert' ? idElement(doc) : undefined
    if (id) {
      bulk.raw({ replaceOne: { filter: { _id: 0 } as Document, replacement: {}, upsert: true } })
      swap(o.ordered ? state.currentBatch : state.currentUpdateBatch, wrap(embedded('q', wrap(id)), embedded('u', doc), flag('multi', false), flag('upsert', true)))
    } else {
      bulk.insert({ _id: 0 } as Document)
      swap(o.ordered ? state.currentBatch : state.currentInsertBatch, doc)
    }
  }
  return bulk.execute()
}

/** Servers take messages of up to 48 MB; the driver splits its own batches at the 16 MB document limit. */
export const MAX_RAW_BATCH_BYTES = 16 * 1024 * 1024
