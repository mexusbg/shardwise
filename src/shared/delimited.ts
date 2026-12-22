import type { Decimal128, Double, Long, ObjectId } from 'bson'
import type { Binary } from 'bson'
import { ejsonText, regexParts, uuidText } from './bsonText'
import type { LossNotes } from './lossNotes'
import { bsonTypeTag, entriesOf, isDateValue, isDocValue, isRegExpValue, lookupPath, ODate, ODoc } from './orderedDoc'

/*
 * Rows of delimited text (CSV, or tab-separated for the clipboard and Excel) from documents.
 */

export interface DelimitedOptions {
  /** Dot paths of the columns; empty = every field found in the documents. */
  fields?: string[]
  /** Default `,`. */
  delimiter?: string
  header?: boolean
  /** Column names shown in the header instead of the field paths. */
  headerNames?: Record<string, string>
  /** Text qualifier around values that need it; '' = none. Default `"`. */
  quote?: '"' | "'" | ''
  /** Put the qualifier around every value. */
  quoteAll?: boolean
  /** A qualifier inside a text is doubled (default) or preceded by a backslash. */
  escape?: 'double' | 'backslash'
  recordSeparator?: '\n' | '\r\n' | '\r'
  /** Written for null, without qualifier; a text with the same content gets the qualifier. Default: empty. */
  nullText?: string
  /** Write empty texts as "" so they differ from null and missing fields. */
  quoteEmpty?: boolean
  /** Write line breaks, tabs and backslashes inside texts as \n, \r, \t and \\. */
  escapeControl?: boolean
  /** An apostrophe before texts and column names a spreadsheet would run as a formula. Changes those texts. */
  guardFormulas?: boolean
}

/** Tab-separated rows as Excel and other spreadsheets paste them, without formulas from the data. */
export const SPREADSHEET_CLIPBOARD: DelimitedOptions = { delimiter: '\t', recordSeparator: '\r\n', header: true, guardFormulas: true }

/** What a spreadsheet takes for the beginning of a formula, also in its full-width form; a signed number is none. */
const FORMULA = /^[=+\-@\t\r\n\uff1d\uff0b\uff0d\uff20]/
const SIGNED_NUMBER = /^[-+](?:\d+(?:[.,]\d+)*|[.,]\d+)(?:[eE][-+]?\d+)?$/

/** Normalise a delimiter option (`\t`, `tab`). */
export function normDelimiter(d: string | undefined): string {
  if (!d) return ','
  if (d === '\\t' || d.toLowerCase() === 'tab') return '\t'
  return d
}

/** Compact relaxed EJSON text, used for objects, arrays and exotic types in a single cell. */
export const compactJson = (v: unknown, notes?: LossNotes): string => ejsonText(v, { relaxed: true, pretty: false, notes })

/** Text of a value in a cell; null and missing values give ''. */
export function csvCell(v: unknown, notes?: LossNotes): string {
  if (v === null || v === undefined) return ''
  switch (typeof v) {
    case 'string':
      return v
    case 'boolean':
      return v ? 'true' : 'false'
    case 'number':
      return numberText(v)
    case 'bigint':
      return v.toString()
  }
  if (v instanceof ODate) {
    notes?.add('farDateText')
    return v.ms.toString()
  }
  if (isDateValue(v)) return Number.isNaN(v.getTime()) ? '' : v.toISOString()
  switch (bsonTypeTag(v)) {
    case 'ObjectId':
      return (v as ObjectId).toHexString()
    case 'Int32':
    case 'Double':
      return numberText((v as Double).valueOf())
    case 'Long':
    case 'Decimal128':
      return (v as Long | Decimal128).toString()
    case 'Binary':
      if ((v as Binary).sub_type === 4 && (v as Binary).length() === 16) return uuidText(v as Binary)
      break
  }
  if (isRegExpValue(v)) return compactJson({ $regularExpression: { pattern: regexParts(v).pattern, options: regexParts(v).options } })
  return compactJson(v, notes)
}

const numberText = (n: number): string => (Object.is(n, -0) ? '-0' : String(n))

/** The options with every default filled in, ready for `rowText`. */
export function rowWriter(o: DelimitedOptions, notes?: LossNotes): { row(values: { found: boolean; value?: unknown }[]): string; header(fields: string[]): string } {
  const delimiter = normDelimiter(o.delimiter)
  const quote = o.quote ?? '"'
  const esc = o.escape === 'backslash' ? '\\' : quote
  const end = o.recordSeparator ?? '\n'
  const nullText = o.nullText ?? ''
  const special = ['\r', '\n', delimiter, ...(quote ? [quote, esc] : [])]

  const wrap = (s: string): string => {
    if (!quote) return s
    let t = esc === quote ? s : s.replaceAll(esc, esc + esc)
    t = t.replaceAll(quote, esc + quote)
    return `${quote}${t}${quote}`
  }
  const text = (s: string, kind: 'text' | 'name' | 'other'): string => {
    let t = s
    if (o.escapeControl) t = t.replace(/[\\\n\r\t]/g, (c) => (c === '\\' ? '\\\\' : c === '\n' ? '\\n' : c === '\r' ? '\\r' : '\\t'))
    if (kind !== 'other' && o.guardFormulas && FORMULA.test(t) && !SIGNED_NUMBER.test(t)) {
      notes?.add('formulaGuard')
      t = `'${t}`
    }
    const needs = special.some((c) => t.includes(c))
    if (!quote) {
      if (needs) notes?.add('noQualifier')
      return t
    }
    return o.quoteAll || needs || (kind === 'text' && nullText !== '' && t === nullText) ? wrap(t) : t
  }
  const cell = ({ found, value }: { found: boolean; value?: unknown }): string => {
    if (!found) return ''
    if (value === null || value === undefined) {
      if (!nullText) notes?.add('emptyCells')
      return nullText
    }
    if (value === '') {
      if (quote && (o.quoteEmpty || o.quoteAll)) return quote + quote
      notes?.add('emptyCells')
      return ''
    }
    return text(csvCell(value, notes), typeof value === 'string' ? 'text' : 'other')
  }
  const line = (cells: string[]): string => {
    // A row of one empty cell would be an empty line, which readers skip.
    if (cells.length === 1 && cells[0] === '' && quote) return quote + quote + end
    return cells.join(delimiter) + end
  }
  return {
    row: (values) => line(values.map(cell)),
    header: (fields) => line(fields.map((f) => text(o.headerNames?.[f] || f, 'name')))
  }
}

/** Collects the columns of documents: every path that holds a value other than a nested document. */
export class FieldFinder {
  /** Path → does it hold values of its own (true) or only nested documents (false). */
  private paths = new Map<string, boolean>()
  /** Field names that themselves contain a dot. */
  dotted = new Set<string>()

  add(doc: ODoc | Record<string, unknown>, prefix = ''): void {
    for (const [k, v] of entriesOf(doc)) {
      if (k.includes('.')) this.dotted.add(prefix + k)
      const p = prefix + k
      const nested = isDocValue(v) && entriesOf(v).length > 0
      const known = this.paths.get(p)
      // null under a path that elsewhere holds documents needs no column: an empty cell says the same.
      if (known === undefined) this.paths.set(p, nested ? false : v !== null && v !== undefined)
      else if (!known && !nested && v !== null && v !== undefined) this.paths.set(p, true)
      if (nested) this.add(v, `${p}.`)
    }
  }

  fields(): string[] {
    const all = [...this.paths.keys()]
    const parents = new Set<string>()
    for (const p of all) for (let i = p.indexOf('.'); i >= 0; i = p.indexOf('.', i + 1)) parents.add(p.slice(0, i))
    return all.filter((p) => this.paths.get(p) || !parents.has(p))
  }
}

/** A column that itself holds the nested columns would repeat them: shows only values that are not documents. */
export function cellSource(fields: string[]): (doc: unknown, field: string) => { found: boolean; value?: unknown } {
  const parents = new Set(fields.filter((f) => fields.some((g) => g.startsWith(`${f}.`))))
  return (doc, field) => {
    const r = lookupPath(doc, field)
    return r.found && parents.has(field) && isDocValue(r.value) && entriesOf(r.value).length > 0 ? { found: false } : r
  }
}

/**
 * Documents as delimited text: CSV by default, `SPREADSHEET_CLIPBOARD` for pasting into Excel. Values are written
 * as in a CSV export; `notes` collects what the text cannot show.
 */
export function toDelimited(docs: readonly (ODoc | Record<string, unknown>)[], o: DelimitedOptions = {}, notes?: LossNotes): string {
  let fields = o.fields ?? []
  if (!fields.length) {
    const f = new FieldFinder()
    for (const d of docs) f.add(d)
    fields = f.fields()
  }
  if (!fields.length) return ''
  const w = rowWriter(o, notes)
  const get = cellSource(fields)
  let out = (o.header ?? true) ? w.header(fields) : ''
  for (const d of docs) out += w.row(fields.map((f) => get(d, f)))
  return out
}

/** Most likely delimiter of a text: the one that splits its first lines most evenly. */
export function sniffDelimiter(sample: string): string {
  const lines = sample.split(/\r\n|\n|\r/).filter((l) => l.trim()).slice(0, 20)
  let best = ','
  let score = 0
  for (const d of ['\t', ';', ',', '|']) {
    const counts = lines.map((l) => l.replace(/"(?:[^"]|"")*"/g, '').split(d).length - 1)
    if (!counts.length || !counts[0]) continue
    const same = counts.filter((n) => n === counts[0]).length / counts.length
    const s = same * 1000 + Math.min(counts[0], 100)
    if (s > score) [best, score] = [d, s]
  }
  return best
}
