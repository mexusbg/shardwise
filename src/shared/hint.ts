import { parseFilter } from 'mongodb-query-parser'
import type { QueryHint } from './api'
import { isPlainDoc } from './bsonValue'
import { readShell, writeShell } from './shellSyntax'

/*
 * The index hint of the query bar as text: an index name (`email_1`), or a document with the keys of an index or
 * `{ $natural: 1 }` (read the collection without an index). Empty text = the server chooses.
 */

export const NATURAL = '{ $natural: 1 }'
export const NATURAL_BACK = '{ $natural: -1 }'

/** Throws with a readable message when a `{ … }` hint is not valid. */
export function parseHint(text: string): QueryHint | null {
  const s = text.trim()
  if (!s) return null
  if (!s.startsWith('{')) return s
  const v = readShell(s, parseFilter)
  if (!isPlainDoc(v)) throw new Error('A hint is an index name or a document such as { field: 1 }')
  return Object.keys(v).length ? v : null
}

export function hintText(h: QueryHint | null | undefined): string {
  if (!h || typeof h === 'string') return h ?? ''
  // One key at a time: the text of a whole document has no spaces.
  return `{ ${Object.entries(h)
    .map(([k, v]) => writeShell({ [k]: v }).replace(/^\{\s*(.*?)\s*\}$/s, '$1').replace(/:\s*(?=[^:]*$)/, ': '))
    .join(', ')} }`
}

const natural = (h: QueryHint): number => (typeof h === 'object' && h.$natural !== undefined ? Number(String(h.$natural)) : 0)

/** Short label for a chip. */
export function hintLabel(text: string): string {
  try {
    const h = parseHint(text)
    if (!h) return ''
    return natural(h) ? `No index${natural(h) < 0 ? ', reversed' : ''}` : hintText(h)
  } catch {
    return text.trim()
  }
}

/** The server's answer to a hint that matches no index. */
export const isBadHint = (message: string): boolean => /hint provided does not correspond|bad hint|planner returned error.*hint/i.test(message)
