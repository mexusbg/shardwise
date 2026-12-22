import type { CsvColumnType, Doc } from './api'
import { lookupPath } from './orderedDoc'

const PATTERNS: [CsvColumnType, RegExp][] = [
  ['objectId', /^[0-9a-f]{24}$/i],
  ['uuid', /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i]
]

/**
 * Columns of a text file whose values all look like ids. Numbers, dates and true/false are recognised cell by cell
 * while importing; an id is only taken as one when the whole column says so, because it could be a text as well.
 */
export function idColumns(columns: string[], sample: Doc[]): Record<string, CsvColumnType> {
  const found: Record<string, CsvColumnType> = {}
  for (const c of columns) {
    const values = sample.flatMap((d) => {
      const v = lookupPath(d, c)
      return v.found && v.value !== null && v.value !== '' ? [v.value] : []
    })
    const type = values.length ? PATTERNS.find(([, re]) => values.every((v) => typeof v === 'string' && re.test(v)))?.[0] : undefined
    if (type) found[c] = type
  }
  return found
}
