import type { Doc } from './api'
import { emptyIndexForm, logicalKeys, shellLiteral, specOptions } from './indexForm'
import type { IndexForm, KeyKind, KeyRow } from './indexForm'
import { versionAtLeast } from './serverVersion'

/** Keys as pairs: an object would move integer-like field names to the front, and the order of an index key matters. */
export type KeyPairs = [string, unknown][]

/** An index as the user wants it: the whole key pattern and every option that is not a server default. */
export interface WantedIndex {
  name: string
  keys: KeyPairs
  /** createIndex options without the name. */
  options: Doc
}

export type EditMethod =
  /** Nothing differs. */
  | 'none'
  /** collMod: no rebuild. */
  | 'inPlace'
  /** The new index is built first, then the old one is dropped. */
  | 'createThenDrop'
  /** The server does not allow both at once: the old one goes first. */
  | 'dropThenCreate'

export interface EditPlan {
  method: EditMethod
  /** One line per difference, e.g. `TTL: 3600 s → 60 s`. */
  changes: string[]
  /** Why the old index has to be dropped first. */
  reason?: string
  /** collMod changes (method inPlace). */
  hidden?: boolean
  expireAfterSeconds?: number
  unique?: boolean
}

const text = (v: unknown): string => (v === undefined ? 'none' : shellLiteral(v))
const same = (a: unknown, b: unknown): boolean => text(a) === text(b)

/** Name the server's own tools give an index with these keys. */
export const pairsName = (keys: KeyPairs): string => keys.map(([k, v]) => `${k}_${typeof v === 'object' ? String((v as { valueOf(): unknown }).valueOf()) : String(v)}`).join('_')

export const keysText = (keys: KeyPairs): string => `{ ${keys.map(([k, v]) => `${k}: ${shellLiteral(v)}`).join(', ')} }`
export const sameKeys = (a: KeyPairs, b: KeyPairs): boolean => a.length === b.length && a.every(([k, v], i) => k === b[i][0] && same(v, b[i][1]))

const LABELS: Record<string, string> = {
  unique: 'Unique',
  sparse: 'Sparse',
  hidden: 'Hidden',
  expireAfterSeconds: 'TTL',
  partialFilterExpression: 'Partial filter',
  collation: 'Collation',
  weights: 'Weights',
  default_language: 'Default language',
  language_override: 'Language override',
  wildcardProjection: 'Wildcard projection'
}

/** An index the server listed, in the form edits are compared in. */
export function currentIndex(spec: Doc): WantedIndex {
  const { name, ...options } = specOptions(spec)
  return { name: String(name), keys: logicalKeys(spec as { key: Doc; weights?: Doc }), options }
}

const sorted = (d: Doc): Doc => Object.fromEntries(Object.entries(d).sort(([a], [b]) => (a < b ? -1 : 1)))

/** Options with everything left out that means the same as not saying it, so that two sets can be compared. */
export function normalOptions(o: Doc): Doc {
  const out = Object.fromEntries(Object.entries(o).filter(([k, v]) => k !== 'name' && v !== undefined && v !== null && v !== false))
  if (out.collation) out.collation = sorted(out.collation as Doc)
  if (out.weights) {
    const w = sorted(Object.fromEntries(Object.entries(out.weights as Doc).filter(([, v]) => Number(v) !== 1)))
    if (Object.keys(w).length) out.weights = w
    else delete out.weights
  }
  return out
}

/** The option means the same in both. */
export const sameOption = (a: Doc, b: Doc, k: string): boolean => same(normalOptions(a)[k], normalOptions(b)[k])

const optionText = (k: string, v: unknown): string => (v === undefined ? (['unique', 'sparse', 'hidden'].includes(k) ? 'no' : 'none') : v === true ? 'yes' : k === 'expireAfterSeconds' ? `${String(v)} s` : shellLiteral(v))

/** What makes two indexes on the same keys different enough for the server to keep both. */
const IDENTITY = ['collation', 'partialFilterExpression', 'unique', 'sparse', 'wildcardProjection']

/**
 * How to turn `from` into `to`. The server has the last word: when it refuses the second index although this says
 * both can exist, nothing has been changed and the caller has to ask before dropping first.
 */
export function planIndexEdit(from: WantedIndex, to: WantedIndex, server: { version: string; sharded?: boolean }): EditPlan {
  const a = normalOptions(from.options)
  const b = normalOptions(to.options)
  const keysChanged = !sameKeys(from.keys, to.keys)
  const nameChanged = from.name !== to.name
  const changed = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !same(a[k], b[k]))
  const changes: string[] = []
  if (keysChanged) changes.push(`Keys: ${keysText(from.keys)} → ${keysText(to.keys)}`)
  if (nameChanged) changes.push(`Name: ${from.name} → ${to.name}`)
  for (const k of changed) changes.push(`${LABELS[k] ?? k}: ${optionText(k, a[k])} → ${optionText(k, b[k])}`)
  if (!changes.length) return { method: 'none', changes }

  const at = (major: number, minor = 0): boolean => versionAtLeast(server.version, major, minor)
  const plain = to.keys.length === 1 && [1, -1].includes(Number(to.keys[0][1]))
  const live = (k: string): boolean => {
    if (k === 'hidden') return at(4, 4)
    // An existing TTL can always be changed; giving one to a normal index needs 5.1, taking it away is not possible.
    if (k === 'expireAfterSeconds') return b[k] !== undefined && (a[k] !== undefined || (at(5, 1) && plain))
    // A normal index becomes unique since 6.0 (not on a sharded cluster, where prepareUnique is not safe to offer).
    if (k === 'unique') return b[k] === true && at(6) && !server.sharded
    return false
  }
  if (!keysChanged && !nameChanged && changed.every(live)) {
    const plan: EditPlan = { method: 'inPlace', changes }
    if (changed.includes('hidden')) plan.hidden = !!b.hidden
    if (changed.includes('expireAfterSeconds')) plan.expireAfterSeconds = Number(b.expireAfterSeconds)
    if (changed.includes('unique')) plan.unique = true
    return plan
  }
  const isText = (k: KeyPairs): boolean => k.some(([, v]) => v === 'text')
  if (isText(from.keys) && isText(to.keys)) return { method: 'dropThenCreate', changes, reason: 'A collection can have only one text index.' }
  const identity = at(5) ? IDENTITY : IDENTITY.slice(0, 2)
  if (!keysChanged && !identity.some((k) => changed.includes(k)))
    return { method: 'dropThenCreate', changes, reason: 'The server does not keep two indexes with the same keys when only these settings differ.' }
  if (!nameChanged) return { method: 'dropThenCreate', changes, reason: 'Two indexes cannot have the same name. Give the new one another name to have it built before the old one goes.' }
  return { method: 'createThenDrop', changes }
}

// ---------------------------------------------------------------------------
// Dialog form of an existing index
// ---------------------------------------------------------------------------

const rowOf = ([field, v]: [string, unknown]): KeyRow | null => {
  if (field === '$**' || field.endsWith('.$**')) return v === 'text' ? null : { field: field.replace(/\.?\$\*\*$/, ''), kind: 'wildcard' }
  if (v === 1 || v === -1) return { field, kind: String(v) as KeyKind }
  return typeof v === 'string' && ['text', '2dsphere', '2d', 'hashed'].includes(v) ? { field, kind: v as KeyKind } : null
}

/** Options the dialog has fields for. */
const FORM_OPTIONS = ['unique', 'sparse', 'hidden', 'expireAfterSeconds', 'partialFilterExpression', 'weights', 'default_language', 'wildcardProjection']

export interface EditForm {
  form: IndexForm
  /** Options kept as they are because the dialog has no field for them. */
  kept: Doc
  /** Keys the dialog cannot show (e.g. `{ a: 5 }`); they stay as they are. */
  fixedKeys?: KeyPairs
}

/** Fills the dialog with an existing index; nothing the dialog cannot show gets lost (see `wantedFromForm`). */
export function editFormOf(spec: Doc): EditForm {
  const cur = currentIndex(spec)
  const o = cur.options
  const rows = cur.keys.map(rowOf)
  const fixed = rows.some((r) => !r)
  const form = emptyIndexForm(fixed ? cur.keys.map(([field]) => ({ field, kind: '1' as KeyKind })) : (rows as KeyRow[]))
  form.name = cur.name
  form.unique = !!o.unique
  form.sparse = !!o.sparse
  form.hidden = !!o.hidden
  if (o.expireAfterSeconds != null) {
    form.ttlEnabled = true
    form.ttl = String(o.expireAfterSeconds)
  }
  if (o.partialFilterExpression) form.partialFilter = shellLiteral(o.partialFilterExpression)
  if (o.weights) form.weights = shellLiteral(o.weights)
  if (o.default_language) form.defaultLanguage = String(o.default_language)
  if (o.wildcardProjection) form.wildcardProjection = shellLiteral(o.wildcardProjection)
  const c = o.collation as Doc | undefined
  if (c) {
    form.collationLocale = String(c.locale)
    form.collationStrength = Number(c.strength ?? 3)
  }
  const kept: Doc = Object.fromEntries(Object.entries(o).filter(([k]) => !FORM_OPTIONS.includes(k) && k !== 'collation'))
  if (c) {
    const { locale, strength: _s, ...more } = c
    if (Object.keys(more).length) kept.collation = { locale, ...more }
  }
  return fixed ? { form, kept, fixedKeys: cur.keys } : { form, kept }
}

/** The index the dialog asks for: what `buildIndex` made of the form plus what the dialog does not show. */
export function wantedFromForm(e: EditForm, keys: KeyPairs, options: Doc): WantedIndex {
  const { name, ...o } = options
  const { collation: keptCollation, ...kept } = e.kept
  const out: Doc = { ...kept, ...o }
  const c = o.collation as Doc | undefined
  // The finer collation settings belong to the language they were made for.
  if (c && keptCollation && (keptCollation as Doc).locale === c.locale) out.collation = { ...(keptCollation as Doc), ...c }
  const k = e.fixedKeys ?? keys
  if (!k.some(([, v]) => v === 'text')) for (const x of ['language_override', 'textIndexVersion']) delete out[x]
  if (!k.some(([, v]) => v === '2d')) for (const x of ['bits', 'min', 'max']) delete out[x]
  if (!k.some(([, v]) => v === '2dsphere')) delete out['2dsphereIndexVersion']
  return { name: String(name ?? ''), keys: k, options: out }
}

// ---------------------------------------------------------------------------
// Requests and results
// ---------------------------------------------------------------------------

export interface IndexEditRequest {
  /** The index to change. */
  name: string
  to: WantedIndex
  /** The user agreed to dropping the old index before the new one exists. */
  dropFirst?: boolean
  /** The user wants to go on although duplicates were found or could not be looked for. */
  skipDuplicateCheck?: boolean
}

export interface DuplicateGroup {
  /** The shared value of each key field; null also stands for a missing field. */
  values: unknown[]
  count: number
  /** `_id` of two of the documents. */
  ids: unknown[]
}

export type DuplicateReport =
  /** `groups` holds the first ones; `more` when there are others. */
  | { checked: true; fields: string[]; groups: DuplicateGroup[]; more: boolean }
  | { checked: false; fields: string[]; reason: string }

export type IndexEditResult =
  | { status: 'done'; name: string; method: EditMethod; ms: number; warning?: string }
  /** Nothing changed: the new index would be refused, or duplicates could not be looked for. */
  | { status: 'duplicates'; report: DuplicateReport }
  /** Nothing changed: the server cannot hold both indexes at once. */
  | { status: 'needsDropFirst'; reason: string }
  /** The new index failed and the old one was created again. */
  | { status: 'restored'; error: string }
  /** The old index is gone and could not be created again; its definition is kept as `savedId`. */
  | { status: 'lost'; error: string; restoreError: string; savedId: string }

/** Definition of a dropped index that is not back yet. */
export interface SavedIndex {
  id: string
  at: Date
  db: string
  coll: string
  name: string
  /** For display and copying; the exact definition is kept in the app's store. */
  spec: Doc
  why: string
}
