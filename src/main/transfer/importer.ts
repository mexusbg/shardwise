import { ObjectId } from 'bson'
import type { Collection, Document } from 'mongodb'
import type { Doc, ImportMode } from '@shared/api'
import { ejsonText } from '@shared/bsonText'
import type { LossNotes } from '@shared/lossNotes'
import { toPlainDoc } from '@shared/orderedDoc'
import type { ODoc } from '@shared/orderedDoc'
import type { ChangeBatch, ChangeEntry } from '../changes/recorder'
import { isDuplicateId } from '../copy/copy'
import { asBuffer, idElement, idFirst, MAX_RAW_BATCH_BYTES, writeRaw } from '../mongo/rawBson'
import { docVersion } from '../mongo/rawDoc'
import { decodeBson, decodeId, encodeBson, idText } from './bsonCodec'
import { idKey } from './idKey'
import type { ImportItem } from './io'

export const IMPORT_BATCH = 1000
/** Largest document MongoDB stores. */
export const MAX_DOC_BYTES = 16 * 1024 * 1024
/** Write errors logged per job before we only count them. */
const MAX_LOGGED_ERRORS = 100
const DUPLICATE_KEY = 11000
const VALIDATION_FAILED = 121

export class ImportAbort extends Error {}

interface WriteErrorLike {
  index?: number
  errmsg?: string
  code?: number
  errInfo?: unknown
  err?: { errInfo?: unknown }
}

interface BulkErrorLike {
  name?: string
  message: string
  writeErrors?: WriteErrorLike[] | WriteErrorLike
  result?: { insertedCount?: number; upsertedCount?: number; matchedCount?: number }
}

interface Pending {
  bytes: Buffer
  /** Position in the file, counted from 1. */
  pos: number
}

const shellId = (bytes: Buffer): string => idText(decodeId(bytes), (v) => ejsonText(v, { relaxed: true, pretty: false }))

/** A document made of a new ObjectId and everything except its old _id. */
function withNewId(bytes: Buffer): Buffer {
  const old = idElement(bytes)
  const id = Buffer.concat([Buffer.from('\x07_id\0', 'latin1'), new ObjectId().id])
  const at = old ? old.byteOffset - bytes.byteOffset : 4
  const out = Buffer.concat([bytes.subarray(0, 4), id, bytes.subarray(4, at), bytes.subarray(at + (old?.length ?? 0))])
  out.writeInt32LE(out.length, 0)
  return out
}

/** What the validation rules did not accept, in one line. */
function ruleText(w: WriteErrorLike): string {
  const details = ((w.errInfo ?? w.err?.errInfo) as { details?: unknown } | undefined)?.details
  if (!details) return ''
  const text = ejsonText(details, { relaxed: true, pretty: false })
  return `: ${text.length > 400 ? `${text.slice(0, 400)}…` : text}`
}

/** Writes documents in batches, as the BSON they are, and keeps counts. */
export class DocWriter {
  inserted = 0
  updated = 0
  /** Left out because their _id already exists (`skip`). */
  skipped = 0
  failed = 0
  /** Documents the collection's validation rules refused (part of `failed`). */
  refused = 0
  private batch: Pending[] = []
  private batchBytes = 0
  private position = 0
  private loggedErrors = 0
  private historyGap = false

  constructor(
    private coll: Collection<Document>,
    private mode: ImportMode,
    private stopOnError: boolean,
    private log: (line: string) => void,
    /** Upsert mode: records replaced documents (before images) and new ones in Change History. */
    private history: ChangeBatch | null = null,
    private o: { bypassValidation?: boolean; notes?: LossNotes } = {}
  ) {}

  get processed(): number {
    return this.inserted + this.updated + this.skipped + this.failed
  }

  /** Starts counting positions again (another file). */
  nextFile(): void {
    this.position = 0
  }

  async item(item: ImportItem): Promise<void> {
    if (item.error !== undefined) return this.recordError(item.error)
    const doc = item.bytes ?? item.doc
    if (doc) await this.add(doc)
  }

  async add(doc: ODoc | Doc | Buffer): Promise<void> {
    const pos = ++this.position
    let bytes: Buffer
    try {
      bytes = Buffer.isBuffer(doc) ? doc : encodeBson(doc, this.o.notes)
      if (this.mode === 'newId' || !idElement(bytes)) bytes = withNewId(bytes)
    } catch (e) {
      return this.fail(`Document #${pos}: ${(e as Error).message}`)
    }
    if (bytes.length > MAX_DOC_BYTES) return this.fail(`Document #${pos} (${shellId(bytes)}) has ${(bytes.length / 1024 / 1024).toFixed(1)} MB; MongoDB stores at most 16 MB per document`)
    if (this.batch.length && this.batchBytes + bytes.length > MAX_RAW_BATCH_BYTES) await this.flush()
    this.batch.push({ bytes, pos })
    this.batchBytes += bytes.length
    if (this.batch.length >= IMPORT_BATCH) await this.flush()
  }

  /** Count a record that could not be read (parse / conversion error). */
  recordError(msg: string): Promise<void> {
    this.position++
    return this.fail(msg)
  }

  private async fail(msg: string): Promise<void> {
    // With stop-on-error, documents before the bad record are still written (and may fail first).
    if (this.stopOnError) await this.flush()
    this.failed++
    this.logError(msg)
    if (this.stopOnError) throw new ImportAbort(msg)
  }

  private logError(msg: string): void {
    if (this.loggedErrors < MAX_LOGGED_ERRORS) this.log(msg)
    else if (this.loggedErrors === MAX_LOGGED_ERRORS) this.log('Too many errors; further errors are counted but not listed.')
    this.loggedErrors++
  }

  async flush(): Promise<void> {
    let docs = this.batch
    this.batch = []
    this.batchBytes = 0
    if (!docs.length) return
    // Stopping at an error needs the documents written one after the other.
    const ordered = this.stopOnError || this.mode === 'abort'
    if (ordered && this.mode === 'skip') docs = await this.withoutExisting(docs)
    while (docs.length) {
      const failedAt = await this.write(docs, ordered)
      if (!ordered || failedAt === null) return
      docs = docs.slice(failedAt + 1)
    }
  }

  /** Leaves out documents whose _id exists, so an ordered write does not stop at each of them. */
  private async withoutExisting(docs: Pending[]): Promise<Pending[]> {
    const ids = docs.map((d) => decodeId(d.bytes))
    const known = ids.filter((id) => id !== undefined)
    const found = await this.coll
      .find({ _id: { $in: known } } as Document, { projection: { _id: 1 }, promoteValues: false, promoteLongs: false })
      .toArray()
      .catch(() => [])
    const have = new Set(found.map((d) => idKey(d._id)))
    const left = docs.filter((_, i) => ids[i] === undefined || !have.has(idKey(ids[i])))
    this.skipped += docs.length - left.length
    return left
  }

  /** One bulk write; returns the index an ordered write stopped at when it may go on after it. */
  private async write(docs: Pending[], ordered: boolean): Promise<number | null> {
    const existing = this.mode === 'upsert' ? await this.beforeImages(docs) : null
    try {
      const r = await writeRaw(
        this.coll,
        docs.map((d) => d.bytes),
        { mode: this.mode === 'upsert' ? 'upsert' : 'insert', bypassDocumentValidation: !!this.o.bypassValidation, ordered }
      )
      this.inserted += r.insertedCount + r.upsertedCount
      this.updated += r.matchedCount
      this.recordHistory(docs, existing, new Set())
      return null
    } catch (e) {
      const err = e as BulkErrorLike
      if (err.name !== 'MongoBulkWriteError') throw e
      const errors = (Array.isArray(err.writeErrors) ? err.writeErrors : err.writeErrors ? [err.writeErrors] : []).map((w) => ({ ...w, index: w.index ?? 0, errmsg: w.errmsg, code: w.code, errInfo: w.errInfo ?? w.err?.errInfo }))
      const failed = new Set(errors.map((w) => w.index))
      // Ordered writes stop at the first error: nothing after it was written either.
      if (ordered && errors.length) docs.forEach((_, i) => i >= Math.min(...failed) && failed.add(i))
      const r = err.result ?? {}
      this.inserted += (r.insertedCount ?? 0) + (r.upsertedCount ?? 0)
      this.updated += r.matchedCount ?? 0
      // The whole command was refused (missing rights, connection lost): no document is to blame.
      if (!errors.length) throw e
      this.recordHistory(docs, existing, failed)
      let stop: string | null = null
      for (const w of errors) {
        const clash = w.code === DUPLICATE_KEY
        if (clash && this.mode === 'skip' && isDuplicateId(w.errmsg)) {
          this.skipped++
          continue
        }
        const d = docs[w.index]
        this.failed++
        if (w.code === VALIDATION_FAILED) this.refused++
        const what = w.code === VALIDATION_FAILED ? `refused by the validation rules of the collection${ruleText(w)}` : (w.errmsg ?? err.message)
        const msg = `Document #${d.pos} (${shellId(d.bytes)}): ${what}`
        this.logError(msg)
        if (this.stopOnError || (this.mode === 'abort' && clash)) stop ??= msg
      }
      if (stop !== null) throw new ImportAbort(stop)
      return errors[0].index
    }
  }

  /** Existing documents an upsert batch is about to replace. */
  private async beforeImages(docs: Pending[]): Promise<Map<string, Doc> | null> {
    if (!this.history || this.history.remaining <= 0) return null
    const ids = docs.map((d) => decodeId(d.bytes))
    const found = await this.coll
      .find({ _id: { $in: ids.filter((id) => id !== undefined) } } as Document, { raw: true })
      .toArray()
      .catch((e: Error) => {
        if (!this.historyGap) this.log(`Replaced documents are missing in Change History, because they could not be read before: ${e.message}`)
        this.historyGap = true
        return null
      })
    return found && new Map(found.map((d) => [idKey(decodeId(asBuffer(d as unknown as Uint8Array))), toPlainDoc(decodeBson(asBuffer(d as unknown as Uint8Array)))]))
  }

  private recordHistory(docs: Pending[], existing: Map<string, Doc> | null, failed: Set<number>): void {
    if (!this.history || !existing) return
    const entries: ChangeEntry[] = []
    docs.forEach((d, i) => {
      if (failed.has(i)) return
      const id = decodeId(d.bytes)
      if (id === undefined) return
      const old = existing.get(idKey(id))
      entries.push(old ? { op: 'replace', before: old, after: toPlainDoc(decodeBson(d.bytes)) } : { op: 'insert', docId: id, afterHash: docVersion(idFirst(d.bytes)) })
    })
    const wasTruncated = this.history.truncated
    this.history.add(entries)
    if (this.history.truncated && !wasTruncated) this.log(`Change History keeps at most ${this.history.cap.toLocaleString('en-US')} documents per operation: later documents are not recorded`)
  }
}
