import { MongoCursorExhaustedError, MongoError, MongoNetworkError, MongoServerSelectionError } from 'mongodb'
import type { Collection, Document, Filter } from 'mongodb'
import { AbortError, fmt, plural } from '../sql/job'
import type { Job } from '../sql/job'
import type { RawCursor } from './documents'

/** Reading a source again after its connection or its cursor was lost. */

/** Pauses before each new try (ms). A read that brings new documents starts the list over. */
export const RETRY_PAUSES: readonly number[] = [1000, 2000, 5000, 10_000, 20_000]

/** CursorNotFound, CursorKilled. */
const ENDED = new Set<unknown>([43, 237])
/** Shutting down, stepping down, not primary, recovering. */
const CHANGED = new Set<unknown>([91, 189, 10107, 11600, 11602, 13435, 13436])
/** HostUnreachable, HostNotFound, NetworkTimeout, FailedToSatisfyReadPreference, ReadConcernMajorityNotAvailableYet, ExceededTimeLimit, SocketException. */
const UNREACHABLE = new Set<unknown>([6, 7, 89, 133, 134, 262, 9001])
/** The client itself was closed; it does not connect again. */
const CLOSED = new Set(['MongoNotConnectedError', 'MongoClientClosedError', 'MongoTopologyClosedError'])
const DROPPED = new Set(['MongoPoolClosedError', 'MongoExpiredSessionError'])

export type SourceTrouble = 'lost' | 'ended' | 'changed' | 'closed'

/** What a new read can cure, or null for an error of the query, the rights, … */
export function sourceTrouble(e: unknown): SourceTrouble | null {
  if (!(e instanceof MongoError)) return null
  if (CLOSED.has(e.name)) return 'closed'
  if (ENDED.has(e.code)) return 'ended'
  if (CHANGED.has(e.code)) return 'changed'
  // The driver says "exhausted" for a cursor it closed itself when the connection went away.
  if (e instanceof MongoCursorExhaustedError || e instanceof MongoNetworkError || e instanceof MongoServerSelectionError) return 'lost'
  return UNREACHABLE.has(e.code) || DROPPED.has(e.name) ? 'lost' : null
}

const TROUBLE: Record<SourceTrouble, (source: string) => string> = {
  lost: (s) => `The connection to the source ${s} was lost`,
  ended: (s) => `The source ${s} stopped the read before its end`,
  changed: (s) => `The source ${s} was shut down or changed its primary`,
  closed: (s) => `The connection to the source ${s} was closed`
}

/** The source cannot be read any further. `message` is a sentence without its full stop. */
export class SourceLost extends Error {}

/** Why a signal stopped the work: the error of another collection, or a cancelled job. */
export const stopped = (s: AbortSignal): unknown => (s.reason instanceof Error && s.reason.name !== 'AbortError' ? s.reason : new AbortError())

/** `work`, given up as soon as the job stops (a server that does not answer keeps the driver waiting). */
export function untilStopped<T>(stop: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onStop = (): void => reject(stopped(stop))
    if (stop.aborted) onStop()
    stop.addEventListener('abort', onStop, { once: true })
    work.then(resolve, reject).finally(() => stop.removeEventListener('abort', onStop))
  })
}

export interface SourceRetryOptions {
  job: Job
  stop: AbortSignal
  /** "Production (db1:27017)". */
  source: string
  /** The collection being read. */
  what: string
  pauses: readonly number[]
  /** Puts the ordinary job message back. */
  resumed: () => void
}

export class SourceRetry {
  private tries = 0
  private waited = false

  constructor(private o: SourceRetryOptions) {}

  /** New documents arrived since the last failure. */
  moved(): void {
    this.tries = 0
  }

  /** The source answers again. */
  back(text?: string): void {
    if (!this.waited) return
    this.waited = false
    if (text) this.o.job.addLog(`${this.o.what}: ${text}`)
    this.o.resumed()
  }

  /** The end: a sentence for `e`, saying how often it was tried. */
  lost(trouble: SourceTrouble): SourceLost {
    const n = this.tries
    return new SourceLost(`${TROUBLE[trouble](this.o.source)}${n ? `; reading again failed ${n === 1 ? 'once' : `${n} times`}` : ''}`)
  }

  /** Waits before the next try. Throws when a new read cannot help, when it was tried often enough, or when the job stops. */
  async pause(e: unknown, copied?: number): Promise<void> {
    const { job, stop, source, what, pauses } = this.o
    if (stop.aborted) throw stopped(stop)
    const trouble = sourceTrouble(e)
    if (!trouble) throw e
    if (trouble === 'closed' || this.tries >= pauses.length) throw this.lost(trouble)
    const ms = pauses[this.tries++]
    const after = copied ? ` after ${plural(copied, 'document')}` : ''
    const text = `${TROUBLE[trouble](source)}${after}; reading ${what} again in ${fmt(Math.ceil(ms / 1000))} s (try ${this.tries} of ${pauses.length})`
    job.addLog(text)
    job.update({ message: `${text}…` })
    this.waited = true
    let timer: NodeJS.Timeout | undefined
    try {
      await untilStopped(stop, new Promise<void>((r) => (timer = setTimeout(r, ms))))
    } finally {
      clearTimeout(timer)
    }
  }

  /** Runs a single read, again after a loss. */
  async persist<T>(work: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        const r = await untilStopped(this.o.stop, work())
        this.back()
        this.tries = 0
        return r
      } catch (e) {
        await this.pause(e)
      }
    }
  }
}

/** An `_id` as `min` of a read in `_id` order. */
export type IdBound = Map<string, unknown>

/**
 * Reads by the `_id` index, from `from` on (included). `min` is used and not `$gt`, which only compares values of the
 * same type and would leave out the documents whose `_id` has another one.
 */
export function readById(coll: Collection, filter: Document, o: { batchSize: number; signal: AbortSignal; projection?: Document }, from?: IdBound): RawCursor {
  return coll.find(filter as Filter<Document>, { raw: true, ...o, sort: { _id: 1 }, hint: { _id: 1 }, ...(from ? { min: from as unknown as Document } : {}) }) as unknown as RawCursor
}
