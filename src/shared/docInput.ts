import { EJSON } from 'bson'
import type { Doc } from './api'
import { isPlainDoc, parseShellValue } from './bsonValue'
import { EJSON_KEYS } from './bsonText'

/** Documents typed or pasted into the Insert dialog. */
export interface DocInput {
  docs: Doc[]
  /** The text was Extended JSON (`{ "$oid": … }`) and was read as such. */
  extendedJson: boolean
}

const hasMarker = (v: unknown): boolean => {
  if (Array.isArray(v)) return v.some(hasMarker)
  if (v === null || typeof v !== 'object') return false
  const keys = Object.keys(v)
  return (keys.length > 0 && keys.length <= 2 && EJSON_KEYS.has(keys[0])) || Object.values(v).some(hasMarker)
}

/**
 * A field name written twice in one object, of which JavaScript would silently keep the last. Works on shell syntax
 * and JSON; anything it does not recognise is left to the parser.
 */
export function repeatedField(text: string): string | null {
  // One entry per open bracket: the names seen (objects) or null (arrays, arguments).
  const open: (Set<string> | null)[] = []
  let atName = false
  const token = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[{}[\](),]|:\s*\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n])+\/[a-z]*|[\p{L}\p{N}_$]+|\S/gu
  for (let m = token.exec(text); m; m = token.exec(text)) {
    const t = m[0]
    if (t.startsWith('//') || t.startsWith('/*')) continue
    if (t === '{' || t === '[' || t === '(') {
      open.push(t === '{' ? new Set() : null)
      atName = t === '{'
      continue
    }
    if (t === '}' || t === ']' || t === ')') {
      open.pop()
      atName = false
      continue
    }
    if (t === ',') {
      atName = !!open[open.length - 1]
      continue
    }
    const names = open[open.length - 1]
    if (atName && names && /^\s*:/.test(text.slice(m.index + t.length, m.index + t.length + 50))) {
      const name = /^["'`]/.test(t) ? t.slice(1, -1) : t
      if (names.has(name)) return name
      names.add(name)
    }
    atName = false
  }
  return null
}

export function readDocuments(text: string): DocInput {
  const source = text.trim() || '{}'
  const twice = repeatedField(source)
  if (twice !== null) throw new Error(`The field "${twice}" is written twice in the same object`)
  let json: unknown
  try {
    json = JSON.parse(source)
  } catch {
    // Shell syntax.
  }
  const extendedJson = json !== undefined && hasMarker(json)
  const v = extendedJson ? EJSON.parse(source, { relaxed: false }) : parseShellValue(source)
  const docs = Array.isArray(v) ? v : [v]
  if (!docs.length || !docs.every(isPlainDoc)) throw new Error('Enter a document { … } or an array of documents [ { … }, … ]')
  return { docs, extendedJson }
}
