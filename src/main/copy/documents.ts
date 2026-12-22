import { MongoBulkWriteError, MongoCursorExhaustedError } from 'mongodb'
import type { Collection, Document, Filter, WriteError } from 'mongodb'
import { asBuffer, idElement, idQuery, MAX_RAW_BATCH_BYTES, readId, withNewId, writeRaw } from '../mongo/rawBson'
import type { RawWriteResult } from '../mongo/rawBson'
import { plural } from '../sql/job'
import type { Job } from '../sql/job'
import { brief, isAccessError, isDuplicateId, reason } from './errors'
import { SourceLost, sourceTrouble, stopped, untilStopped } from './resume'
import type { IdBound, SourceRetry } from './resume'

/** Moves the documents of one collection: reads ahead while a few batches are being written. */

const MAX_ERRORS_LOGGED = 20

/** Document bytes one job may hold at a time, over every collection it copies at once. */
export const COPY_BUDGET_BYTES = 64 * 1024 * 1024
/** The largest reply a server sends (one 16 MB document and its envelope); set aside before each read. */
const READ_RESERVE_BYTES = MAX_RAW_BATCH_BYTES + 64 * 1024
/** Batches of one collection written at the same time (1 where the order of the documents matters). */
export const WRITES_PER_COLLECTION = 3

/** Bytes shared by everything a job has in flight. Requests are granted in order, so a large one is not starved. */
export class ByteBudget {
  private used = 0
  private waiting: { bytes: number; go: () => void }[] = []
  /** Highest use so far (tests). */
  peak = 0

  constructor(readonly limit = COPY_BUDGET_BYTES) {}

  async take(bytes: number): Promise<number> {
    const n = Math.min(bytes, this.limit)
    if (this.waiting.length || this.used + n > this.limit) await new Promise<void>((go) => this.waiting.push({ bytes: n, go }))
    else this.add(n)
    return n
  }

  give(bytes: number): void {
    this.used -= bytes
    while (this.waiting.length && this.used + this.waiting[0].bytes <= this.limit) {
      const w = this.waiting.shift()!
      this.add(w.bytes)
      w.go()
    }
  }

  private add(n: number): void {
    this.used += n
    this.peak = Math.max(this.peak, this.used)
  }
}

/** What the engine needs of a driver cursor opened with `raw: true` (find and aggregate cursors have it). */
export interface RawCursor {
  next(): Promise<unknown>
  readBufferedDocuments(): unknown[]
  close(): Promise<void>
  /** The server's cursor: zero or undefined once everything was read. */
  readonly id?: { isZero(): boolean }
}

/** A failure to read, as opposed to one to write. */
export class ReadFailed extends Error {
  constructor(readonly error: unknown) {
    super(reason(error))
  }
}

export interface PumpOptions {
  cursor: RawCursor
  budget: ByteBudget
  /** Batches written at once; 1 keeps the order. */
  writers: number
  /** Aborted when the job is cancelled or another collection failed: nothing more is read or written. */
  stop: AbortSignal
  write: (batch: Buffer[]) => Promise<void>
}

/**
 * Reads one server reply after the other and hands each to a writer. Resolves or rejects only when no write is in
 * progress any more, so counts are final either way. Rejects with `ReadFailed` when only the reading failed: every
 * document handed out until then has been written.
 */
export async function pump(o: PumpOptions): Promise<void> {
  const running = new Set<Promise<void>>()
  let failed: { error: unknown } | null = null
  let unread: ReadFailed | null = null
  const check = (): void => {
    if (failed) throw failed.error
    if (o.stop.aborted) throw stopped(o.stop)
  }
  try {
    for (;;) {
      check()
      let held = await o.budget.take(READ_RESERVE_BYTES)
      try {
        check()
        const docs = await nextReply(o.cursor)
        if (!docs) break
        const bytes = docs.reduce((n, d) => n + d.length, 0)
        if (bytes < held) {
          o.budget.give(held - bytes)
          held = bytes
        }
        while (running.size >= o.writers) await Promise.race(running)
        check()
        const mine = held
        held = 0
        const p: Promise<void> = o
          .write(docs)
          .catch((error) => {
            failed ??= { error }
          })
          .finally(() => {
            o.budget.give(mine)
            running.delete(p)
          })
        running.add(p)
      } finally {
        if (held) o.budget.give(held)
      }
    }
  } catch (e) {
    if (!(e instanceof ReadFailed) || o.stop.aborted) failed ??= { error: o.stop.aborted ? stopped(o.stop) : e }
    else unread = e
  } finally {
    await Promise.all(running)
    await o.cursor.close().catch(() => {})
  }
  // A failed write is the reason, not the read it interrupted or that failed before it.
  check()
  if (unread) throw unread
}

/** The documents of the next server reply, or null at the end. */
async function nextReply(cursor: RawCursor): Promise<Buffer[] | null> {
  try {
    const first = await cursor.next()
    if (first !== null && first !== undefined) return [first, ...cursor.readBufferedDocuments()].map((d) => asBuffer(d as Uint8Array))
    // A cursor that was closed on the way also returns null; that is not the end of the documents.
    if (cursor.id && !cursor.id.isZero()) throw new MongoCursorExhaustedError()
    return null
  } catch (e) {
    throw new ReadFailed(e)
  }
}

export interface CopiedCounts {
  inserted: number
  replaced: number
  skipped: number
  failed: number
}

export const newCounts = (): CopiedCounts => ({ inserted: 0, replaced: 0, skipped: 0, failed: 0 })

export interface DocumentCopy {
  job: Job
  /** Name of the source in log lines. */
  from: string
  /** Reads from the start. Used again as long as nothing has been written. */
  open: () => RawCursor | Promise<RawCursor>
  /**
   * Reads what is left in the order of `_id`, from a document on or everything. Null where documents cannot be told
   * apart by `_id` or their order matters: such a copy ends when its source is lost.
   */
  resume: ((from?: IdBound) => Promise<RawCursor>) | null
  retry: SourceRetry
  target: Collection
  /** `newIds`: insert every document under a new _id. */
  mode: 'insert' | 'upsert' | 'newIds'
  writers: number
  budget: ByteBudget
  stop: AbortSignal
  /** Shared by the collections of a job: turned off at the first refusal. */
  rights: { bypassValidation: boolean }
  /** A document whose _id the target already has: skipped because it is there (merge), or lost (a new collection). */
  duplicateIds: 'skip' | 'fail'
  /** Filled as batches finish; right also when the copy stops on the way. */
  counts: CopiedCounts
  onProgress: (n: number) => void
}

/**
 * Counting while documents come by a second time. The second read passes every document once, so of those found on
 * the target, the ones this copy had inserted before are no duplicates. No list of ids is needed for that.
 */
interface SecondRead {
  /** The counts when it began. */
  before: CopiedCounts
  /** Documents refused before because the target had their _id. */
  refusedIds: number
  /** What it found itself. */
  there: number
  replaced: number
  failed: number
}

/** Which of the `_id`s the target has. Asked before a second write: a sharded target would take some of them twice. */
async function idsThere(target: Collection, docs: Buffer[], signal: AbortSignal): Promise<Set<string>> {
  const ids = docs.map((d) => idElement(d)).map((id) => id && idQuery(id)?.get('_id'))
  const wanted = ids.filter((id) => id !== undefined)
  if (!wanted.length) return new Set()
  const found = await target
    .find({ _id: { $in: wanted as never[] } } as Filter<Document>, { projection: { _id: 1 }, raw: true, batchSize: wanted.length + 1, readPreference: 'primary', signal })
    .toArray()
  return new Set(found.map((d) => idText(asBuffer(d as unknown as Uint8Array))))
}

const idText = (doc: Buffer): string => idElement(doc)?.toString('latin1') ?? ''

export async function copyDocuments(o: DocumentCopy): Promise<void> {
  const { job, target, rights, counts: r } = o
  const mode = o.mode === 'upsert' ? 'upsert' : 'insert'
  const label = `${target.dbName}.${target.collectionName}`
  let logged = 0
  const shown = new Set<string>()
  const logErr = (msg: string): void => {
    // The same document can fail again on a second read.
    if (shown.has(msg)) return
    job.noteProblem(`${o.from}: ${msg}`)
    if (logged++ < MAX_ERRORS_LOGGED) {
      shown.add(msg)
      job.addLog(`${o.from}: ${msg}`)
    } else if (logged === MAX_ERRORS_LOGGED + 1) job.addLog(`${o.from}: further errors not shown`)
  }
  let second: SecondRead | null = null
  let refusedIds = 0
  /** Documents were handed to the target. */
  let sent = false
  /** … since the last failure. */
  let moved = false
  let everyId = true
  /** The `_id` of the last document of a second read, and whether the next batch begins with it. */
  let last: Buffer | undefined
  let repeated = false
  const refused = (e: unknown): Error =>
    new Error(
      connectionLost(e)
        ? `The connection to the target was lost while writing to ${label} (${reason(e)}). The last batches may have arrived without being counted`
        : `Cannot write to ${label} on the target: ${reason(e)}`
    )
  // The server refused the whole batch (no per-document errors: no permission, read-only node…) or the user may
  // not write: every later batch would fail the same way, so the copy stops instead of going through every document.
  const stopIfRefused = (e: MongoBulkWriteError, errs: { code?: unknown; errmsg?: string }[]): void => {
    if (!errs.length) throw refused(e)
    const denied = errs.find((we) => isAccessError(we))
    if (denied) throw refused(new Error(denied.errmsg ?? `write error ${String(denied.code)}`))
  }
  /** "_id 42: Document failed validation (code 121)". */
  const docError = (we: { index?: number; code?: unknown; errmsg?: string }, batch: Buffer[]): string => {
    const raw = typeof we.index === 'number' ? batch[we.index] : undefined
    const id = raw && readId(raw)
    return `${id !== undefined ? `_id ${brief(id, 80)}: ` : ''}${we.errmsg ?? 'write error'}${we.code !== undefined ? ` (code ${String(we.code)})` : ''}`
  }
  const send = async (batch: Buffer[]): Promise<RawWriteResult> => {
    const bypass = rights.bypassValidation
    try {
      return await writeRaw(target, batch, { mode, bypassDocumentValidation: bypass })
    } catch (e) {
      if (!bypass || !isAccessError(e as Error) || (e instanceof MongoBulkWriteError && e.insertedCount + e.matchedCount + e.upsertedCount > 0)) throw e
      // Batches written at the same time are refused together; each is sent again, one tells.
      let refusedAgain = false
      try {
        return await writeRaw(target, batch, { mode, bypassDocumentValidation: false })
      } catch (e2) {
        refusedAgain = isAccessError(e2 as Error)
        throw e2
      } finally {
        if (!refusedAgain && rights.bypassValidation) {
          rights.bypassValidation = false
          job.addLog('The target user may not bypass document validation: documents a validator refuses will fail')
        }
      }
    }
  }
  const tally = (final: boolean): void => {
    if (!second) return
    const { before: b } = second
    // What was counted as skipped or replaced before stays so, also when it is gone from the source by now.
    const old = Math.max(0, (mode === 'upsert' ? second.replaced : second.there) - b.inserted)
    let failed = second.failed
    if (mode === 'upsert') r.replaced = Math.max(b.replaced, old)
    else if (o.duplicateIds === 'skip') r.skipped = Math.max(b.skipped, old)
    else failed += Math.max(second.refusedIds, old)
    r.failed = final ? failed : Math.max(b.failed, failed)
  }
  const insertOnce = async (docs: Buffer[]): Promise<Buffer[]> => {
    if (!second || mode === 'upsert') return docs
    let there: Set<string>
    try {
      there = await untilStopped(o.stop, idsThere(target, docs, o.stop))
    } catch (e) {
      throw o.stop.aborted ? e : new Error(`Cannot read ${label} on the target: ${reason(e)}`)
    }
    const rest = docs.filter((d) => !there.has(idText(d)))
    second.there += docs.length - rest.length
    return rest
  }
  const write = async (docs: Buffer[]): Promise<void> => {
    answers()
    if (second) {
      // The read starts with the last document of the one before it.
      if (repeated && last && idElement(docs[0])?.equals(last)) docs = docs.slice(1)
      repeated = false
      if (!docs.length) return
      const id = idElement(docs[docs.length - 1])
      last = id && Buffer.from(id)
    } else if (everyId && o.resume) everyId = docs.every(hasId)
    sent = moved = true
    const rest = await insertOnce(docs)
    if (rest.length) await writeBatch(rest)
    tally(false)
    o.onProgress(r.inserted + r.replaced + r.skipped + r.failed)
  }
  const writeBatch = async (docs: Buffer[]): Promise<void> => {
    const batch = o.mode === 'newIds' ? docs.map(withNewId) : docs
    const counted = second ?? r
    try {
      const res = await send(batch)
      r.inserted += res.insertedCount + res.upsertedCount
      counted.replaced += res.matchedCount
    } catch (e) {
      if (!(e instanceof MongoBulkWriteError)) throw refused(e)
      r.inserted += e.insertedCount + e.upsertedCount
      counted.replaced += e.matchedCount
      const errs = writeErrors(e)
      stopIfRefused(e, errs)
      for (const we of errs) {
        // Skipping is for documents that are already there (same _id), not for ones another unique index refuses.
        const there = mode === 'insert' && we.code === 11000 && isDuplicateId(we.errmsg)
        if (there && second) second.there++
        else if (there && o.duplicateIds === 'skip') r.skipped++
        else {
          if (there) refusedIds++
          counted.failed++
          logErr(docError(we, docs))
        }
      }
    }
  }

  const answers = (): void => o.retry.back(second ? 'reading again; documents already on the target are not copied twice' : undefined)

  for (;;) {
    try {
      const cursor = await reading(o.stop, async () => (second ? o.resume!(last && idQuery(last)) : o.open()))
      await pump({ cursor, budget: o.budget, writers: o.writers, stop: o.stop, write })
      break
    } catch (e) {
      if (!(e instanceof ReadFailed)) throw e
      const trouble = o.stop.aborted ? null : sourceTrouble(e.error)
      if (!trouble && !o.stop.aborted && !(e.error instanceof SourceLost)) throw new Error(`Cannot read ${o.from} on the source: ${reason(e.error)}`)
      // Where the next read cannot start behind these documents, they are no progress.
      const goesOn = !second || !last || !!idQuery(last)
      if (moved && goesOn) o.retry.moved()
      moved = false
      if (trouble && sent && (!o.resume || !everyId)) throw o.retry.lost(trouble)
      await o.retry.pause(e.error, r.inserted + r.replaced)
      if (sent && (!second || !goesOn)) {
        if (second) refusedIds = Math.max(refusedIds, second.there - second.before.inserted)
        second = { before: { ...r }, refusedIds, there: 0, replaced: 0, failed: 0 }
        last = undefined
      }
      repeated = !!last
    }
  }
  answers()
  tally(true)
  if (second && o.duplicateIds === 'fail' && mode === 'insert') {
    const more = second.there - second.before.inserted - second.refusedIds
    if (more > 0) logErr(`${plural(more, 'document')} not written: the target already had their _id`)
  }
  o.onProgress(r.inserted + r.replaced + r.skipped + r.failed)
}

const reading = async (stop: AbortSignal, open: () => Promise<RawCursor>): Promise<RawCursor> => {
  try {
    return await untilStopped(stop, open())
  } catch (e) {
    throw new ReadFailed(e)
  }
}

/** Every document of an ordinary collection has an _id, nearly always first. */
const hasId = (doc: Buffer): boolean => doc.toString('latin1', 5, 9) === '_id\0' || idElement(doc) !== undefined

const writeErrors = (e: MongoBulkWriteError): WriteError[] => ([] as WriteError[]).concat(e.writeErrors ?? [])

/** The bulk write wraps the network error; its text and labels stay. */
const connectionLost = (e: unknown): boolean =>
  sourceTrouble(e) === 'lost' || (e instanceof MongoBulkWriteError && !writeErrors(e).length && /^connection \d+ to|ECONN|EPIPE|ETIMEDOUT|socket|server selection/i.test(e.message))
