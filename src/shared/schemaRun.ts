import type { BsonTypeName } from './bsonValue'
import { TYPE_LABELS } from './bsonValue'
import { flattenFields } from './schema'
import type { SchemaReport } from './schema'

type Doc = Record<string, unknown>

/** Which documents a schema is made from. */
export interface SchemaRequest {
  /** `first` and `last` follow the order of `sort`, else of _id. */
  pick: 'random' | 'first' | 'last' | 'all'
  /** Number of documents, except with `all`. */
  size: number
  filter?: Doc
  /** Only for `first` and `last`. */
  sort?: Doc
  collation?: Doc | null
}

export interface SchemaRunResult {
  report: SchemaReport
  /** Stopped by the user: the report covers the documents read until then. */
  stopped: boolean
}

/** The other end of a sort: every direction turned round. */
export const reversedSort = (sort: Doc): Doc => Object.fromEntries(Object.entries(sort).map(([k, v]) => [k, typeof v === 'object' ? v : Number(v) === -1 ? 1 : -1]))

/** "1,000 random documents", "all documents matching { a: 1 }" … */
export function requestText(r: SchemaRequest, filterText = ''): string {
  const n = r.size.toLocaleString('en-US')
  const what = r.pick === 'all' ? 'all documents' : r.pick === 'random' ? `${n} random documents` : `the ${r.pick} ${n} documents`
  const f = filterText.trim()
  return f && f !== '{}' ? `${what} matching ${f}` : what
}

/** One field of a saved analysis. Values of documents are not kept. */
export interface SnapshotField {
  path: string
  /** Share of documents that have it (0..1). */
  presence: number
  types: { type: BsonTypeName; pct: number }[]
}

export interface SchemaSnapshot {
  id: string
  at: number
  name: string
  /** Which documents it was made from, in words. */
  source: string
  docCount: number
  fields: SnapshotField[]
}

export const snapshotFields = (r: SchemaReport): SnapshotField[] =>
  flattenFields(r.fields).map((f) => ({ path: f.path, presence: f.presence, types: f.types.map((t) => ({ type: t.type, pct: t.pct })) }))

export interface SchemaDifference {
  path: string
  kind: 'added' | 'removed' | 'types' | 'presence'
  before?: SnapshotField
  after?: SnapshotField
}

/** Presence may differ this much between two samples without meaning anything. */
const PRESENCE_NOISE = 0.05

/** What changed from an earlier analysis to a later one. */
export function compareSnapshots(before: readonly SnapshotField[], after: readonly SnapshotField[]): SchemaDifference[] {
  const old = new Map(before.map((f) => [f.path, f]))
  const now = new Map(after.map((f) => [f.path, f]))
  const out: SchemaDifference[] = []
  for (const [path, a] of now) {
    const b = old.get(path)
    if (!b) {
      out.push({ path, kind: 'added', after: a })
      continue
    }
    const names = (f: SnapshotField): string => f.types.map((t) => t.type).sort().join()
    const always = (f: SnapshotField): boolean => f.presence >= 1
    if (names(a) !== names(b)) out.push({ path, kind: 'types', before: b, after: a })
    else if (Math.abs(a.presence - b.presence) > PRESENCE_NOISE || always(a) !== always(b)) out.push({ path, kind: 'presence', before: b, after: a })
  }
  for (const [path, b] of old) if (!now.has(path)) out.push({ path, kind: 'removed', before: b })
  return out.sort((x, y) => x.path.localeCompare(y.path))
}

export const pctText = (x: number): string => {
  const v = x * 100
  if (v > 0 && v < 0.1) return '<0.1%'
  if (v < 100 && v > 99.9) return '>99.9%'
  return `${Number(v.toFixed(1))}%`
}

/** "String 90%, Null 10%" */
export const typesText = (types: readonly { type: BsonTypeName; pct: number }[]): string =>
  types.length === 1 ? TYPE_LABELS[types[0].type] : types.map((t) => `${TYPE_LABELS[t.type]} ${pctText(t.pct)}`).join(', ')
