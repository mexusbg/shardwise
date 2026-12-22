import type { CollationOptions, Collection, Document, Filter } from 'mongodb'
import { EJSON, serialize } from 'bson'
import { decodeDoc, docVersion } from '../mongo/rawDoc'
import type { Doc, UndoInfo } from '@shared/api'
import { HISTORY_CAP_CODE } from '@shared/changeHistoryApi'
import type { ChangeOp, ChangeSource, WriteOptions } from '@shared/changeHistoryApi'

/** One captured document change. */
export interface ChangeEntry {
  op: Exclude<ChangeOp, 'drop'>
  /** Defaults to `before._id ?? after._id`. */
  docId?: unknown
  before?: Doc | null
  after?: Doc | null
  /** Of the document after the change (see docHash), where `after` is not kept. */
  afterHash?: string
}

/** Records of one operation. Methods never throw: capture failures are logged and kept as the last error. */
export interface ChangeBatch {
  readonly id: string
  readonly cap: number
  /** Documents this batch may still capture. */
  readonly remaining: number
  /** Entries beyond the cap were dropped. */
  readonly truncated: boolean
  /** Entries stored so far. */
  readonly recorded?: number
  add(entries: ChangeEntry[]): void
  /** A non-restorable event, e.g. a collection dropped before an import. */
  marker(label: string): void
}

/** Recorder bound to one saved connection. */
export interface ConnRecorder {
  /** Null when Change History is disabled. */
  begin(db: string, coll: string, source: ChangeSource, label?: string): ChangeBatch | null
}

/** Recorders by live connection id; ChangeHistory implements it. */
export interface ChangeRecorders {
  forConn(connId: string): ConnRecorder | undefined
}

/** Same as RAW_TYPES in mongo/ops (not imported to avoid a cycle). */
export const RAW = { promoteValues: false, promoteLongs: false } as const
/**
 * The stored bytes of documents read here. Images are kept and restored from these, because a document does not
 * always survive the way through a JavaScript object (see rawDoc.ts).
 */
const bytesOf = new WeakMap<object, Uint8Array>()

export function readExact(bytes: Uint8Array): Doc {
  const { doc } = decodeDoc(bytes)
  bytesOf.set(doc, bytes)
  return doc
}

/** BSON of an image: the stored bytes when the document was read here. */
export const imageBytes = (d: Doc): Uint8Array => bytesOf.get(d) ?? serialize(d)

/** Tells whether a document is still the same, without keeping all of it. */
export const docHash = (d: Doc): string => docVersion(imageBytes(d))

/** The stored bytes when writing the object would not give the same ones, else undefined. */
export function exactBytes(d: Doc): Uint8Array | undefined {
  const raw = bytesOf.get(d)
  if (!raw) return undefined
  try {
    return Buffer.from(raw).equals(Buffer.from(serialize(d))) ? undefined : raw
  } catch {
    return raw
  }
}

/** What a toast needs to offer Undo. */
export const undoInfo = (batch: ChangeBatch | null): UndoInfo => (batch?.recorded && !batch.truncated ? { batchId: batch.id, recorded: batch.recorded } : { recorded: 0 })

/** A recorder that remembers the batch of the one write it is used for. */
export function trackUndo(rec: ConnRecorder | undefined): { rec?: ConnRecorder; undo: () => UndoInfo } {
  let batch: ChangeBatch | null = null
  return {
    rec: rec && { begin: (...a) => (batch = rec.begin(...a)) },
    undo: () => undoInfo(batch)
  }
}

/** After images of multi-document updates are kept only up to this many documents; of more, a hash of each. */
export const AFTER_IMAGE_LIMIT = 1000

export const docIdText = (id: unknown): string => EJSON.stringify({ v: id } as Doc, { relaxed: false }).slice(5, -1)
export const parseDocId = (text: string): unknown => (EJSON.parse(`{"v":${text}}`, { relaxed: false }) as Doc).v

const fmt = (n: number): string => n.toLocaleString('en-US')

export function capError(cap: number): Error {
  return new Error(
    `${HISTORY_CAP_CODE}: This write affects more than ${fmt(cap)} documents, the most Change History captures per operation. ` +
      'Run it without history, or raise the limit in Settings → Safety & undo.'
  )
}

/**
 * Reads the documents a write is about to change. Returns null when nothing is captured (no batch, read failed,
 * or too many documents with `allowWithoutHistory`); throws the HISTORY_CAP error when the write affects more
 * documents than the batch may capture.
 */
/** `collation`: the one the write uses, so the same documents are captured. */
export async function captureBefore(coll: Collection<Document>, filter: Doc, batch: ChangeBatch | null, opts?: WriteOptions, collation?: CollationOptions): Promise<Doc[] | null> {
  if (!batch) return null
  let docs: Doc[]
  try {
    docs = ((await coll.find(filter as Filter<Document>, { raw: true, limit: batch.remaining + 1, collation }).toArray()) as unknown as Uint8Array[]).map(readExact)
  } catch (e) {
    console.warn('Change history: could not read before images:', (e as Error).message)
    return null
  }
  if (docs.length > batch.remaining) {
    if (opts?.allowWithoutHistory) return null
    throw capError(batch.cap)
  }
  return docs
}

/** Current documents by canonical _id text. */
export async function readByIds(coll: Collection<Document>, ids: unknown[]): Promise<Map<string, Doc>> {
  const out = new Map<string, Doc>()
  for (let i = 0; i < ids.length; i += 1000) {
    const chunk = ids.slice(i, i + 1000)
    const docs = ((await coll.find({ _id: { $in: chunk } } as Filter<Document>, { raw: true }).toArray()) as unknown as Uint8Array[]).map(readExact)
    for (const d of docs) out.set(docIdText(d._id), d)
  }
  return out
}

/** Records an update that already ran: before images, and the state after it (a hash of each document when there are many). */
export async function recordUpdated(coll: Collection<Document>, batch: ChangeBatch | null, before: Doc[] | null, op: 'update' | 'replace' = 'update'): Promise<void> {
  if (!batch || !before?.length) return
  const keep = before.length <= AFTER_IMAGE_LIMIT
  const entries: ChangeEntry[] = []
  for (let i = 0; i < before.length; i += 1000) {
    const chunk = before.slice(i, i + 1000)
    // Without the state after it, a record says that it cannot be checked (see conflictOf).
    const after = await readByIds(coll, chunk.map((d) => d._id)).catch(() => new Map<string, Doc>())
    for (const d of chunk) {
      const a = after.get(docIdText(d._id)) ?? null
      if (a && sameDoc(a, d)) continue
      entries.push(keep || !a ? { op, before: d, after: a } : { op, before: d, afterHash: docHash(a) })
    }
  }
  batch.add(entries)
}

export function sameDoc(a: Doc, b: Doc): boolean {
  try {
    return Buffer.from(imageBytes(a)).equals(Buffer.from(imageBytes(b)))
  } catch {
    return false
  }
}
