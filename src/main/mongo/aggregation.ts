import type { AggregateOptions as DriverAggregateOptions, CollationOptions, Document, MongoClient } from 'mongodb'
import type { AggregateOptions, AggregateResult, Doc } from '@shared/api'
import { MAX_RESULT_DOCS } from '@shared/pipeline'
import { decodeDoc } from './rawDoc'
import { hintOption } from './ops'
import { checkExplain } from './runs'
import type { RunOptions } from './runs'

type Verbosity = 'queryPlanner' | 'executionStats' | 'allPlansExecution'

/** The limit of a run (`run.maxTimeMS`, 0 = none) wins over the one in the options. */
function driverOptions(opts: AggregateOptions, run: RunOptions = {}): DriverAggregateOptions & { signal?: AbortSignal } {
  const o: DriverAggregateOptions = hintOption(opts.hint)
  if (opts.allowDiskUse) o.allowDiskUse = true
  const limit = run.maxTimeMS ?? opts.maxTimeMS
  if (limit && limit > 0) o.maxTimeMS = limit
  if (opts.collation && Object.keys(opts.collation).length) o.collation = opts.collation as unknown as CollationOptions
  return { ...o, ...(run.signal ? { signal: run.signal } : {}), ...(run.comment ? { comment: run.comment } : {}) }
}

/**
 * Run a pipeline. Returns at most MAX_RESULT_DOCS + 1 documents: one more than the cap means the
 * result was truncated (previews pass their own trailing $limit).
 */
export async function aggregate(client: MongoClient, db: string, coll: string, pipeline: Doc[], opts: AggregateOptions = {}, run?: RunOptions): Promise<AggregateResult> {
  const t0 = performance.now()
  const cursor = client
    .db(db)
    .collection(coll)
    .aggregate(pipeline as Document[], { ...driverOptions(opts, run), raw: true, batchSize: Math.min(MAX_RESULT_DOCS + 1, 1000) })
  const docs: Doc[] = []
  try {
    for await (const d of cursor) {
      docs.push(decodeDoc(d as unknown as Uint8Array).doc)
      if (docs.length > MAX_RESULT_DOCS) break
    }
  } finally {
    await cursor.close().catch(() => {})
  }
  return { docs, ms: Math.round(performance.now() - t0) }
}

export async function explainAggregate(
  client: MongoClient,
  db: string,
  coll: string,
  pipeline: Doc[],
  opts: AggregateOptions = {},
  verbosity: Verbosity = 'queryPlanner',
  run?: RunOptions
): Promise<Doc> {
  const o = driverOptions(opts, run)
  const { maxTimeMS } = o
  delete o.maxTimeMS
  const report = await client
    .db(db)
    .collection(coll)
    .aggregate(pipeline as Document[], o)
    .explain(maxTimeMS ? { verbosity, maxTimeMS } : verbosity)
  return checkExplain(report) as Doc
}

export async function createView(client: MongoClient, db: string, name: string, viewOn: string, pipeline: Doc[], collation?: Doc): Promise<void> {
  if (!name.trim()) throw new Error('View name is required')
  await client.db(db).createCollection(name, { viewOn, pipeline: pipeline as Document[], ...(collation ? { collation: collation as unknown as CollationOptions } : {}) })
}
