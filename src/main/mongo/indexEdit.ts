import type { CollationOptions, Db, Document, MongoClient } from 'mongodb'
import type { Doc } from '@shared/api'
import { currentIndex, pairsName, planIndexEdit, sameKeys, sameOption } from '@shared/indexEdit'
import type { DuplicateGroup, DuplicateReport, IndexEditRequest, IndexEditResult, KeyPairs, WantedIndex } from '@shared/indexEdit'
import { asBuffer, orderedDoc } from './rawBson'
import { RAW_TYPES } from './ops'

type Spec = Map<string, unknown>

/** Where the definition of an index is kept while it does not exist (IndexSafety, bound to a connection). */
export interface DroppedIndexes {
  keep(db: string, coll: string, spec: Spec, why: string): Promise<string>
  note(id: string, why: string): Promise<void>
  forget(id: string): Promise<void>
}

const message = (e: unknown): string => (e as Error)?.message || String(e)
const codeOf = (e: unknown): number | undefined => (e as { code?: number }).code

/** IndexOptionsConflict, IndexKeySpecsConflict and CannotCreateIndex (a second text index). */
const CONFLICT = new Set([85, 86, 67])

async function rawSpecs(db: Db, coll: string): Promise<{ raw: Spec; plain: Doc }[]> {
  const list = (await db.collection(coll).listIndexes({ raw: true }).toArray()) as unknown[]
  const plain = (await db.collection(coll).listIndexes().toArray()) as Doc[]
  return list.map((r) => {
    const raw = orderedDoc(asBuffer(r as Uint8Array))
    // Written by old servers and refused by new ones.
    for (const k of ['ns', 'background']) raw.delete(k)
    return { raw, plain: plain.find((p) => p.name === raw.get('name')) ?? {} }
  })
}

/** The collection has a default collation, which an index without one of its own would take over. */
export async function hasDefaultCollation(client: MongoClient, db: string, coll: string): Promise<boolean> {
  try {
    const [info] = await client.db(db).listCollections({ name: coll }, { nameOnly: false }).toArray()
    return !!(info as { options?: { collation?: unknown } } | undefined)?.options?.collation
  } catch {
    return false
  }
}

const SIMPLE = { locale: 'simple' }

async function serverFacts(client: MongoClient): Promise<{ version: string; sharded: boolean }> {
  const admin = client.db('admin')
  const version = await admin.command({ buildInfo: 1 }).then((r) => String(r.version ?? ''), () => '')
  const sharded = await admin.command({ hello: 1 }).then((r) => r.msg === 'isdbgrid', () => false)
  return { version, sharded }
}

/** The definition sent to the server: what stays the same is taken from the stored index with its exact types. */
function newSpec(raw: Spec, from: WantedIndex, to: WantedIndex): Spec {
  const spec: Spec = new Map()
  // The stored form of a text index names its fields only in the weights, so it is used with its own weights or not at all.
  const keep = sameKeys(from.keys, to.keys) && (!raw.has('weights') || sameOption(from.options, to.options, 'weights'))
  spec.set('key', keep ? raw.get('key') : new Map(to.keys))
  spec.set('name', to.name)
  for (const [k, v] of Object.entries(to.options)) {
    if (v === undefined || v === null || v === false || k === 'name') continue
    spec.set(k, raw.has(k) && sameOption(from.options, to.options, k) ? raw.get(k) : v)
  }
  if (keep && raw.has('weights')) spec.set('weights', raw.get('weights'))
  return spec
}

/** Creates one index; true when it was built, false when the same one was there already. */
async function build(db: Db, coll: string, spec: Spec): Promise<boolean> {
  const r = await db.command({ createIndexes: coll, indexes: [spec] })
  const one = (r.raw ? Object.values(r.raw as Document)[0] : r) as { numIndexesBefore?: number; numIndexesAfter?: number }
  return !(Number(one.numIndexesAfter) === Number(one.numIndexesBefore))
}

/** Creates an index with its keys in the order given; the name defaults to the one the server's tools use. */
export async function createWanted(client: MongoClient, db: string, coll: string, w: WantedIndex): Promise<string> {
  if (!w.keys.length) throw new Error('Add at least one key')
  const name = w.name || pairsName(w.keys)
  const options = Object.entries(w.options).filter(([k, v]) => k !== 'name' && v !== undefined && v !== null && v !== '' && v !== false)
  await client.db(db).command({ createIndexes: coll, indexes: [new Map<string, unknown>([['key', new Map(w.keys)], ['name', name], ...options])] })
  return name
}

/**
 * Changes an index. Where the server can change it in place that is all that happens; else the new index is built
 * before the old one is dropped. Only with `dropFirst` the old one goes first; its definition is then saved, and it is
 * created again when the new one fails.
 */
export async function editIndex(client: MongoClient, db: string, coll: string, req: IndexEditRequest, dropped: DroppedIndexes): Promise<IndexEditResult> {
  const t0 = performance.now()
  if (req.name === '_id_') throw new Error('The _id index cannot be changed')
  if (!req.to.keys.length) throw new Error('Add at least one key')
  if (!req.to.name) throw new Error('The index needs a name')
  const d = client.db(db)
  const all = await rawSpecs(d, coll)
  const old = all.find((x) => x.raw.get('name') === req.name)
  if (!old) throw new Error(`Index ${req.name} does not exist any more`)
  if (req.to.name !== req.name && all.some((x) => x.raw.get('name') === req.to.name)) throw new Error(`An index named ${req.to.name} already exists`)
  const withDefault = !old.raw.has('collation') && (await hasDefaultCollation(client, db, coll))
  const from = currentIndex(withDefault ? { ...old.plain, collation: SIMPLE } : old.plain)
  const facts = await serverFacts(client)
  const plan = planIndexEdit(from, req.to, facts)
  const done = (warning?: string): IndexEditResult => ({ status: 'done', name: req.to.name, method: plan.method, ms: Math.round(performance.now() - t0), ...(warning ? { warning } : {}) })
  if (plan.method === 'none') return done()

  const spec = newSpec(old.raw, from, req.to)
  const uniqueAlready =
    !!from.options.unique && sameKeys(from.keys, req.to.keys) && ['partialFilterExpression', 'sparse', 'collation'].every((k) => sameOption(from.options, req.to.options, k))
  if (req.to.options.unique && !uniqueAlready && !req.skipDuplicateCheck) {
    const report = await findDuplicates(client, db, coll, req.to.keys, req.to.options)
    if (!report.checked || report.groups.length) return { status: 'duplicates', report }
  }

  if (plan.method === 'inPlace') {
    if (plan.unique) {
      await d.command({ collMod: coll, index: { name: req.name, prepareUnique: true } })
      try {
        await d.command({ collMod: coll, index: { name: req.name, unique: true } })
      } catch (e) {
        await d.command({ collMod: coll, index: { name: req.name, prepareUnique: false } }).catch(() => {})
        throw new Error(`The index cannot be made unique, nothing was changed: ${message(e)}`)
      }
    }
    const index: Doc = { name: req.name }
    if (plan.hidden !== undefined) index.hidden = plan.hidden
    if (plan.expireAfterSeconds !== undefined) index.expireAfterSeconds = plan.expireAfterSeconds
    if (Object.keys(index).length > 1) {
      try {
        await d.command({ collMod: coll, index })
      } catch (e) {
        if (plan.unique) throw new Error(`The index is unique now, but the other changes were refused: ${message(e)}`)
        throw e
      }
    }
    return done()
  }

  if (plan.method === 'createThenDrop') {
    try {
      if (!(await build(d, coll, spec))) throw new Error('The collection already has this index under another name. Nothing was changed.')
    } catch (e) {
      if (!CONFLICT.has(codeOf(e) ?? 0)) throw e
      if (!req.dropFirst) return { status: 'needsDropFirst', reason: message(e) }
      plan.method = 'dropThenCreate'
    }
    if (plan.method === 'createThenDrop') {
      try {
        await d.collection(coll).dropIndex(req.name)
      } catch (e) {
        return done(`The new index is there, but the old one could not be dropped: ${message(e)}`)
      }
      return done()
    }
  }

  if (!req.dropFirst) return { status: 'needsDropFirst', reason: plan.reason ?? 'The server cannot hold both indexes at once.' }
  const savedId = await dropped.keep(db, coll, old.raw, `Dropped to be changed to ${req.to.name}`)
  try {
    await d.collection(coll).dropIndex(req.name)
  } catch (e) {
    await dropped.forget(savedId).catch(() => {})
    throw e
  }
  try {
    await build(d, coll, spec)
  } catch (e) {
    const error = message(e)
    try {
      await d.command({ createIndexes: coll, indexes: [old.raw] })
    } catch (e2) {
      await dropped.note(savedId, `The changed index failed: ${error}`).catch(() => {})
      return { status: 'lost', error, restoreError: message(e2), savedId }
    }
    await dropped.forget(savedId).catch(() => {})
    return { status: 'restored', error }
  }
  await dropped.forget(savedId).catch(() => {})
  return done()
}

// ---------------------------------------------------------------------------
// Duplicates
// ---------------------------------------------------------------------------

const GROUPS = 20

/**
 * Values several documents share on the given keys, as a unique index would see them: a missing field counts as null,
 * an array counts once per different element, and the partial filter, sparse and collation settings apply.
 */
export async function findDuplicates(client: MongoClient, db: string, coll: string, keys: KeyPairs, options: Doc, maxTimeMS = 60_000): Promise<DuplicateReport> {
  const fields = keys.map(([f]) => f)
  const odd = fields.find((f) => /(^|\.)(\d+|\$.*)(\.|$)/.test(f))
  if (odd) return { checked: false, fields, reason: `Duplicates cannot be looked for on ${odd}` }
  const pipeline: Document[] = []
  const filter = options.partialFilterExpression as Doc | undefined
  if (filter && Object.keys(filter).length) pipeline.push({ $match: filter })
  // Sparse: a document without any of the fields is not in the index.
  if (options.sparse) pipeline.push({ $match: { $or: fields.map((f) => ({ [f]: { $exists: true } })) } })
  const parts = fields.map((_, i) => `k${i}`)
  // An empty array has a key of its own, different from null.
  const EMPTY = { $literal: { 'empty array': true } }
  pipeline.push({ $project: Object.fromEntries(fields.map((f, i) => [`k${i}`, { $cond: [{ $eq: [`$${f}`, []] }, EMPTY, { $ifNull: [`$${f}`, null] }] }])) })
  for (const p of parts) pipeline.push({ $unwind: { path: `$${p}`, preserveNullAndEmptyArrays: true } })
  const one = Object.fromEntries(parts.map((p) => [p, `$${p}`]))
  pipeline.push(
    // The same value twice in one document is allowed.
    { $group: { _id: { ...one, id: '$_id' } } },
    // Two of the documents are enough to show; collecting them all could be more than a document can hold.
    { $group: { _id: Object.fromEntries(parts.map((p) => [p, `$_id.${p}`])), count: { $sum: 1 }, first: { $min: '$_id.id' }, last: { $max: '$_id.id' } } },
    { $match: { count: { $gt: 1 } } },
    { $sort: { count: -1 } },
    { $limit: GROUPS + 1 }
  )
  try {
    const found = await client
      .db(db)
      .collection(coll)
      .aggregate(pipeline, { ...RAW_TYPES, allowDiskUse: true, maxTimeMS, collation: (options.collation as CollationOptions | undefined) ?? undefined })
      .toArray()
    const groups = found.slice(0, GROUPS).map((g): DuplicateGroup => ({ values: parts.map((p) => (g._id as Doc)[p] ?? null), count: Number(g.count), ids: [g.first, g.last] }))
    return { checked: true, fields, groups, more: found.length > GROUPS }
  } catch (e) {
    if (codeOf(e) === 26) return { checked: true, fields, groups: [], more: false }
    const reason = codeOf(e) === 50 ? `Looking for duplicates took longer than ${Math.round(maxTimeMS / 1000)} s` : `Duplicates could not be looked for: ${message(e)}`
    return { checked: false, fields, reason }
  }
}
