import { isPlainDoc } from './bsonValue'
import type { Doc } from './api'

/** Stages after which every document is still one of the collection, whatever fields it has. */
const KEEPS = new Set(['$match', '$sort', '$limit', '$skip', '$sample', '$search', '$vectorSearch'])

const isId = (path: unknown): boolean => typeof path === 'string' && /^\$?_id(\.|$)/.test(path)
const writesId = (v: unknown): boolean => isPlainDoc(v) && Object.keys(v).some(isId)
const isOne = (v: unknown): boolean => v === true || (v !== null && ['number', 'object'].includes(typeof v) && !isPlainDoc(v) && !Array.isArray(v) && Number(v) !== 0 && !Number.isNaN(Number(v)))

function changesId(op: string, v: unknown): boolean {
  if (KEEPS.has(op)) return false
  const o = isPlainDoc(v) ? v : {}
  switch (op) {
    case '$addFields':
    case '$set':
      return writesId(v)
    case '$project':
      return Object.entries(o).some(([k, x]) => isId(k) && !(k === '_id' && isOne(x)))
    case '$unset':
      return (Array.isArray(v) ? v : [v]).some(isId)
    case '$unwind':
      return isId(typeof v === 'string' ? v : o.path) || isId(o.includeArrayIndex)
    case '$lookup':
    case '$graphLookup':
      return isId(o.as)
    case '$setWindowFields':
    case '$fill':
      return writesId(o.output)
    case '$geoNear':
      return isId(o.distanceField) || isId(o.includeLocs)
  }
  // $group, $replaceRoot, $unionWith, $facet … and stages this version does not know.
  return true
}

/** First stage after which a document can no longer be found in the collection by its `_id`, or null. */
export function identityLostAt(pipeline: readonly Doc[]): string | null {
  for (const stage of pipeline) {
    const [op, v] = Object.entries(stage)[0] ?? ['']
    if (changesId(op, v)) return op
  }
  return null
}
