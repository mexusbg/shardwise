import { bsonTypeOf, isPlainDoc, parseShellValue, shellText, TYPE_LABELS } from './bsonValue'

/**
 * Sensitive-data mode of a connection: its values are hidden on screen until the user asks for them, and they do
 * not leave the app (files, SQL, clipboard, AI services, MCP clients, connections without the mode). The rules are
 * enforced in the main process (src/main/sensitive.ts); this file holds what both sides share.
 */

/** Shown in place of a value. Always the same length, so it says nothing about the value. */
export const HIDDEN_VALUE = '•••'

export function sensitiveMessage(connName: string, action?: string): string {
  return `"${connName}" keeps its data private${action ? `: ${action} is not allowed` : ''}. Turn off "Sensitive data" in the connection settings to allow this.`
}

/** Where a text for the clipboard or a file comes from: values of a connection, or the app itself (names, settings…). */
export type DataOrigin = { connIds: string[] } | 'app'

/** The same document with every value replaced; field names and the number of array elements stay. For display only. */
export function hideValues<T>(v: T): T {
  if (Array.isArray(v)) return v.map(hideValues) as T
  if (isPlainDoc(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, hideValues(x)])) as T
  return HIDDEN_VALUE as T
}

const FIELD_REF = /^\$\$?[A-Za-z_][\w.]*$/

/** Values become `<Type>`; `flags` keeps what a pipeline needs to be understood (field references, 0/1/-1, true/false). */
function placeholders(v: unknown, flags: boolean): unknown {
  if (Array.isArray(v)) return v.map((x) => placeholders(x, flags))
  if (isPlainDoc(v))
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => {
        if ((k === '$limit' || k === '$skip') && typeof x === 'number') return [k, x]
        return [k, placeholders(x, flags && k !== '$match')]
      })
    )
  if (flags && (typeof v === 'boolean' || v === 0 || v === 1 || v === -1 || (typeof v === 'string' && FIELD_REF.test(v)))) return v
  return `<${TYPE_LABELS[bsonTypeOf(v)]}>`
}

/** A query or pipeline without its values, to show what it does: `{ name: <String>, age: { $gt: <Int32> } }`. */
export const valuesAsTypes = (v: unknown): unknown => placeholders(v, true)

/** A query or pipeline text without its values, or null when it cannot be read. */
export function textWithoutValues(text: string, o: { flags: boolean }): string | null {
  if (!text.trim()) return ''
  try {
    return shellText(placeholders(parseShellValue(text), o.flags), 2)
  } catch {
    return null
  }
}

/** Server messages quote the values of a duplicate key; task runs keep their log on disk. */
export function withoutKeyValues(text: string): string {
  return text.replace(/(dup(?:licate)? key:?\s*)\{.*\}/gis, `$1{ ${HIDDEN_VALUE} }`)
}

/** A message of the server without the values it quotes: quoted text and everything in braces. For display only. */
export function withoutQuotedValues(text: string): string {
  // Our own refusal quotes a name and a setting, no value.
  if (text.includes('keeps its data private')) return text
  return text
    .replace(/\{.*\}/gs, `{ ${HIDDEN_VALUE} }`)
    .replace(/"(?:[^"\\]|\\.)*"/gs, `"${HIDDEN_VALUE}"`)
    .replace(/(?<!\w)'(?:[^'\\]|\\.)*'(?!\w)/gs, `'${HIDDEN_VALUE}'`)
    .replace(/\b[0-9a-f]{24}\b/gi, HIDDEN_VALUE)
}
