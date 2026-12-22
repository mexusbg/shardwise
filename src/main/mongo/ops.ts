import type { UpdateRequest, UpdateResult } from '@shared/api'
import { updateProblem } from '@shared/updateDocuments'
import { MongoBulkWriteError, MongoNetworkError } from 'mongodb'
import type { CollationOptions, Collection, Document, Filter, MongoClient, UpdateResult as DriverUpdateResult } from 'mongodb'
import { toCollation } from '@shared/collation'
import { collectPaths, joinPath, parentPath } from '@shared/docPaths'
import { isPlainDoc, shellText } from '@shared/bsonValue'
import { getPath } from '@shared/docPaths'
import { planWrite, sameValue } from '@shared/docEdit'
import type { WritePlan } from '@shared/docEdit'
import { partlyAdded } from '@shared/insertErrors'
import { mergeEdit } from '@shared/docMerge'
import type { DocIssue } from '@shared/docIssues'
import type { CollectionInfo, DatabaseInfo, Doc, DocScope, FieldOp, FindRequest, FindResult, IndexInfo, OpenedDocument, ProfileQuery, ProfilingStatus, QueryHint, SaveDocumentRequest, SaveDocumentResult, WriteResult } from '@shared/api'
import type { ConnectionConfig } from '@shared/connection'
import type { WriteOptions } from '@shared/changeHistoryApi'
import { captureBefore, docIdText, readByIds, recordUpdated, undoInfo } from '../changes/recorder'
import type { ChangeBatch, ConnRecorder } from '../changes/recorder'
import { decodeDoc, docVersion } from './rawDoc'
import { checkExplain } from './runs'
import { EXACT, MAX_GUARDED_BYTES, refusesGuard, unchangedFilter } from './unchanged'
import type { RunOptions } from './runs'

export type { OpenedDocument }

/** Keep Int32 / Double / Long wrappers so edits can preserve the stored type. */
export const RAW_TYPES = { promoteValues: false, promoteLongs: false } as const

/** Validated `collation` driver option (undefined = none); an invalid document throws a readable error. */
export function collationOption(v: unknown): CollationOptions | undefined {
  return toCollation(v) as CollationOptions | undefined
}

/** `hint` driver option; '' and {} mean none. */
export function hintOption(v: QueryHint | null | undefined): { hint?: string | Document } {
  if (!v || (typeof v === 'object' && !Object.keys(v).length)) return {}
  return { hint: v }
}

const runOptions = (o: RunOptions): { signal?: AbortSignal; comment?: string; maxTimeMS?: number } => ({
  ...(o.signal ? { signal: o.signal } : {}),
  ...(o.comment ? { comment: o.comment } : {}),
  ...(o.maxTimeMS ? { maxTimeMS: o.maxTimeMS } : {})
})

const isUnauthorized = (e: unknown): boolean => {
  const err = e as { code?: number; codeName?: string }
  return err.code === 13 || err.codeName === 'Unauthorized'
}

/** Databases named by the user's roles and privileges (`connectionStatus` with showPrivileges). */
export function rolesDatabases(status: Document): string[] {
  const info = (status.authInfo ?? status) as Document
  const names = new Set<string>()
  for (const r of (info.authenticatedUserRoles ?? []) as { db?: unknown }[]) if (typeof r?.db === 'string') names.add(r.db)
  for (const p of (info.authenticatedUserPrivileges ?? []) as { resource?: { db?: unknown } }[]) if (typeof p?.resource?.db === 'string') names.add(p.resource.db)
  // '' stands for "any database"; $external only holds external users.
  names.delete('')
  names.delete('$external')
  return [...names]
}

/** Listed databases plus extra names (without size), sorted by name. */
export function mergeDatabases(listed: DatabaseInfo[], extra: Iterable<string>): DatabaseInfo[] {
  const out = new Map(listed.map((d) => [d.name, d]))
  for (const name of extra) if (name && !out.has(name)) out.set(name, { name })
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Databases for the tree. auto: listDatabases (retried with authorizedDatabases for users without the
 * privilege), plus databases the user's roles grant access to, plus the connection's extra names. manual: only
 * the connection's names.
 */
export async function listDatabases(client: MongoClient, cfg?: ConnectionConfig): Promise<DatabaseInfo[]> {
  const vis = cfg?.databases
  const manual = vis?.names ?? []
  if (vis?.mode === 'manual' && manual.length) return mergeDatabases([], manual)
  const admin = client.db('admin').admin()
  let listed: DatabaseInfo[] | null = null
  try {
    listed = (await admin.listDatabases()).databases.map((d) => ({ name: d.name, sizeOnDisk: d.sizeOnDisk }))
  } catch (e) {
    if (!isUnauthorized(e)) throw e
    try {
      listed = (await admin.listDatabases({ nameOnly: true, authorizedDatabases: true })).databases.map((d) => ({ name: d.name }))
    } catch (e2) {
      if (!isUnauthorized(e2)) throw e2
    }
  }
  const extra = new Set(manual)
  try {
    for (const n of rolesDatabases(await client.db('admin').command({ connectionStatus: 1, showPrivileges: true }))) extra.add(n)
  } catch {
    // connectionStatus is allowed for every user; a failure only loses the role-derived names.
  }
  if (!listed?.length) {
    // Nothing listed: show the databases the connection settings name.
    if (cfg?.options.defaultDb) extra.add(cfg.options.defaultDb)
    if (cfg?.auth.authSource && cfg.auth.authSource !== '$external') extra.add(cfg.auth.authSource)
  }
  return mergeDatabases(listed ?? [], extra)
}

export async function listCollections(client: MongoClient, db: string): Promise<CollectionInfo[]> {
  const list = await client.db(db).listCollections({}, { authorizedCollections: true }).toArray()
  return list
    .map((c) => ({ name: c.name, type: (c.type ?? 'collection') as CollectionInfo['type'] }))
    .sort((a, b) => {
      const sa = a.name.startsWith('system.') ? 1 : 0
      const sb = b.name.startsWith('system.') ? 1 : 0
      return sa - sb || a.name.localeCompare(b.name)
    })
}

export async function estimatedCount(client: MongoClient, db: string, coll: string): Promise<number> {
  try {
    return await client.db(db).collection(coll).estimatedDocumentCount({ maxTimeMS: 5000 })
  } catch {
    return -1
  }
}

/** Documents as raw BSON decoded here, so that nothing is lost without being noticed (see rawDoc.ts). */
export async function find(client: MongoClient, db: string, coll: string, req: FindRequest, limit: number | RunOptions = 0): Promise<FindResult> {
  const o: RunOptions = typeof limit === 'number' ? { maxTimeMS: limit } : limit
  const collation = collationOption(req.collation)
  const t0 = performance.now()
  const raws = (await client
    .db(db)
    .collection(coll)
    .find(req.filter as Filter<Document>, {
      raw: true,
      projection: req.projection ?? undefined,
      sort: (req.sort ?? undefined) as Document | undefined,
      skip: req.skip || undefined,
      limit: req.limit || undefined,
      collation,
      ...hintOption(req.hint),
      ...runOptions(o)
    })
    .toArray()) as unknown as Uint8Array[]
  const ms = Math.round(performance.now() - t0)
  const issues: Record<number, DocIssue[]> = {}
  const docs = raws.map((r, i) => {
    const d = decodeDoc(r)
    if (d.issues.length) issues[i] = d.issues
    return d.doc
  })
  return { docs, ms, ...(Object.keys(issues).length ? { issues } : {}) }
}

function usesAny(v: unknown, names: string[]): boolean {
  if (Array.isArray(v)) return v.some((x) => usesAny(x, names))
  return isPlainDoc(v) && Object.entries(v).some(([k, x]) => names.includes(k) || usesAny(x, names))
}

/** `collation` only matters with a filter: it decides which strings match. */
export async function count(client: MongoClient, db: string, coll: string, filter: Doc, limit: number | RunOptions = 0, collation?: Doc | null, hint?: QueryHint | null): Promise<number> {
  const o: RunOptions = typeof limit === 'number' ? { maxTimeMS: limit } : limit
  const { signal, ...rest } = runOptions(o)
  // countDocuments is an aggregation, where these are not allowed.
  if (usesAny(filter, ['$where', '$near', '$nearSphere'])) {
    const cmd = { count: coll, query: filter, ...hintOption(hint), ...(toCollation(collation) ? { collation: collationOption(collation) } : {}), ...rest }
    return Number((await client.db(db).command(cmd, { signal })).n)
  }
  return client
    .db(db)
    .collection(coll)
    .countDocuments(filter as Filter<Document>, { collation: collationOption(collation), ...hintOption(hint), ...runOptions(o) })
}

export async function sampleFields(client: MongoClient, db: string, coll: string, size: number): Promise<string[]> {
  const docs = (await client
    .db(db)
    .collection(coll)
    .aggregate([{ $sample: { size } }], RAW_TYPES)
    .toArray()) as Doc[]
  return collectPaths(docs)
}

const readRaw = async (c: Collection, id: unknown): Promise<Uint8Array | null> => (await c.findOne({ _id: id } as Filter<Document>, { raw: true })) as unknown as Uint8Array | null

export async function getDocument(client: MongoClient, db: string, coll: string, id: unknown): Promise<Doc | null> {
  const raw = await readRaw(client.db(db).collection(coll), id)
  return raw && decodeDoc(raw).doc
}

export async function openDocument(client: MongoClient, db: string, coll: string, id: unknown): Promise<OpenedDocument | null> {
  const raw = await readRaw(client.db(db).collection(coll), id)
  return raw && { ...decodeDoc(raw), version: docVersion(raw) }
}

const plural = (n: number, w: string): string => `${n.toLocaleString('en-US')} ${w}${n === 1 ? '' : 's'}`
const short = (v: unknown): string => {
  const s = shellText(v)
  return s.length > 120 ? `${s.slice(0, 117)}…` : s
}

/** `rec` records the inserted ids in Change History so the insert can be undone. */
export async function insertDocuments(client: MongoClient, db: string, coll: string, docs: Doc[], rec?: ConnRecorder): Promise<number> {
  if (!docs.length) return 0
  const batch = rec?.begin(db, coll, 'edit', `Insert ${plural(docs.length, 'document')}`) ?? null
  const record = (ids: Record<number, unknown> | undefined): void => {
    if (batch && ids) batch.add(Object.entries(ids).map(([i, id]) => ({ op: 'insert', docId: id, after: { _id: id, ...docs[Number(i)] } })))
  }
  try {
    const r = await client.db(db).collection(coll).insertMany(docs as Document[], { ordered: true })
    record(r.insertedIds)
    return r.insertedCount
  } catch (e) {
    record((e as { insertedIds?: Record<number, unknown> }).insertedIds)
    if (docs.length > 1 && e instanceof MongoBulkWriteError) throw new Error(partlyAdded(e.insertedCount, docs.length, e.message), { cause: e })
    if (e instanceof MongoNetworkError) throw new Error(`The connection broke, so documents may have been added or not. Look before you try again. ${e.message}`, { cause: e })
    throw e
  }
}

export async function replaceDocument(client: MongoClient, db: string, coll: string, id: unknown, doc: Doc, rec?: ConnRecorder): Promise<WriteResult> {
  const { _id, ...rest } = doc
  if (_id !== undefined && !sameValue(_id, id)) throw new Error('_id field cannot be changed')
  const c = client.db(db).collection(coll)
  const batch = rec?.begin(db, coll, 'edit', 'Replace document') ?? null
  const before = await captureBefore(c, { _id: id }, batch)
  const r = await c.replaceOne({ _id: id } as Filter<Document>, rest)
  if (r.matchedCount === 0) throw new Error('Document not found (it may have been deleted)')
  await recordUpdated(c, batch, before, 'replace')
  return { matched: r.matchedCount, modified: r.modifiedCount }
}

/** Top-level fields that differ between two states of a document. */
function changedFields(a: Doc, b: Doc): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !sameValue(a[k], b[k]))
}

/**
 * Saves an edit: the difference between `base` and `next` as $set / $unset, or the whole document when names or
 * the order of fields need it. The stored document must still be the one that was opened (for one value: still
 * hold that value), otherwise nothing is written and the current state comes back.
 */
export async function saveDocument(client: MongoClient, db: string, coll: string, id: unknown, req: SaveDocumentRequest, rec?: ConnRecorder): Promise<SaveDocumentResult> {
  const c = client.db(db).collection(coll)
  const path = req.path ? req.path.split('.') : []
  if (path[0] === '_id') throw new Error('_id field cannot be changed')
  const next = req.next.v
  if (!path.length && !sameValue((req.base.v as Doc)?._id, (next as Doc)?._id)) throw new Error('_id field cannot be changed')

  let compared: string | undefined
  for (let attempt = 0; ; attempt++) {
    const raw = await readRaw(c, id)
    const stored = raw && decodeDoc(raw)
    const version = raw ? docVersion(raw) : undefined
    const same = !!stored && (path.length ? sameValue(getPath(stored.doc, req.path!), req.base.v) : version === req.version)
    const conflict = (lost?: string[]): SaveDocumentResult => {
      const changed = path.length ? [req.path!] : stored ? changedFields(req.base.v as Doc, stored.doc) : []
      return { state: 'conflict', current: stored?.doc ?? null, issues: stored?.issues ?? [], version, changed, ...(lost ? { lost } : {}) }
    }
    if (!stored || (!same && !req.force)) return conflict()
    let plan: WritePlan
    if (same || path.length) plan = planWrite(req.base.v, next, stored.issues, path)
    else {
      const merged = mergeEdit(req.base.v as Doc, next as Doc, stored.doc)
      if (merged.lost) return conflict(merged.lost)
      plan = planWrite(stored.doc, merged.doc, stored.issues)
    }
    if (plan.kind === 'none') return { state: 'unchanged' }

    const batch = rec?.begin(db, coll, 'edit', path.length ? `$set ${req.path}` : 'Edit document') ?? null
    const before = await captureBefore(c, { _id: id }, batch)
    // The write itself checks that nobody was faster, where the document can be compared exactly.
    // Refused although nothing changed: the comparison is stricter than ours, so it is left out the next time.
    const guard = compared !== version && !stored.issues.length && raw!.length <= MAX_GUARDED_BYTES
    compared = version
    const filter = guard ? unchangedFilter(id, stored.doc) : ({ _id: id } as Filter<Document>)
    let matched: number
    try {
      matched = await write(c, filter, plan, guard)
    } catch (e) {
      if (guard && refusesGuard((e as { code?: unknown }).code)) continue
      throw e
    }
    // Somebody changed it just now: the next round finds out.
    if (!matched) {
      if (attempt < 5) continue
      throw new Error('Not saved: the document is being changed all the time. Try again.')
    }
    await recordUpdated(c, batch, before, plan.kind === 'replace' ? 'replace' : 'update')
    const now = await readRaw(c, id)
    const after = now ? decodeDoc(now) : { doc: {}, issues: [] }
    const appended = plan.kind === 'update' && plan.appended.length ? { appended: plan.appended.map((p) => p.join('.')) } : {}
    return { state: 'saved', ...after, ...appended, undo: undoInfo(batch) }
  }
}

async function write(c: Collection, filter: Filter<Document>, plan: Exclude<WritePlan, { kind: 'none' }>, guard: boolean): Promise<number> {
  // The comparison is an exact one, whatever the default collation of the collection.
  const options = guard ? { collation: EXACT } : {}
  if (plan.kind === 'replace') {
    // _id goes with it, so that it keeps its place; a different one was refused above.
    return (await c.replaceOne(filter, plan.doc as Document, options)).matchedCount
  }
  const update: Document = {}
  if (plan.set.length) update.$set = Object.fromEntries(plan.set.map((s) => [s.path.join('.'), s.value]))
  if (plan.unset.length) update.$unset = Object.fromEntries(plan.unset.map((p) => [p.join('.'), '']))
  return (await c.updateOne(filter, update, options)).matchedCount
}

/** Collation of a filter scope (strings match as in the query tab that chose the documents). */
export const scopeCollation = (scope: DocScope): CollationOptions | undefined => (scope.kind === 'filter' ? collationOption(scope.collation) : undefined)

export function scopeFilter(scope: DocScope): Doc {
  switch (scope.kind) {
    case 'ids':
      return scope.ids.length === 1 ? { _id: scope.ids[0] } : { _id: { $in: scope.ids } }
    case 'filter':
      return scope.filter
    case 'all':
      return {}
  }
}

/**
 * Matches documents in which a field name that contains a dot lies on the path, e.g. a field named "a.b" for the path
 * a.b: an update would change another field than the one that is meant. Undefined for a path of one name.
 */
export function dottedNameOnPath(path: string): Doc | undefined {
  const segs = path.split('.')
  if (segs.length < 2) return undefined
  const level = (container: unknown, i: number): Doc => {
    const names = segs.slice(i + 1).map((_, n) => segs.slice(i, i + 2 + n).join('.'))
    const keys = { $map: { input: { $cond: [{ $eq: [{ $type: '$$c' }, 'object'] }, { $objectToArray: '$$c' }, []] }, as: 'f', in: '$$f.k' } }
    const here = { $gt: [{ $size: { $setIntersection: [keys, { $literal: names }] } }, 0] }
    const seg = segs[i]
    const deeper = i < segs.length - 2 && seg !== '' && !seg.startsWith('$')
    const field = `$$c.${seg}`
    const next = /^\d{1,9}$/.test(seg) ? { $cond: [{ $isArray: ['$$c'] }, { $arrayElemAt: ['$$c', Number(seg)] }, field] } : field
    return { $let: { vars: { c: container }, in: deeper ? { $or: [here, level(next, i + 1)] } : here } }
  }
  return { $expr: level('$$ROOT', 0) }
}

async function refuseDottedNames(c: Collection, filter: Doc, path: string, collation?: CollationOptions): Promise<void> {
  const dotted = dottedNameOnPath(path)
  if (!dotted) return
  let hit: Document | null
  try {
    hit = await c.findOne({ $and: [filter, dotted] } as Filter<Document>, { projection: { _id: 1 }, collation })
  } catch (e) {
    // An old or compatible server without these operators: what the window shows was checked there.
    if (refusesGuard((e as { code?: unknown }).code)) return
    throw e
  }
  if (hit) throw new Error(`Nothing was changed: the document with _id ${short(hit._id)} has a field whose name contains a dot, so "${path}" would reach another field than the one with this name. Edit such documents as JSON.`)
}

/** With `rec`, before images are captured first; more documents than the per-operation cap fail unless `opts.allowWithoutHistory`. */
export async function updateField(client: MongoClient, db: string, coll: string, scope: DocScope, op: FieldOp, opts?: WriteOptions, rec?: ConnRecorder): Promise<WriteResult> {
  if (op.path === '_id' || op.path.startsWith('_id.')) throw new Error('_id field cannot be changed')
  let update: Document
  switch (op.kind) {
    case 'set':
      update = { $set: { [op.path]: op.value } }
      break
    case 'unset':
      update = { $unset: { [op.path]: '' } }
      break
    case 'rename': {
      if (!op.newName || op.newName.includes('.')) throw new Error('Invalid field name')
      const target = joinPath(parentPath(op.path), op.newName)
      if (target === op.path) return { matched: 0, modified: 0 }
      update = { $rename: { [op.path]: target } }
      break
    }
  }
  const c = client.db(db).collection(coll)
  const filter = scopeFilter(scope)
  const collation = scopeCollation(scope)
  const single = scope.kind === 'ids' && scope.ids.length === 1
  await refuseDottedNames(c, filter, op.path, collation)
  const label = op.kind === 'rename' ? `$rename ${op.path} → ${op.newName}` : `$${op.kind} ${op.path}`
  const batch = rec?.begin(db, coll, single ? 'edit' : 'bulk', label) ?? null
  const before = await captureBefore(c, filter, batch, opts, collation)
  try {
    const r = await c.updateMany(filter as Filter<Document>, update, { collation })
    return { matched: r.matchedCount, modified: r.modifiedCount }
  } finally {
    await recordUpdated(c, batch, before).catch(() => {})
  }
}

/** Update Documents dialog: the user's own filter and update. See updateField for `opts` and `rec`. */
export async function updateDocuments(client: MongoClient, db: string, coll: string, req: UpdateRequest, opts?: WriteOptions, rec?: ConnRecorder): Promise<UpdateResult> {
  const problem = updateProblem(req.update, Array.isArray(req.update))
  if (problem) throw new Error(problem)
  const c = client.db(db).collection(coll)
  const collation = scopeCollation({ kind: 'filter', filter: req.filter, collation: req.collation })
  const update = req.update as Document | Document[]
  const label = `Update ${req.multi ? 'matching' : 'first match of'} ${short(req.filter)}`
  const batch = opts?.skipHistory ? null : (rec?.begin(db, coll, 'bulk', label) ?? null)
  if (!req.multi && batch) {
    const one = await updateFirst(c, req.filter, update, batch, opts, collation)
    if (one) return { matched: one.matchedCount, modified: one.modifiedCount, upserted: 0 }
  }
  const before = await captureBefore(c, req.filter, batch, opts, collation)
  try {
    const o = { upsert: req.upsert, collation }
    const r = req.multi ? await c.updateMany(req.filter as Filter<Document>, update, o) : await c.updateOne(req.filter as Filter<Document>, update, o)
    return { matched: r.matchedCount, modified: r.modifiedCount, upserted: r.upsertedCount }
  } finally {
    await recordUpdated(c, batch, before).catch(() => {})
  }
}

/**
 * Runs `write` on the first match only, and captures only that one (so the cap is not hit needlessly). The filter goes
 * with the write: the positional operator needs it, and a document that stopped matching stays as it is. `write` returns
 * null when it met no document; then the next match takes its place, as in a write without history. Null when nothing
 * matches or the collection cannot be read: the plain write is left to the caller.
 */
export async function onFirstMatch<R>(
  c: Collection,
  filter: Doc,
  batch: ChangeBatch,
  write: (filter: Filter<Document>, before: Doc[] | null) => Promise<R | null>,
  opts?: WriteOptions,
  collation?: CollationOptions
): Promise<R | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const first = await c.findOne(filter as Filter<Document>, { projection: { _id: 1 }, collation }).catch(() => null)
    if (!first) return null
    // $text and $near have to stay at the top.
    const pinned = '_id' in filter ? { $and: [filter, { _id: first._id }] } : { ...filter, _id: first._id }
    // With the collation, because it decides which _id is the same for the write.
    const r = await write(pinned as Filter<Document>, await captureBefore(c, { _id: first._id }, batch, opts, collation))
    if (r) return r
  }
  return null
}

/** updateOne with Change History; null as in onFirstMatch. */
export const updateFirst = (c: Collection, filter: Doc, update: Document | Document[], batch: ChangeBatch, opts?: WriteOptions, collation?: CollationOptions): Promise<DriverUpdateResult | null> =>
  onFirstMatch(
    c,
    filter,
    batch,
    async (f, before) => {
      try {
        const r = await c.updateOne(f, update, { collation })
        return r.matchedCount ? r : null
      } finally {
        await recordUpdated(c, batch, before).catch(() => {})
      }
    },
    opts,
    collation
  )

/** See updateField for `opts` and `rec`. */
export async function deleteDocuments(client: MongoClient, db: string, coll: string, scope: DocScope, opts?: WriteOptions, rec?: ConnRecorder): Promise<number> {
  const c = client.db(db).collection(coll)
  const filter = scopeFilter(scope)
  const collation = scopeCollation(scope)
  const label = scope.kind === 'ids' ? `Delete ${plural(scope.ids.length, 'selected document')}` : scope.kind === 'all' ? 'Delete all documents' : `Delete matching ${short(filter)}`
  const batch = opts?.skipHistory ? null : (rec?.begin(db, coll, 'delete', label) ?? null)
  const before = await captureBefore(c, filter, batch, opts, collation)
  let ok = false
  try {
    const r = await c.deleteMany(filter as Filter<Document>, { collation })
    ok = true
    return r.deletedCount
  } finally {
    await recordDeleted(c, batch, before, ok)
  }
}

/** Records deleted documents. After a failure (`ok` is false) only those that are really gone. */
export async function recordDeleted(c: Collection, batch: ChangeBatch | null, before: Doc[] | null, ok: boolean): Promise<void> {
  if (!batch || !before?.length) return
  const left = ok ? new Map<string, Doc>() : await readByIds(c, before.map((d) => d._id)).catch(() => new Map<string, Doc>())
  batch.add(before.filter((d) => !left.has(docIdText(d._id))).map((d) => ({ op: 'delete' as const, before: d })))
}

export async function createCollection(client: MongoClient, db: string, coll: string, options: Doc = {}): Promise<void> {
  await client.db(db).createCollection(coll, options)
}

export async function dropCollection(client: MongoClient, db: string, coll: string): Promise<void> {
  await client.db(db).collection(coll).drop()
}

export async function renameCollection(client: MongoClient, db: string, coll: string, newName: string): Promise<void> {
  await client.db(db).collection(coll).rename(newName)
}

export async function dropDatabase(client: MongoClient, db: string): Promise<void> {
  await client.db(db).dropDatabase()
}

// ---------------------------------------------------------------------------
// Profiling: explain, system.profile, currentOp
// ---------------------------------------------------------------------------

export async function explain(
  client: MongoClient,
  db: string,
  coll: string,
  req: FindRequest,
  verbosity: 'queryPlanner' | 'executionStats' | 'allPlansExecution',
  o: RunOptions = {}
): Promise<Doc> {
  const cursor = client
    .db(db)
    .collection(coll)
    .find(req.filter as Filter<Document>, {
      projection: req.projection ?? undefined,
      sort: (req.sort ?? undefined) as Document | undefined,
      skip: req.skip || undefined,
      limit: req.limit || undefined,
      collation: collationOption(req.collation),
      ...hintOption(req.hint),
      ...(o.signal ? { signal: o.signal } : {}),
      ...(o.comment ? { comment: o.comment } : {})
    })
  return checkExplain(await cursor.explain(o.maxTimeMS ? { verbosity, maxTimeMS: o.maxTimeMS } : verbosity)) as Doc
}

export async function profilingStatus(client: MongoClient, db: string): Promise<ProfilingStatus> {
  const r = await client.db(db).command({ profile: -1 })
  return { level: Number(r.was ?? 0), slowms: Number(r.slowms ?? 100), sampleRate: Number(r.sampleRate ?? 1), filter: r.filter as Doc | undefined }
}

export async function setProfiling(client: MongoClient, db: string, level: number, slowms: number, sampleRate: number): Promise<ProfilingStatus> {
  if (![0, 1, 2].includes(level)) throw new Error('Profiling level must be 0, 1 or 2')
  await client.db(db).command({ profile: level, slowms, sampleRate })
  return profilingStatus(client, db)
}

export async function readProfile(client: MongoClient, db: string, q: ProfileQuery): Promise<Doc[]> {
  return (await client
    .db(db)
    .collection('system.profile')
    .find(q.filter as Filter<Document>)
    .sort({ ts: -1 })
    .limit(Math.min(Math.max(q.limit, 1), 10000))
    .toArray()) as Doc[]
}

/** system.profile is capped; it can only be emptied by dropping it while profiling is off. */
export async function clearProfile(client: MongoClient, db: string): Promise<void> {
  const status = await profilingStatus(client, db)
  if (status.level !== 0) await client.db(db).command({ profile: 0 })
  try {
    await client.db(db).collection('system.profile').drop()
  } catch (e) {
    if ((e as { codeName?: string }).codeName !== 'NamespaceNotFound') throw e
  } finally {
    if (status.level !== 0) await client.db(db).command({ profile: status.level, slowms: status.slowms, sampleRate: status.sampleRate })
  }
}

export async function currentOps(client: MongoClient, opts: { allUsers: boolean; idle: boolean }): Promise<Doc[]> {
  const docs = await client
    .db('admin')
    .aggregate([{ $currentOp: { allUsers: opts.allUsers, idleConnections: opts.idle, idleSessions: opts.idle } }, { $sort: { secs_running: -1 } }])
    .toArray()
  return docs as Doc[]
}

export async function killOp(client: MongoClient, opid: unknown): Promise<void> {
  await client.db('admin').command({ killOp: 1, op: opid })
}

export async function listIndexes(client: MongoClient, db: string, coll: string): Promise<IndexInfo[]> {
  try {
    return (await client.db(db).collection(coll).listIndexes().toArray()) as unknown as IndexInfo[]
  } catch (e) {
    if ((e as { codeName?: string }).codeName === 'NamespaceNotFound') return []
    throw e
  }
}

export async function createIndex(
  client: MongoClient,
  db: string,
  coll: string,
  keys: Doc,
  options: Doc
): Promise<string> {
  // Drops unset flags; keeps 0 (expireAfterSeconds: 0 is valid).
  const o = Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== false))
  return client.db(db).collection(coll).createIndex(keys as Document, o)
}
