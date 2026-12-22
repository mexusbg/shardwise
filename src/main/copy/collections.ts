import { randomBytes } from 'crypto'
import { MongoServerError } from 'mongodb'
import type { CollectionInfo as DriverCollectionInfo, Db, Document } from 'mongodb'
import type { Doc } from '@shared/api'
import type { CopyEntryType, CopyPlanEntry } from '@shared/copyApi'
import { asBuffer, orderedDoc } from '../mongo/rawBson'
import { isAccessError, reason } from './errors'

/** Reading and creating the collections and views of a copy. */

export interface SourceInfo {
  name: string
  type: CopyEntryType
  options: Doc
  uuid?: string
}

const infoOf = (c: DriverCollectionInfo): SourceInfo => {
  const uuid = (c as { info?: { uuid?: { toString(): string } } }).info?.uuid
  return { name: c.name, type: (c.type ?? 'collection') as CopyEntryType, options: (c.options ?? {}) as Doc, uuid: uuid && String(uuid) }
}

/** Still the collection that was listed before? */
export const isSame = (now: SourceInfo | null, before: SourceInfo): boolean => now?.type === before.type && now.uuid === before.uuid

export async function collectionInfos(db: Db, side: 'source' | 'target' = 'source'): Promise<Map<string, SourceInfo>> {
  try {
    const list = (await db.listCollections({}).toArray()) as DriverCollectionInfo[]
    return new Map(list.map((c) => [c.name, infoOf(c)]))
  } catch (e) {
    if (!isAccessError(e as Error)) throw e
    throw new Error(
      `The user of the ${side} connection may not list the collections of "${db.databaseName}". It needs the role "${side === 'source' ? 'read' : 'readWrite'}" on this database. (${reason(e)})`
    )
  }
}

export async function collectionInfo(db: Db, name: string): Promise<SourceInfo | null> {
  const c = (await db.listCollections({ name }).next()) as DriverCollectionInfo | null
  return c && infoOf(c)
}

/** The pipeline of a view with its field order (a $sort or $group on integer-like names depends on it). */
export async function viewPipeline(db: Db, name: string): Promise<unknown[] | null> {
  try {
    const raw = (await db.listCollections({ name }, { raw: true }).next()) as unknown
    const pipeline = (orderedDoc(asBuffer(raw as Uint8Array)).get('options') as Map<string, unknown>).get('pipeline')
    return Array.isArray(pipeline) ? pipeline : null
  } catch {
    return null
  }
}

const CREATE_OPTION_KEYS = [
  'validator',
  'validationLevel',
  'validationAction',
  'collation',
  'capped',
  'size',
  'max',
  'timeseries',
  'expireAfterSeconds',
  'clusteredIndex',
  'changeStreamPreAndPostImages'
]
/** Settings of the storage engine: another server may not take them, and the collection works without. */
const STORAGE_KEYS = ['storageEngine', 'indexOptionDefaults']
const SILENT_KEYS = ['uuid', 'autoIndexId', 'temp', 'flags', 'viewOn', 'pipeline']

const isEmpty = (v: unknown): boolean => !!v && typeof v === 'object' && Object.keys(v).length === 0

/** createCollection options of a source collection that are safe to pass back to `create`. */
export function creationOptions(o: Doc): Doc {
  const out: Doc = {}
  for (const k of [...CREATE_OPTION_KEYS, ...STORAGE_KEYS]) if (o[k] !== undefined && !(STORAGE_KEYS.includes(k) && isEmpty(o[k]))) out[k] = o[k]
  if (out.timeseries && typeof out.timeseries === 'object') {
    const ts = { ...(out.timeseries as Doc) }
    // listCollections reports the bucketing derived from the granularity; passing both is rejected.
    if (ts.granularity) {
      delete ts.bucketMaxSpanSeconds
      delete ts.bucketRoundingSeconds
    }
    out.timeseries = ts
  }
  if (out.clusteredIndex && typeof out.clusteredIndex === 'object') {
    const ci = { ...(out.clusteredIndex as Doc) }
    delete ci.v
    out.clusteredIndex = ci
  }
  if (!out.capped) {
    delete out.size
    delete out.max
  }
  return out
}

/** Source options a copy leaves behind (for the log). */
export const optionsLeftBehind = (o: Doc): string[] => Object.keys(o).filter((k) => ![...CREATE_OPTION_KEYS, ...STORAGE_KEYS, ...SILENT_KEYS].includes(k))

/** Creates the collection; when the server refuses the storage settings, without them. Returns the options used. */
export async function createWith(db: Db, name: string, options: Doc): Promise<{ options: Doc; without?: string }> {
  try {
    await db.createCollection(name, options as never)
    return { options }
  } catch (e) {
    const storage = STORAGE_KEYS.filter((k) => k in options)
    if (!storage.length || !(e instanceof MongoServerError)) throw e
    const rest = Object.fromEntries(Object.entries(options).filter(([k]) => !storage.includes(k)))
    await db.createCollection(name, rest as never)
    return { options: rest, without: `${storage.join(', ')}: ${reason(e)}` }
  }
}

/** Name of a short-lived empty collection used for checks on the target. */
export const checkName = (): string => `shardwise_check_${randomBytes(6).toString('hex')}`

/**
 * Tries out, under another name, what will be created in place of a collection that is about to be dropped. Throws
 * the server's reason when it cannot be; returns the options the server takes.
 */
export async function tryCreate(db: Db, name: string, options: Doc, also: (tmp: string) => Promise<void> = async () => {}): Promise<{ options: Doc; without?: string }> {
  const tmp = checkName()
  let used: { options: Doc; without?: string }
  try {
    used = await createWith(db, tmp, options)
  } catch (e) {
    // The right to create may be limited to the one name; then only the real attempt can tell more.
    if (isAccessError(e as Error) && (await mayCreate(db, name))) return { options }
    throw e
  }
  try {
    await also(tmp)
  } finally {
    await db
      .collection(tmp)
      .drop()
      .catch(() => {})
  }
  return used
}

/** Does the user hold createCollection for exactly this name? */
async function mayCreate(db: Db, name: string): Promise<boolean> {
  try {
    const s = await db.command({ connectionStatus: 1, showPrivileges: true })
    const list = (s.authInfo?.authenticatedUserPrivileges ?? []) as { resource?: Document; actions?: string[] }[]
    return list.some((p) => p.resource?.db === db.databaseName && p.resource?.collection === name && p.actions?.includes('createCollection'))
  } catch {
    return false
  }
}

type Stage = Map<string, unknown> | Record<string, unknown>
const isStage = (v: unknown): v is Stage => !!v && typeof v === 'object' && !Array.isArray(v)

/** The same object or Map with some fields changed, in the same order. */
function changed(v: Stage, change: (key: string, value: unknown) => unknown): Stage {
  const list = (v instanceof Map ? [...v] : Object.entries(v)).map(([k, x]): [string, unknown] => [k, change(k, x)])
  return v instanceof Map ? new Map(list) : Object.fromEntries(list)
}

/**
 * A pipeline with the name of every collection its stages read replaced by `rename(name)`. Only the places where a
 * stage names a collection count; a field or a value called "from" stays.
 */
export function mapReads(pipeline: unknown, rename: (name: string) => string): unknown {
  if (!Array.isArray(pipeline)) return pipeline
  const inner = (v: unknown): unknown => mapReads(v, rename)
  const pipelines = (v: unknown): unknown => (isStage(v) ? changed(v, (_, p) => inner(p)) : v)
  /** `key`: the field with the collection. */
  const reads = (v: unknown, key: string): unknown =>
    isStage(v) ? changed(v, (k, x) => (k === key && typeof x === 'string' ? rename(x) : k === 'pipeline' ? inner(x) : x)) : v
  const stage = (op: string, v: unknown): unknown => {
    if (op === '$lookup' || op === '$graphLookup') return reads(v, 'from')
    if (op === '$unionWith') return typeof v === 'string' ? rename(v) : reads(v, 'coll')
    if (op === '$facet') return pipelines(v)
    if ((op === '$rankFusion' || op === '$scoreFusion') && isStage(v))
      return changed(v, (k, x) => (k === 'input' && isStage(x) ? changed(x, (i, p) => (i === 'pipelines' ? pipelines(p) : p)) : x))
    return v
  }
  return pipeline.map((s) => (isStage(s) ? changed(s, stage) : s))
}

/** The collections and views a view reads: the one it stands on, then those of its stages. */
export function viewReads(options: { viewOn?: unknown; pipeline?: unknown }): string[] {
  const out = new Set(typeof options.viewOn === 'string' ? [options.viewOn] : [])
  mapReads(options.pipeline, (n) => {
    out.add(n)
    return n
  })
  return [...out]
}

/** Views ordered so that a view comes after the views it reads. */
export function orderViews(views: CopyPlanEntry[], reads: (view: string) => string[]): CopyPlanEntry[] {
  const bySource = new Map(views.map((v) => [v.source, v]))
  const out: CopyPlanEntry[] = []
  const seen = new Set<string>()
  const visit = (v: CopyPlanEntry, depth = 0): void => {
    if (seen.has(v.source) || depth > 50) return
    seen.add(v.source)
    for (const name of reads(v.source)) {
      const dep = bySource.get(name)
      if (dep) visit(dep, depth + 1)
    }
    out.push(v)
  }
  views.forEach((v) => visit(v))
  return out
}

export function validName(name: string): string | null {
  if (!name.trim()) return 'A collection name is empty'
  if (name.includes('$')) return `Collection names cannot contain "$": ${name}`
  if (name.startsWith('system.')) return `Collection names cannot start with "system.": ${name}`
  if (name.includes('\0')) return 'Collection names cannot contain null characters'
  return null
}

export function validDbName(name: string): string | null {
  if (!name.trim()) return 'Enter a target database name'
  if (/[/\\. "$*<>:|?\0]/.test(name)) return `Invalid database name: ${name}`
  return null
}
