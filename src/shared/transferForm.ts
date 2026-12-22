import type { CsvColumnType, CsvImportOptions, ExportPipeline, ExportRequest, IfExists, ImportMode, ImportRequest, JsonFlavor, TextEncoding, TransferFormat, XlsxImportOptions } from './api'
import type { DelimitedOptions } from './delimited'

/*
 * State of the export and import dialogs and the requests made of it. Saved tasks keep these requests, so new
 * fields are optional and left out while they have their default.
 */

export const isDump = (f: TransferFormat): boolean => f === 'bson-folder' || f === 'bson-archive'
export const isTabular = (f: TransferFormat): boolean => f === 'csv' || f === 'xlsx'

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

export interface ExportForm {
  format: TransferFormat
  json: { flavor: JsonFlavor; layout: 'lines' | 'array'; pretty: boolean }
  csv: Required<Pick<DelimitedOptions, 'quote' | 'quoteAll' | 'escape' | 'recordSeparator' | 'nullText' | 'quoteEmpty' | 'escapeControl' | 'guardFormulas'>> & { delimiter: string; header: boolean; bom: boolean }
  xlsx: { boldHeader: boolean; numberFormat: string; integerFormat: string; dateFormat: string; width: 'header' | 'auto' | 'fixed'; fixedWidth: string }
  /** Null = found by the export. */
  fields: string[] | null
  /** The fields to choose from, and the collection they were read from. */
  known: { of: string; fields: string[] } | null
  /** Write `headerNames` instead of the field names. */
  nameColumns: boolean
  headerNames: Record<string, string>
  allFields: boolean
  resume: boolean
  incremental: boolean
  incrementalField: string
  holdBack: string
  dump: { gzip: boolean; usersAndRoles: boolean; wholeServer: boolean; oplog: boolean; parallel: string }
  moreDatabases: string[]
  fileName: string
  ifExists: IfExists
}

export const EXPORT_DEFAULTS: ExportForm = {
  format: 'json',
  json: { flavor: 'shell', layout: 'array', pretty: true },
  csv: { delimiter: ',', header: true, bom: true, quote: '"', quoteAll: false, escape: 'double', recordSeparator: '\n', nullText: '', quoteEmpty: false, escapeControl: false, guardFormulas: false },
  xlsx: { boldHeader: true, numberFormat: '', integerFormat: '', dateFormat: '', width: 'header', fixedWidth: '20' },
  fields: null,
  known: null,
  nameColumns: false,
  headerNames: {},
  allFields: false,
  resume: false,
  incremental: false,
  incrementalField: '_id',
  holdBack: '',
  dump: { gzip: false, usersAndRoles: false, wholeServer: false, oplog: false, parallel: '' },
  moreDatabases: [],
  fileName: '',
  ifExists: 'number'
}

/** Lets the export find the fields. */
export const FOUND_FIELDS: Pick<ExportForm, 'fields' | 'known' | 'nameColumns' | 'headerNames'> = { fields: null, known: null, nameColumns: false, headerNames: {} }

/** The form for this collection: fields chosen from another one do not fit it. */
export const forCollection = (f: ExportForm, coll: string | undefined): ExportForm => (f.known && f.known.of !== coll ? { ...f, ...FOUND_FIELDS } : f)

export interface ExportChoice {
  connId: string
  db: string
  collections: string[]
  target: string
  /** The collections are all of the database (needed for its users and roles). */
  wholeDb?: boolean
  query?: ExportRequest['query']
  pipeline?: ExportPipeline
}

/** A whole number above 0, or undefined. */
export function positive(text: string): number | undefined {
  const n = Number(text.trim())
  return text.trim() && Number.isInteger(n) && n > 0 ? n : undefined
}

export function exportRequest(f: ExportForm, c: ExportChoice): ExportRequest {
  const dump = isDump(f.format)
  const whole = dump && f.dump.wholeServer
  const more = c.pipeline || c.query || whole ? [] : f.moreDatabases.filter((d) => d !== c.db)
  const req: ExportRequest = { connId: c.connId, db: c.db, collections: whole ? [] : c.collections, format: f.format, target: c.target.trim(), ifExists: f.ifExists }
  if (more.length) req.moreDatabases = more
  if (c.query && !whole) req.query = c.query
  if (c.pipeline) req.pipeline = c.pipeline
  if (f.fileName.trim() && (more.length || c.collections.length !== 1) && f.format !== 'bson-folder') req.fileName = f.fileName.trim()
  const names = Object.fromEntries(Object.entries(f.nameColumns ? f.headerNames : {}).filter(([k, v]) => v.trim() && (!f.fields || f.fields.includes(k))))
  const columns = { fields: f.fields ?? [], ...(Object.keys(names).length ? { headerNames: names } : {}), ...(!f.fields && f.allFields ? { allFields: true } : {}) }
  if (f.format === 'json') req.json = { ...f.json }
  if (f.format === 'csv') req.csv = { ...f.csv, ...columns }
  if (f.format === 'xlsx') {
    const x = f.xlsx
    req.xlsx = {
      ...columns,
      boldHeader: x.boldHeader,
      ...(x.numberFormat ? { numberFormat: x.numberFormat } : {}),
      ...(x.integerFormat ? { integerFormat: x.integerFormat } : {}),
      ...(x.dateFormat ? { dateFormat: x.dateFormat } : {}),
      ...(x.width === 'auto' ? { width: 'auto' as const } : x.width === 'fixed' ? { width: positive(x.fixedWidth) ?? 20 } : {})
    }
  }
  if (dump) {
    const d = f.dump
    const parallel = positive(d.parallel)
    req.bson = { gzip: d.gzip, ...(whole ? { wholeServer: true, ...(d.oplog ? { oplog: true } : {}) } : d.usersAndRoles && c.wholeDb && !c.query ? { usersAndRoles: true } : {}), ...(parallel ? { parallel } : {}) }
  } else if (!c.pipeline) {
    if (f.resume && !c.query) req.resume = true
    if (f.incremental) {
      const holdBackMinutes = positive(f.holdBack)
      req.incremental = { field: f.incrementalField.trim(), ...(holdBackMinutes ? { holdBackMinutes } : {}) }
    }
  }
  return req
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

/** What happens to documents that are in the target already. */
export type Existing = 'keep' | 'clear' | 'drop'

export interface ImportForm {
  format: TransferFormat
  encoding: TextEncoding
  delimiter: string
  quote: '"' | "'" | ''
  escape: 'double' | 'backslash'
  recordSeparator: '' | '\n' | '\r\n' | '\r'
  nullText: string
  escapeControl: boolean
  header: boolean
  skipLines: string
  empty: 'omit' | 'null' | 'string'
  dateOrder: 'iso' | 'dmy' | 'mdy' | 'ymd'
  zone: 'utc' | 'local'
  decimalComma: boolean
  sheet?: string
  types: Record<string, CsvColumnType>
  /** Field names instead of the ones in the file, by the name in the file. */
  names: Record<string, string>
  mode: ImportMode
  existing: Existing
  stopOnError: boolean
  bypassValidation: boolean
  dump: { gzip: boolean; usersAndRoles: boolean; oplogReplay: boolean; parallel: string; noIndexes: boolean; noOptions: boolean; keepOrder: boolean; preserveUUID: boolean }
}

export const IMPORT_DEFAULTS: ImportForm = {
  format: 'json',
  encoding: 'auto',
  delimiter: ',',
  quote: '"',
  escape: 'double',
  recordSeparator: '',
  nullText: '',
  escapeControl: false,
  header: true,
  skipLines: '',
  empty: 'omit',
  dateOrder: 'iso',
  zone: 'utc',
  decimalComma: false,
  types: {},
  names: {},
  mode: 'insert',
  existing: 'keep',
  stopOnError: false,
  bypassValidation: false,
  dump: { gzip: false, usersAndRoles: false, oplogReplay: false, parallel: '', noIndexes: false, noOptions: false, keepOrder: false, preserveUUID: false }
}

const cells = (f: ImportForm): Omit<XlsxImportOptions, 'sheet' | 'columnTypes'> => ({
  empty: f.empty,
  dateOrder: f.dateOrder,
  zone: f.zone,
  ...(f.decimalComma ? { decimalComma: true } : {}),
  ...(positive(f.skipLines) ? { skipLines: positive(f.skipLines) } : {}),
  ...(f.header ? {} : { header: false })
})

/** How the file is read, without the types and names chosen for its columns. */
export function readOptions(f: ImportForm): { csv: CsvImportOptions; xlsx: XlsxImportOptions } {
  return {
    csv: {
      delimiter: f.delimiter,
      columnTypes: {},
      quote: f.quote,
      escape: f.escape,
      ...(f.recordSeparator ? { recordSeparator: f.recordSeparator } : {}),
      ...(f.nullText ? { nullText: f.nullText } : {}),
      ...(f.escapeControl ? { escapeControl: true } : {}),
      ...cells(f)
    },
    xlsx: { ...(f.sheet ? { sheet: f.sheet } : {}), columnTypes: {}, ...cells(f) }
  }
}

/** Types and names of the columns; types are kept by the final field name. */
export function columnOptions(f: ImportForm, fileColumns: string[]): { columnTypes: Record<string, CsvColumnType>; columns?: string[] } {
  const final = (c: string): string => f.names[c]?.trim() || c
  const columnTypes = Object.fromEntries(fileColumns.filter((c) => f.types[c] && f.types[c] !== 'auto').map((c) => [final(c), f.types[c]]))
  return fileColumns.some((c) => final(c) !== c) ? { columnTypes, columns: fileColumns.map(final) } : { columnTypes }
}

/** Does the import delete documents or collections the target already has? */
export const importDeletesTargetData = (r: Pick<ImportRequest, 'dropFirst' | 'clearFirst'>): boolean => r.dropFirst || !!r.clearFirst

export interface ImportChoice {
  connId: string
  db: string
  files: { source: string; collection: string }[]
  /** Columns of the (first) file. */
  columns: string[]
  nsInclude?: string[]
}

export function importRequest(f: ImportForm, c: ImportChoice): ImportRequest {
  const dump = isDump(f.format)
  const [first] = c.files
  const req: ImportRequest = {
    connId: c.connId,
    db: c.db.trim(),
    collection: first?.collection.trim() ?? '',
    format: f.format,
    source: first?.source ?? '',
    mode: dump ? 'insert' : f.mode,
    dropFirst: f.existing === 'drop',
    stopOnError: f.stopOnError
  }
  if (f.existing === 'clear') req.clearFirst = true
  if (f.bypassValidation) req.bypassValidation = true
  if (c.files.length > 1) req.files = c.files.map((x) => ({ source: x.source, collection: x.collection.trim() }))
  if ((f.format === 'csv' || f.format === 'json') && f.encoding !== 'auto') req.encoding = f.encoding
  // Names go by position, which only fits several files when they have no header of their own.
  const form = c.files.length > 1 && f.header ? { ...f, names: {} } : f
  if (f.format === 'csv') req.csv = { ...readOptions(f).csv, ...columnOptions(form, c.columns) }
  if (f.format === 'xlsx') req.xlsx = { ...readOptions(f).xlsx, ...columnOptions(form, c.columns) }
  if (dump) {
    const d = f.dump
    const parallel = positive(d.parallel)
    req.bson = {
      gzip: d.gzip,
      ...(c.nsInclude ? { nsInclude: c.nsInclude } : {}),
      ...(d.usersAndRoles ? { usersAndRoles: true } : {}),
      ...(d.oplogReplay ? { oplogReplay: true } : {}),
      ...(parallel ? { parallel } : {}),
      ...(d.noIndexes ? { noIndexes: true } : {}),
      ...(d.noOptions ? { noOptions: true } : {}),
      ...(d.keepOrder ? { keepOrder: true } : {}),
      ...(d.preserveUUID && f.existing === 'drop' ? { preserveUUID: true } : {})
    }
  }
  return req
}

/** Collection name for a file: its name without endings. */
export const collectionFor = (path: string): string =>
  (path.split(/[\\/]/).pop() ?? path)
    .replace(/\.gz$/i, '')
    .replace(/\.(json|jsonl|ndjson|csv|tsv|txt|xlsx|bson)$/i, '')
    .replaceAll('$', '_')

export function detectFormat(path: string, current: TransferFormat): TransferFormat {
  const p = path.toLowerCase()
  if (/\.(json|jsonl|ndjson)$/.test(p)) return 'json'
  if (/\.(csv|tsv)$/.test(p)) return 'csv'
  if (p.endsWith('.xlsx')) return 'xlsx'
  if (/\.bson(\.gz)?$/.test(p)) return 'bson'
  if (/\.(archive|gz)$/.test(p)) return 'bson-archive'
  return current
}

const ENDING = /\.(json|jsonl|ndjson|csv|xlsx|bson|archive\.gz|archive)$/i

/** The path with the ending of the format; one with another ending the user typed stays. */
export const withEnding = (path: string, ending: string): string => (ENDING.test(path) ? path.replace(ENDING, ending) : path)

/** Puts a placeholder before the ending of the file name. */
export function insertPlaceholder(path: string, name: string): string {
  const m = ENDING.exec(path)
  const at = m ? m.index : path.length
  const before = path.slice(0, at)
  return `${before}${before && !/[\\/_\-. ]$/.test(before) ? '-' : ''}{${name}}${path.slice(at)}`
}
