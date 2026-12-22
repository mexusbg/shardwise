import type { CollationOptions, Document, Filter, MongoClient } from 'mongodb'
import type { CopyResultSource } from '@shared/copyApi'
import { hintOption } from '../mongo/ops'
import type { SourceInfo } from './collections'
import type { RawCursor } from './documents'
import { brief } from './errors'

/** A query or pipeline as the source of a copy. */

const given = (d?: object | null): boolean => !!d && Object.keys(d).length > 0

/** Stages that write themselves, or never come to an end. */
const REFUSED: Record<string, string> = {
  $out: 'The pipeline writes its result itself ($out). Remove this stage to copy the result',
  $merge: 'The pipeline writes its result itself ($merge). Remove this stage to copy the result',
  $changeStream: 'A change stream has no end; its result cannot be copied'
}

export function checkResultSource(s: CopyResultSource): string | null {
  if (s.kind === 'find') return null
  if (!Array.isArray(s.pipeline)) return 'The pipeline is not a list of stages'
  for (const stage of s.pipeline) for (const k of Object.keys(stage ?? {})) if (REFUSED[k]) return REFUSED[k]
  return null
}

export function describeResultSource(s: CopyResultSource): string {
  if (s.kind === 'aggregate') return `pipeline ${brief(s.pipeline, 300)}`
  const parts = [`filter ${brief(s.filter ?? {})}`]
  if (given(s.projection)) parts.push(`projection ${brief(s.projection)}`)
  if (given(s.sort)) parts.push(`sort ${brief(s.sort)}`)
  if (s.skip) parts.push(`skip ${s.skip}`)
  if (s.limit) parts.push(`limit ${s.limit}`)
  return parts.join(', ')
}

/** Has the documents of one reply ready before the copy asks for them, so an invalid query fails right away. */
class StartedCursor implements RawCursor {
  private first: unknown[] | null = null

  constructor(private cursor: RawCursor) {}

  async start(): Promise<this> {
    const d = await this.cursor.next()
    this.first = d === null || d === undefined ? [] : [d, ...this.cursor.readBufferedDocuments()]
    return this
  }

  async next(): Promise<unknown> {
    if (this.first) {
      const d = this.first.shift() ?? null
      if (!this.first.length) this.first = null
      return d
    }
    return this.cursor.next()
  }

  readBufferedDocuments(): unknown[] {
    const rest = this.first ?? this.cursor.readBufferedDocuments()
    this.first = null
    return rest
  }

  get id(): RawCursor['id'] {
    return this.first ? undefined : this.cursor.id
  }

  close(): Promise<void> {
    return this.cursor.close()
  }
}

/**
 * Can the result be read again by `_id` after a failure? Only the plain documents of a collection can: an order,
 * a limit or a pipeline would give other documents from the middle on, and a view has no `_id` index.
 */
export function canReadById(s: CopyResultSource, from: SourceInfo | null | undefined): boolean {
  if (s.kind !== 'find' || given(s.sort) || s.skip || s.limit || given(s.collation)) return false
  if (Object.entries(s.projection ?? {}).some(([k, v]) => (k === '_id' && v !== 1 && v !== true) || k.startsWith('_id.'))) return false
  return from?.type === 'collection' && !from.options.capped
}

/** `sorted`: the result has an order of its own, which the target should keep. */
export async function openResult(client: MongoClient, s: CopyResultSource, batchSize: number, signal: AbortSignal): Promise<{ cursor: RawCursor; sorted: boolean }> {
  const coll = client.db(s.db).collection(s.coll)
  const collation = given(s.collation) ? { collation: s.collation as unknown as CollationOptions } : {}
  let cursor: unknown
  let sorted: boolean
  if (s.kind === 'find') {
    sorted = given(s.sort)
    cursor = coll.find((s.filter ?? {}) as Filter<Document>, {
      raw: true,
      batchSize,
      signal,
      ...collation,
      ...(given(s.projection) ? { projection: s.projection as Document } : {}),
      ...(sorted ? { sort: s.sort as never, allowDiskUse: true } : {}),
      ...hintOption(s.hint),
      ...(s.skip ? { skip: s.skip } : {}),
      ...(s.limit ? { limit: s.limit } : {})
    })
  } else {
    sorted = s.pipeline.some((stage) => '$sort' in stage || '$sortByCount' in stage)
    cursor = coll.aggregate(s.pipeline as Document[], { raw: true, batchSize, signal, ...collation, ...(s.allowDiskUse ? { allowDiskUse: true } : {}), ...hintOption(s.hint) })
  }
  const started = new StartedCursor(cursor as RawCursor)
  try {
    return { cursor: await started.start(), sorted }
  } catch (e) {
    await started.close().catch(() => {})
    throw e
  }
}
