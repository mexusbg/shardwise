import { isPlainDoc } from './bsonValue'

type Doc = Record<string, unknown>

export type SearchIndexType = 'search' | 'vectorSearch'

export interface SearchIndexInfo {
  id?: string
  name: string
  type: SearchIndexType
  /** READY, BUILDING, PENDING, FAILED, STALE, DELETING … as the server reports it. */
  status: string
  queryable: boolean
  definition: Doc
  /** Why it failed, or what it is waiting for. */
  message?: string
  /** An edited definition is being built; until then queries use the previous one. */
  updating?: boolean
  createdAt?: Date
}

export type SearchIndexList = { supported: true; indexes: SearchIndexInfo[] } | { supported: false; reason: string }

/** One entry of `$listSearchIndexes`. */
export function searchIndexInfo(d: Doc): SearchIndexInfo {
  const hosts = (Array.isArray(d.statusDetail) ? d.statusDetail : []).filter(isPlainDoc)
  const parts = hosts.flatMap((h) => [h.stagedIndex, h.mainIndex]).filter(isPlainDoc)
  const message = [d.message, ...parts.map((p) => p.message)].find((m): m is string => typeof m === 'string' && m !== '')
  const created = isPlainDoc(d.latestDefinitionVersion) ? d.latestDefinitionVersion.createdAt : undefined
  return {
    ...(d.id !== undefined ? { id: String(d.id) } : {}),
    name: String(d.name ?? 'default'),
    type: d.type === 'vectorSearch' ? 'vectorSearch' : 'search',
    status: String(d.status ?? 'UNKNOWN'),
    queryable: d.queryable === true,
    definition: isPlainDoc(d.latestDefinition) ? d.latestDefinition : {},
    ...(message ? { message } : {}),
    ...(hosts.some((h) => isPlainDoc(h.stagedIndex)) ? { updating: true } : {}),
    ...(created instanceof Date ? { createdAt: created } : {})
  }
}

/** The list changes by itself soon: worth asking again. */
export const isSettling = (i: SearchIndexInfo): boolean => !!i.updating || ['BUILDING', 'PENDING', 'DELETING', 'IN_PROGRESS'].includes(i.status)

const STATUS: Record<string, string> = {
  READY: 'Ready',
  BUILDING: 'Building',
  IN_PROGRESS: 'Building',
  PENDING: 'Waiting to build',
  FAILED: 'Failed',
  STALE: 'Out of date',
  DELETING: 'Being deleted',
  DOES_NOT_EXIST: 'Missing'
}

export function statusText(i: SearchIndexInfo): string {
  const s = STATUS[i.status] ?? i.status
  if (i.updating && i.queryable) return 'Ready, new definition is building'
  return i.queryable && !['READY', 'STALE'].includes(i.status) ? `${s}, can be used` : s
}

export interface SearchTemplate {
  id: string
  label: string
  type: SearchIndexType
  definition: Doc
}

export const SEARCH_TEMPLATES: SearchTemplate[] = [
  { id: 'dynamic', label: 'Search: all fields', type: 'search', definition: { mappings: { dynamic: true } } },
  {
    id: 'fields',
    label: 'Search: chosen fields',
    type: 'search',
    definition: { mappings: { dynamic: false, fields: { title: { type: 'string', analyzer: 'lucene.standard' }, category: { type: 'token' }, createdAt: { type: 'date' } } } }
  },
  { id: 'autocomplete', label: 'Search: suggestions while typing', type: 'search', definition: { mappings: { dynamic: false, fields: { title: { type: 'autocomplete', tokenization: 'edgeGram', minGrams: 2, maxGrams: 15 } } } } },
  { id: 'vector', label: 'Vector search', type: 'vectorSearch', definition: { fields: [{ type: 'vector', path: 'embedding', numDimensions: 1536, similarity: 'cosine' }] } },
  {
    id: 'vectorFilter',
    label: 'Vector search with a filter field',
    type: 'vectorSearch',
    definition: { fields: [{ type: 'vector', path: 'embedding', numDimensions: 1536, similarity: 'cosine' }, { type: 'filter', path: 'category' }] }
  }
]

const SIMILARITY = ['cosine', 'dotProduct', 'euclidean']

/** Mistakes that can be seen without the server; it checks the rest. */
export function definitionProblems(type: SearchIndexType, definition: unknown): string[] {
  if (!isPlainDoc(definition)) return ['The definition must be a document']
  const out: string[] = []
  if (type === 'search') {
    if (Array.isArray(definition.fields)) return ['This is a definition for vector search. Choose that type.']
    if (!isPlainDoc(definition.mappings)) return ['"mappings" is missing, for example { mappings: { dynamic: true } }']
    const m = definition.mappings
    if (!m.dynamic && !(isPlainDoc(m.fields) && Object.keys(m.fields).length)) out.push('No field is indexed: set "dynamic" to true or list "fields"')
    return out
  }
  if (!Array.isArray(definition.fields) || !definition.fields.length) return ['"fields" must list at least one vector field']
  definition.fields.forEach((f: unknown, i) => {
    const at = `Field ${i + 1}`
    if (!isPlainDoc(f)) return out.push(`${at} must be a document`)
    if (typeof f.path !== 'string' || !f.path) out.push(`${at} needs a "path"`)
    if (f.type !== 'vector') return
    const n = Number(f.numDimensions)
    if (!Number.isInteger(n) || n < 1) out.push(`${at} needs "numDimensions", the length of the vectors`)
    if (!SIMILARITY.includes(String(f.similarity))) out.push(`${at} needs "similarity": ${SIMILARITY.join(', ')}`)
  })
  if (!definition.fields.some((f: unknown) => isPlainDoc(f) && f.type !== 'filter')) out.push('At least one field must hold vectors')
  return out
}
