import { MongoBulkWriteError } from 'mongodb'
import type { Collection } from 'mongodb'
import { asBuffer, MAX_RAW_BATCH_BYTES, readId, withNewId, writeRaw } from '../mongo/rawBson'
import type { RawWriteResult } from '../mongo/rawBson'
import { AbortError } from '../sql/job'
import type { Job } from '../sql/job'
import { brief, isAccessError, isDuplicateId, reason } from './errors'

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

const stopped = (s: AbortSignal): unknown => (s.reason instanceof Error && s.reason.name !== 'AbortError' ? s.reason : new AbortError())

/**
 * Reads one server reply after the other and hands each to a writer. Resolves or rejects only when no write is in
 * progress any more, so counts are final either way.
 */
export async function pump(o: PumpOptions): Promise<void> {
  const running = new Set<Promise<void>>()
  let failed: { error: unknown } | null = null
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
        const first = await o.cursor.next()
        if (first === null || first === undefined) break
        const docs = [first, ...o.cursor.readBufferedDocuments()].map((d) => asBuffer(d as Uint8Array))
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
    // The first failed write is the reason, not the read it interrupted.
    failed ??= { error: o.stop.aborted ? stopped(o.stop) : e }
  } finally {
    await Promise.all(running)
    await o.cursor.close().catch(() => {})
  }
  check()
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
  cursor: RawCursor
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

export async function copyDocuments(o: DocumentCopy): Promise<void> {
  const { job, target, rights, counts: r } = o
  const mode = o.mode === 'upsert' ? 'upsert' : 'insert'
  let logged = 0
  const logErr = (msg: string): void => {
    job.noteProblem(`${o.from}: ${msg}`)
    if (logged++ < MAX_ERRORS_LOGGED) job.addLog(`${o.from}: ${msg}`)
    else if (logged === MAX_ERRORS_LOGGED + 1) job.addLog(`${o.from}: further errors not shown`)
  }
  const refused = (e: unknown): Error => new Error(`Cannot write to ${target.dbName}.${target.collectionName} on the target: ${reason(e)}`)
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
  const write = async (docs: Buffer[]): Promise<void> => {
    const batch = o.mode === 'newIds' ? docs.map(withNewId) : docs
    try {
      const res = await send(batch)
      r.inserted += res.insertedCount + res.upsertedCount
      r.replaced += res.matchedCount
    } catch (e) {
      if (!(e instanceof MongoBulkWriteError)) throw refused(e)
      r.inserted += e.insertedCount + e.upsertedCount
      r.replaced += e.matchedCount
      const errs = e.writeErrors ? (Array.isArray(e.writeErrors) ? e.writeErrors : [e.writeErrors]) : []
      stopIfRefused(e, errs)
      for (const we of errs) {
        // Skipping is for documents that are already there (same _id), not for ones another unique index refuses.
        if (o.duplicateIds === 'skip' && mode === 'insert' && we.code === 11000 && isDuplicateId(we.errmsg)) r.skipped++
        else {
          r.failed++
          logErr(docError(we, docs))
        }
      }
    }
    o.onProgress(r.inserted + r.replaced + r.skipped + r.failed)
  }
  await pump({ cursor: o.cursor, budget: o.budget, writers: o.writers, stop: o.stop, write })
}
