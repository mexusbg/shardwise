import { setTimeout as sleep } from 'timers/promises'
import type { AbstractCursor, ClientSession, Collection, Document, Filter, MongoClient } from 'mongodb'
import type { Doc, ExportPipeline, QueryHint } from '@shared/api'
import { collationOption, hintOption } from '../mongo/ops'
import { asBuffer, idElement } from '../mongo/rawBson'
import { decodeId } from './bsonCodec'

/*
 * Reads the source of an export as raw BSON. Long reads keep their server session alive, and a read in _id order
 * goes on after a broken connection.
 */

export interface ReadSpec {
  filter?: Doc
  projection?: Doc | null
  sort?: Doc | null
  skip?: number
  limit?: number
  collation?: Doc | null
  hint?: QueryHint | null
  pipeline?: ExportPipeline
}

export interface ReadOptions {
  signal: AbortSignal
  log: (line: string) => void
  /** Waiting times before the attempts to go on. */
  retryDelays?: number[]
}

/** Servers end a session after 30 minutes without use. */
const SESSION_REFRESH_MS = 5 * 60_000
const RETRY_DELAYS = [1000, 2000, 5000, 10_000, 20_000, 30_000, 60_000]

const NETWORK_ERRORS = new Set(['MongoNetworkError', 'MongoNetworkTimeoutError', 'MongoPoolClearedError', 'MongoServerSelectionError', 'MongoExpiredSessionError'])
/** Primary changes, shutdowns, lost cursors and interrupted operations. */
const TRANSIENT_CODES = new Set([6, 7, 43, 89, 91, 175, 189, 237, 262, 9001, 10107, 11600, 11602, 13435, 13436])

export function isTransient(e: unknown): boolean {
  const err = e as { name?: string; code?: unknown }
  return NETWORK_ERRORS.has(err?.name ?? '') || TRANSIENT_CODES.has(err?.code as number)
}

/** Shared cloud tiers do not allow cursors without a timeout. */
const refusesNoTimeout = (e: unknown): boolean => /notimeout|noCursorTimeout/i.test((e as Error)?.message ?? '')

/** 1 / -1 when the documents come in _id order, so a read can go on after the last one; else 0. */
export function idOrder(spec: ReadSpec): 1 | -1 | 0 {
  if (spec.pipeline || spec.skip || spec.collation || spec.hint) return 0
  const id = spec.projection?._id
  if (id !== undefined && id !== 1 && id !== true && !(typeof id === 'object' && Number(id) === 1)) return 0
  const keys = Object.entries(spec.sort ?? {})
  if (keys.length !== 1 || keys[0][0] !== '_id') return 0
  const d = Number(keys[0][1])
  return d === 1 || d === -1 ? d : 0
}

export async function* readRaw(client: MongoClient, db: string, coll: string, spec: ReadSpec, o: ReadOptions): AsyncGenerator<Buffer> {
  const order = idOrder(spec)
  const delays = o.retryDelays ?? RETRY_DELAYS
  let noCursorTimeout = true
  let read = 0
  /** Bytes of the last document: its _id is where a new cursor starts. */
  let last: Buffer | null = null
  let attempt = 0

  const open = (session: ClientSession): AbstractCursor<unknown> => {
    const common = { raw: true, session, signal: o.signal, collation: collationOption(spec.collation) }
    if (spec.pipeline) {
      const p = spec.pipeline
      const options = { ...common, collation: collationOption(p.collation), allowDiskUse: p.allowDiskUse, maxTimeMS: p.maxTimeMS || undefined, ...hintOption(p.hint) }
      return (coll ? client.db(db).collection(coll).aggregate(p.stages as Document[], options) : client.db(db).aggregate(p.stages as Document[], options)) as unknown as AbstractCursor<unknown>
    }
    const c: Collection<Document> = client.db(db).collection(coll)
    const at = last && (decodeId(last) as Document)
    return c.find((spec.filter ?? {}) as Filter<Document>, {
      ...common,
      ...hintOption(spec.hint),
      noCursorTimeout: noCursorTimeout || undefined,
      projection: spec.projection ?? undefined,
      sort: (spec.sort ?? undefined) as Document | undefined,
      skip: spec.skip || undefined,
      limit: spec.limit ? spec.limit - read + (last && order === 1 ? 1 : 0) : undefined,
      // Index bounds, not a filter: `$gt` would only find _ids of the same type.
      ...(last ? { hint: { _id: 1 }, ...(order === 1 ? { min: { _id: at } } : { max: { _id: at } }) } : {})
    }) as unknown as AbstractCursor<unknown>
  }

  for (;;) {
    const session = client.startSession()
    const refresh = setInterval(() => {
      const id = session.id
      if (id) void client.db('admin').command({ refreshSessions: [id] }).catch(() => {})
    }, SESSION_REFRESH_MS)
    refresh.unref?.()
    let cursor: AbstractCursor<unknown> | null = null
    try {
      cursor = open(session)
      // `min` includes the document the read stopped at.
      let skipFirst = last !== null && order === 1
      for await (const d of cursor) {
        const bytes = asBuffer(d as Uint8Array)
        if (skipFirst) {
          skipFirst = false
          if (idElement(bytes)?.equals(idElement(last!)!)) continue
        }
        yield bytes
        read++
        attempt = 0
        if (order) last = bytes
      }
      return
    } catch (e) {
      if (o.signal.aborted) throw e
      if (!read && noCursorTimeout && refusesNoTimeout(e)) {
        noCursorTimeout = false
        continue
      }
      if (!isTransient(e)) throw e
      const reason = (e as Error).message
      if (read && !order) {
        const hint = spec.pipeline || spec.sort || spec.skip || spec.collation || spec.hint ? '' : ' Reading in _id order (an option of the export) lets it go on after such a break.'
        throw new Error(`The connection broke after ${read.toLocaleString('en-US')} documents and the export cannot go on in the middle of this result: ${reason}.${hint}`, { cause: e })
      }
      if (attempt >= delays.length) throw new Error(`The connection broke and could not be restored after ${attempt} attempts: ${reason}`, { cause: e })
      const wait = delays[attempt++]
      o.log(`Connection problem (${reason}): ${read ? `going on after document ${read.toLocaleString('en-US')}` : 'trying again'} in ${Math.max(1, Math.round(wait / 1000))} s`)
      await sleep(wait, undefined, { signal: o.signal })
    } finally {
      clearInterval(refresh)
      await cursor?.close().catch(() => {})
      await session.endSession().catch(() => {})
    }
  }
}
