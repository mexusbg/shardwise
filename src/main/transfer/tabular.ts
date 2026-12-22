import { Double, Int32 } from 'bson'
import type { Decimal128, Long, ObjectId } from 'bson'
import type { CsvColumnType } from '@shared/api'
import { compactJson, csvCell } from '@shared/delimited'
import type { LossNotes } from '@shared/lossNotes'
import { bsonTypeTag, isDateValue, isDocValue, ODate, ODoc } from '@shared/orderedDoc'
import { autoValue as sharedAuto, CellError, convertText as sharedConvert, OMIT, parseObjectId, toNumber } from '@shared/textValues'
import type { TextValueOptions } from '@shared/textValues'
import { parseOrdered } from './jsonFormat'

/*
 * Value mapping between documents and flat rows (CSV / Excel). Pure functions, unit-testable.
 */

export { compactJson, csvCell, normDelimiter } from '@shared/delimited'
export { CellError, OMIT, toNumber } from '@shared/textValues'

/** Excel's maximum cell text length. */
export const XLSX_MAX_TEXT = 32767
/** Excel counts days from 1900 and shows none before; 1900-03-01 is the first day after its false leap day. */
const XLSX_MIN_DATE = Date.UTC(1900, 2, 1)
const XLSX_MAX_DATE = Date.UTC(10000, 0, 1)

/** Value written to an Excel cell: real numbers, booleans and dates where possible. */
export function xlsxCell(v: unknown, notes?: LossNotes): string | number | boolean | Date | null {
  if (v === null || v === undefined) return null
  switch (typeof v) {
    case 'string':
      return xlsxText(v, notes)
    case 'boolean':
      return v
    case 'number':
      return Number.isFinite(v) && !Object.is(v, -0) ? v : csvCell(v)
    case 'bigint':
      return safeNumber(v.toString(), notes)
  }
  if (isDateValue(v)) {
    const t = v.getTime()
    if (Number.isNaN(t)) return null
    if (t >= XLSX_MIN_DATE && t < XLSX_MAX_DATE) return v
    notes?.add('xlsxDateText')
    return v.toISOString()
  }
  if (v instanceof ODate) return csvCell(v, notes)
  switch (bsonTypeTag(v)) {
    case 'ObjectId':
      return (v as ObjectId).toHexString()
    case 'Int32':
    case 'Double':
      return xlsxCell((v as Double).valueOf())
    case 'Long':
    case 'Decimal128':
      return safeNumber((v as Long | Decimal128).toString(), notes)
  }
  return xlsxText(csvCell(v, notes), notes)
}

function xlsxText(s: string, notes?: LossNotes): string {
  let t = s
  // Characters XML 1.0 does not allow; the writer would drop them without a word.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(t)) {
    notes?.add('xlsxControl')
    // eslint-disable-next-line no-control-regex
    t = t.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '')
  }
  if (t.length <= XLSX_MAX_TEXT) return t
  notes?.add('xlsxCut')
  return t.slice(0, XLSX_MAX_TEXT)
}

/** Number when it converts without precision loss, else the original text. */
function safeNumber(s: string, notes?: LossNotes): number | string {
  const n = Number(s)
  if (!Number.isFinite(n) || !/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) return s
  const digits = s.replace(/[eE].*$/, '').replace(/[-+.]/g, '').replace(/^0+/, '')
  if (digits.length <= 15 && !(Number.isInteger(n) && Math.abs(n) > Number.MAX_SAFE_INTEGER)) return n
  notes?.add('xlsxLongNumber')
  return s
}

/** JSON object / array text (as written by our exporters) back to a value; undefined when it isn't one. */
function maybeJson(s: string): unknown {
  if (!((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']')))) return undefined
  try {
    // Only real JSON: the document parser would also take `{a: 1}`, which is more likely a text.
    JSON.parse(s)
    // Wrapped, so a cell that is a single type marker (`{"$regularExpression": …}`) gives that value.
    return parseOrdered(`{"v":${s}}`).get('v')
  } catch {
    return undefined
  }
}

const withJson = (o: TextValueOptions = {}): TextValueOptions => ({ ...o, json: maybeJson })

export const autoValue = (s: string, o?: TextValueOptions): unknown => sharedAuto(s, withJson(o))
export const convertText = (s: string, type: CsvColumnType, o?: TextValueOptions): unknown => sharedConvert(s, type, withJson(o))

/** What an empty cell means. Unset (tasks saved before this option): '' for `string` columns, else left out. */
export type EmptyCells = 'omit' | 'null' | 'string'

/** A cell of a delimited file whose text alone does not say everything. */
export const NULL_CELL = Symbol('null')
export const QUOTED_EMPTY = Symbol('""')
export type Cell = string | typeof NULL_CELL | typeof QUOTED_EMPTY | null | undefined

export function emptyValue(type: CsvColumnType, empty: EmptyCells | undefined, quoted: boolean): unknown {
  if (type === 'skip') return OMIT
  const textColumn = type === 'string' || type === 'auto'
  if (empty === undefined) return type === 'string' ? '' : OMIT
  if (textColumn && (quoted || empty === 'string')) return ''
  return empty === 'null' ? null : OMIT
}

/** Value of a delimited cell with the import's rules for empty cells and null. */
export function convertCsvCell(c: Cell, type: CsvColumnType, empty: EmptyCells | undefined, o?: TextValueOptions): unknown {
  if (c === NULL_CELL) return type === 'skip' ? OMIT : null
  if (c === QUOTED_EMPTY || c === '' || c === null || c === undefined) return emptyValue(type, empty, c === QUOTED_EMPTY)
  return convertText(c, type, o)
}

/** A raw Excel cell value as returned by exceljs (rich text, formulas, hyperlinks unwrapped). */
export function plainCell(v: unknown): string | number | boolean | Date | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || isDateValue(v)) return v as string | number | boolean | Date
  const o = v as { richText?: { text: string }[]; result?: unknown; text?: unknown; error?: unknown; formula?: unknown; sharedFormula?: unknown }
  if (Array.isArray(o.richText)) return o.richText.map((r) => r.text).join('')
  if ('formula' in o || 'sharedFormula' in o) return plainCell(o.result)
  if ('error' in o) return null
  if ('text' in o) return plainCell(o.text)
  return String(v)
}

/** Convert an Excel cell (already unwrapped by `plainCell`) to a typed value; cell types are honoured. */
export function convertCell(v: string | number | boolean | Date | null, type: CsvColumnType, empty?: EmptyCells, o?: TextValueOptions): unknown {
  if (type === 'skip') return OMIT
  if (v === null || v === '') return empty === undefined ? (type === 'string' && v === '' ? '' : OMIT) : emptyValue(type, empty, v === '')
  if (typeof v === 'string') {
    if (type === 'auto') {
      const j = maybeJson(v.trim())
      return j === undefined ? v : j
    }
    return convertText(v, type, o)
  }
  const text = isDateValue(v) ? v.toISOString() : String(v)
  switch (type) {
    case 'auto':
      return typeof v === 'number' ? toNumber(v) : v
    case 'string':
      return text
    case 'number':
      if (typeof v === 'number') return toNumber(v)
      if (typeof v === 'boolean') return new Int32(v ? 1 : 0)
      return new Double((v as Date).getTime())
    case 'bool':
      if (typeof v === 'boolean') return v
      if (typeof v === 'number') return v !== 0
      throw new CellError(`'${text}' is not a boolean`)
    case 'date':
      if (isDateValue(v)) return v
      if (typeof v === 'number') return new Date(v)
      throw new CellError(`'${text}' is not a date`)
    case 'objectId':
      return parseObjectId(text)
    default:
      if (typeof v === 'boolean' || isDateValue(v)) throw new CellError(`'${text}' cannot become ${type}`)
      // The cell holds a number with a decimal point, whatever the text options say.
      return convertText(text, type)
  }
}

/** Set a value at a dot path, creating the documents on the way. */
export function setDeep(doc: ODoc, path: string, value: unknown): void {
  const segs = path.split('.')
  let cur = doc
  for (let i = 0; i < segs.length - 1; i++) {
    const at = cur.entries.findIndex((e) => e[0] === segs[i])
    const known = at < 0 ? undefined : cur.entries[at][1]
    if (known instanceof ODoc) {
      cur = known
      continue
    }
    if (at >= 0 && known !== null) throw new CellError(`column '${path}': '${segs.slice(0, i + 1).join('.')}' already holds a value`)
    const next = new ODoc()
    if (at < 0) cur.entries.push([segs[i], next])
    else cur.entries[at][1] = next
    cur = next
  }
  const last = segs[segs.length - 1]
  const at = cur.entries.findIndex((e) => e[0] === last)
  if (at < 0) cur.entries.push([last, value])
  else if (isDocValue(cur.entries[at][1])) throw new CellError(`column '${path}': the row also has values for fields inside it`)
  else cur.entries[at][1] = value
}

/** Build a document from a row given header names and per-column conversion; `skip` leaves out cells. */
export function rowToDoc<T>(headers: string[], cells: T[], convert: (cell: T, header: string) => unknown, skip?: (cell: T, column: number) => boolean): ODoc {
  const doc = new ODoc()
  for (let i = 0; i < headers.length; i++) {
    const h = headers[i]
    if (!h || skip?.(cells[i], i)) continue
    let v: unknown
    try {
      v = convert(cells[i], h)
    } catch (e) {
      throw new CellError(`column '${h}': ${(e as Error).message}`)
    }
    if (v !== OMIT) setDeep(doc, h, v)
  }
  return doc
}

/** Make an Excel-legal sheet name (max 31 chars, no []:*?/\). */
export function sheetName(name: string): string {
  const s = name.replace(/[[\]:*?/\\]/g, '_').replace(/^'+|'+$/g, '').slice(0, 31)
  return s || 'Sheet1'
}
