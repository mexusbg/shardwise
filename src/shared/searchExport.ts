import type { Doc } from './api'
import { shellText } from './bsonValue'
import { toDelimited } from './delimited'
import type { SearchCollectionResult } from './searchApi'

/** One row per match: where it was found and what was found. */
export function hitRows(results: readonly SearchCollectionResult[]): Doc[] {
  return results.flatMap((r) => r.hits.flatMap((h) => h.matches.map((m) => ({ database: r.db, collection: r.coll, _id: shellText(h._id), field: m.path, found: m.type === 'name' ? 'field name' : 'value', value: m.value }))))
}

const FIELDS = ['database', 'collection', '_id', 'field', 'found', 'value']

export const hitsCsv = (results: readonly SearchCollectionResult[]): string => toDelimited(hitRows(results), { fields: FIELDS, recordSeparator: '\r\n', guardFormulas: true })

export const hitsJson = (results: readonly SearchCollectionResult[]): string => JSON.stringify(hitRows(results), null, 2)
