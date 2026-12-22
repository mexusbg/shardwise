import { bsonTypeOf, isPlainDoc, ObjectId } from './bsonValue'
import { sameValue } from './docEdit'

/*
 * References between documents: which collections the value of a field may point to, and what the user chose for it.
 * MongoDB does not store this, so names are only a first guess; the _id has to be found (src/main/mongo/references.ts).
 */

export interface RefPlace {
  db: string
  coll: string
}

export interface RefFind {
  ids: unknown[]
  places: RefPlace[]
}

export interface RefHit extends RefPlace {
  /** The _id values found, as they are stored there. */
  ids: unknown[]
}

export interface RefFindResult {
  hits: RefHit[]
  /** Collections that could not be searched. */
  failed: { coll: string; error: string }[]
}

/** A field of another collection that may hold the _id of a document. */
export interface Referrer {
  coll: string
  field: string
  /** What the field is compared with: the _id, or its text form when the field holds that. */
  value: unknown
  /** The field is the `$id` of a DBRef to this collection. */
  ref?: string
  indexed: boolean
  /** Documents found, at most REFERRER_MAX; undefined = not searched, because there is no index for it. */
  count?: number
  /** Documents in the collection, roughly. */
  size: number
  error?: string
}

/** Query for the documents a row stands for. */
export const referrerFilter = (r: Pick<Referrer, 'field' | 'value' | 'ref'>): Record<string, unknown> => ({
  [r.field]: r.value,
  ...(r.ref ? { [r.field.replace(/\$id$/, '$ref')]: r.ref } : {})
})

export interface ReferrerReport {
  fields: Referrer[]
  searched: number
  failed: { coll: string; error: string }[]
}

/** Counting stops here: "1,000 or more". */
export const REFERRER_MAX = 1000
/** Collections up to this size are searched without an index too. */
export const SMALL_COLLECTION = 20_000

const ID_TYPES = new Set(['objectId', 'uuid', 'binary', 'string', 'int', 'long', 'double', 'decimal'])
const HEX_ID = /^[0-9a-f]{24}$/i

/** Values that can be an _id elsewhere; long texts are not. */
export const canBeId = (v: unknown): boolean => ID_TYPES.has(bsonTypeOf(v)) && !(typeof v === 'string' && (!v || v.length > 200))

/** Types that are references more often than not; texts and numbers need a telling field name as well. */
const isIdType = (v: unknown): boolean => ['objectId', 'uuid'].includes(bsonTypeOf(v))

interface RefValue {
  ids: unknown[]
  /** Place named by a DBRef. */
  coll?: string
  db?: string
}

/** The reference in one value: an id, or a DBRef as the class or as a document. */
function oneRef(v: unknown): RefValue | null {
  if (bsonTypeOf(v) === 'dbref') {
    const r = v as { collection: string; oid: unknown; db?: string }
    return { ids: [r.oid], coll: r.collection, ...(r.db ? { db: r.db } : {}) }
  }
  if (isPlainDoc(v) && typeof v.$ref === 'string' && '$id' in v) return { ids: [v.$id], coll: v.$ref, ...(typeof v.$db === 'string' && v.$db ? { db: v.$db } : {}) }
  return canBeId(v) ? { ids: [v] } : null
}

/** The ids a value refers to; arrays may hold several of them. Null when it cannot be a reference. */
export function refValue(v: unknown): RefValue | null {
  if (!Array.isArray(v)) return oneRef(v)
  const refs = v.map(oneRef)
  if (!refs.length || refs.some((r) => !r)) return null
  const all = refs as RefValue[]
  if (all.some((r) => r.coll !== all[0].coll || r.db !== all[0].db)) return null
  const ids: unknown[] = []
  for (const r of all) if (!ids.some((x) => sameValue(x, r.ids[0]))) ids.push(r.ids[0])
  return { ...all[0], ids }
}

/** The same id in its other form: 24 hex digits as an ObjectId, an ObjectId as text. */
export function otherForm(id: unknown): unknown {
  if (typeof id === 'string') return HEX_ID.test(id) ? new ObjectId(id) : undefined
  return bsonTypeOf(id) === 'objectId' ? (id as ObjectId).toHexString() : undefined
}

/** Path of the field without places in arrays: `items.0.productId` → `items.productId`. */
export const refPath = (path: string): string =>
  path
    .split('.')
    .filter((s, i) => !i || !/^\d+$/.test(s))
    .join('.')

const ID_ENDING = /(?:_ids?|Ids?|IDs?|_refs?|Refs?|_keys?|Key)$/

/** `Categories` and `category` → `category`; separators and case do not count. */
function stem(name: string): string {
  const s = name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  if (/[^aeiou]ies$/.test(s)) return `${s.slice(0, -3)}y`
  if (/(?:s|x|ch|sh)es$/.test(s)) return s.slice(0, -2)
  return s.length > 2 && s.endsWith('s') && !s.endsWith('ss') ? s.slice(0, -1) : s
}

/** What a field name says about its target: `items.productId` → `product`, `customer.id` → `customer`. */
export function refStem(path: string): string {
  const segs = refPath(path).split('.')
  let last = segs.pop() ?? ''
  while (segs.length && /^\$?_?(?:ids?|ref)$/i.test(last)) last = segs.pop()!
  return stem(last.replace(ID_ENDING, '') || last)
}

/** Collections the name of the field points to, the likeliest first. */
export function suggestTargets(path: string, collections: readonly string[]): string[] {
  const field = refStem(path)
  if (field.length < 2) return []
  const rate = (coll: string): number => {
    // The name after the last separator counts too: `shop.customers`.
    const names = [stem(coll), stem(coll.split(/[.:/]/).pop()!)]
    if (names.includes(field)) return 3
    // `createdByUser` → users, `customer` → shop_customers
    if (names.some((n) => n.length > 2 && field.endsWith(n))) return 2
    return field.length > 2 && names.some((n) => n.endsWith(field)) ? 1 : 0
  }
  return collections
    .map((c) => ({ c, r: rate(c) }))
    .filter((x) => x.r)
    .sort((a, b) => b.r - a.r || a.c.length - b.c.length)
    .map((x) => x.c)
}

/** Whether a menu offers to follow the value: every ObjectId, UUID and DBRef, others only when the name says so. */
export function looksLikeRef(path: string, v: unknown, collections: readonly string[]): boolean {
  if (!path || path === '_id') return false
  const r = refValue(v)
  if (!r) return false
  const last = refPath(path).split('.').pop()!
  return !!r.coll || r.ids.every(isIdType) || ID_ENDING.test(last) || /^_?id$/i.test(last) || suggestTargets(path, collections).length > 0
}

// ---- what the user chose -----------------------------------------------------

/** Target per connection, collection and field; most recent last. */
export type RefMap = Record<string, RefPlace>
const REF_MEMORY_MAX = 500

export const refKey = (configId: string, db: string, coll: string, path: string): string => JSON.stringify([configId, db, coll, refPath(path)])

export function withRef(map: RefMap, key: string, place: RefPlace | null, max = REF_MEMORY_MAX): RefMap {
  const rest = Object.entries(map).filter(([k]) => k !== key)
  if (!place) return Object.fromEntries(rest)
  return Object.fromEntries([...rest.slice(Math.max(0, rest.length - (max - 1))), [key, { db: place.db, coll: place.coll }]])
}

/** Parse stored JSON, ignoring anything malformed. */
export function parseRefMap(text: string | null): RefMap {
  if (!text) return {}
  try {
    const raw = JSON.parse(text) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    return Object.fromEntries(Object.entries(raw as Record<string, Partial<RefPlace> | null>).filter(([, p]) => typeof p?.db === 'string' && typeof p.coll === 'string')) as RefMap
  } catch {
    return {}
  }
}
