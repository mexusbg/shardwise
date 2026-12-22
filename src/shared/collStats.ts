import { toDelimited } from './delimited'

/** Size and count of a collection on one shard. */
export interface ShardStats {
  shard: string
  documents: number
  dataSize: number
  storageSize: number
}

/** Sizes in bytes. A missing number has a reason in `missing`. */
export interface CollStats {
  name: string
  kind: 'collection' | 'timeseries' | 'capped'
  documents?: number
  /** The number of documents is the server's estimate. */
  estimated?: boolean
  avgSize?: number
  dataSize?: number
  storageSize?: number
  freeSize?: number
  indexSize?: number
  indexes?: { name: string; size?: number }[]
  /** More than one shard, or a shard key. */
  sharded?: boolean
  shardKey?: Record<string, unknown>
  shards?: ShardStats[]
  compression?: string
  /** Time series: stored buckets. */
  buckets?: number
  capped?: { size: number; max?: number }
  /** Why numbers are missing: from the server, in plain words where the cause is known. */
  missing?: string
  /** Missing because of the user's rights. */
  denied?: boolean
}

type Doc = Record<string, unknown>

const num = (v: unknown): number | undefined => {
  if (v === null || v === undefined) return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

const sum = (docs: Doc[], key: string): number | undefined => {
  let total: number | undefined
  for (const d of docs) {
    const n = num(d[key])
    if (n !== undefined) total = (total ?? 0) + n
  }
  return total
}

/** One result of `$collStats` per shard (or a single one) as the numbers of the whole collection. */
export function mergeStorageStats(name: string, results: Doc[]): CollStats {
  const stats = results.map((r) => (r.storageStats ?? {}) as Doc)
  const ts = stats.map((s) => s.timeseries as Doc | undefined).filter((x): x is Doc => !!x)
  const first = stats[0] ?? {}
  const out: CollStats = { name, kind: ts.length ? 'timeseries' : first.capped ? 'capped' : 'collection' }
  // For time series the server's `count` would be buckets, not measurements.
  const documents = ts.length ? undefined : sum(stats, 'count')
  if (documents !== undefined) out.documents = documents
  const dataSize = sum(stats, 'size')
  if (dataSize !== undefined) {
    out.dataSize = dataSize
    if (documents) out.avgSize = Math.round(dataSize / documents)
  }
  const storageSize = sum(stats, 'storageSize')
  if (storageSize !== undefined) out.storageSize = storageSize
  const freeSize = sum(stats, 'freeStorageSize')
  if (freeSize !== undefined) out.freeSize = freeSize
  const indexSize = sum(stats, 'totalIndexSize')
  if (indexSize !== undefined) out.indexSize = indexSize
  const sizes = new Map<string, number>()
  for (const s of stats) for (const [k, v] of Object.entries((s.indexSizes ?? {}) as Doc)) sizes.set(k, (sizes.get(k) ?? 0) + (num(v) ?? 0))
  out.indexes = [...sizes].map(([n, size]) => ({ name: n, size }))
  const buckets = sum(ts, 'bucketCount')
  if (buckets !== undefined) out.buckets = buckets
  if (first.capped) out.capped = { size: num(first.maxSize) ?? 0, ...(num(first.max) ? { max: num(first.max) } : {}) }
  const comp = /block_compressor=(\w*)/.exec(String((first.wiredTiger as Doc | undefined)?.creationString ?? ''))?.[1]
  if (comp !== undefined) out.compression = comp || 'none'
  if (results.some((r) => r.shard)) {
    out.shards = results.map((r, i) => ({ shard: String(r.shard ?? '?'), documents: num(stats[i].count) ?? 0, dataSize: num(stats[i].size) ?? 0, storageSize: num(stats[i].storageSize) ?? 0 }))
    out.sharded = results.length > 1
  }
  return out
}

export type StatsColumn = 'name' | 'documents' | 'avgSize' | 'dataSize' | 'storageSize' | 'freeSize' | 'indexCount' | 'indexSize'

export const STATS_COLUMNS: { id: StatsColumn; label: string; title: string; size?: boolean }[] = [
  { id: 'name', label: 'Collection', title: '' },
  { id: 'documents', label: 'Documents', title: 'Number of documents' },
  { id: 'avgSize', label: 'Average', title: 'Average size of a document, uncompressed', size: true },
  { id: 'dataSize', label: 'Data', title: 'Size of all documents, uncompressed', size: true },
  { id: 'storageSize', label: 'On disk', title: 'Space the documents take on disk, compressed', size: true },
  { id: 'freeSize', label: 'Free', title: 'Part of the space on disk that is empty and can be used again', size: true },
  { id: 'indexCount', label: 'Indexes', title: 'Number of indexes' },
  { id: 'indexSize', label: 'Index size', title: 'Space all indexes take on disk', size: true }
]

export const statsValue = (s: CollStats, c: StatsColumn): string | number | undefined => (c === 'indexCount' ? s.indexes?.length : s[c])

/** Sorted copy; collections without the number come last in both directions. */
export function sortStats(rows: readonly CollStats[], by: StatsColumn, desc: boolean): CollStats[] {
  return [...rows].sort((a, b) => {
    const [x, y] = [statsValue(a, by), statsValue(b, by)]
    if (x === undefined || y === undefined) return x === y ? a.name.localeCompare(b.name) : x === undefined ? 1 : -1
    const d = typeof x === 'string' ? x.localeCompare(String(y)) : x - Number(y)
    return (desc ? -d : d) || a.name.localeCompare(b.name)
  })
}

/** Totals of the numbers that are known. */
export function totalStats(rows: readonly CollStats[]): Record<Exclude<StatsColumn, 'name' | 'avgSize'>, number> {
  const t = { documents: 0, dataSize: 0, storageSize: 0, freeSize: 0, indexCount: 0, indexSize: 0 }
  for (const r of rows) for (const k of Object.keys(t) as (keyof typeof t)[]) t[k] += Number(statsValue(r, k) ?? 0)
  return t
}

/** One row per collection, sizes in bytes. */
export function statsCsv(db: string, rows: readonly CollStats[]): string {
  return toDelimited(
    rows.map((r) => ({
      database: db,
      collection: r.name,
      kind: r.kind,
      documents: r.documents,
      documentsAreEstimated: r.documents === undefined ? undefined : !!r.estimated,
      averageBytes: r.avgSize,
      dataBytes: r.dataSize,
      storageBytes: r.storageSize,
      freeBytes: r.freeSize,
      indexes: r.indexes?.length,
      indexBytes: r.indexSize,
      indexSizes: r.indexes?.map((i) => (i.size === undefined ? i.name : `${i.name}=${i.size}`)).join('; '),
      compression: r.compression,
      shards: r.shards?.map((s) => `${s.shard}=${s.documents} documents, ${s.dataSize} bytes`).join('; '),
      missing: r.missing
    })),
    {
      fields: ['database', 'collection', 'kind', 'documents', 'documentsAreEstimated', 'averageBytes', 'dataBytes', 'storageBytes', 'freeBytes', 'indexes', 'indexBytes', 'indexSizes', 'compression', 'shards', 'missing'],
      recordSeparator: '\r\n',
      guardFormulas: true
    }
  )
}
