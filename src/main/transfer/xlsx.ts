import { createWriteStream, promises as fs } from 'fs'
import { finished } from 'stream/promises'
import ExcelJS from 'exceljs'
import { cellSource } from '@shared/delimited'
import type { Doc, FilePreview, XlsxExportOptions, XlsxImportOptions } from '@shared/api'
import type { LossNotes } from '@shared/lossNotes'
import { isDateValue, toPlainDoc } from '@shared/orderedDoc'
import type { ODoc } from '@shared/orderedDoc'
import { columnNames, Nameless } from './csv'
import { convertCell, plainCell, rowToDoc, sheetName, xlsxCell } from './tabular'
import type { DocSink, DocSource, ImportItem } from './io'
import { openXlsx } from './xlsxRead'
import type { XlsxCell } from './xlsxRead'

/** Limits of an Excel sheet. */
const MAX_ROWS = 1_048_576
const MAX_COLUMNS = 16_384
const MAX_WIDTH = 60
/** exceljs' own default for dates shows no time. */
const DATE_FORMAT = 'yyyy-mm-dd hh:mm:ss'

export type XlsxSinkOptions = Omit<XlsxExportOptions, 'fields'> & {
  /** First documents, to fit `width: 'auto'`. */
  sample?: (Doc | ODoc)[]
  maxRows?: number
  onSheet?: (name: string) => void
}

const shownLength = (v: ReturnType<typeof xlsxCell>, dateFormat: string): number => (v === null ? 0 : isDateValue(v) ? dateFormat.length : Math.max(...String(v).split('\n').map((l) => l.length)))

/** Excel file with one row per document; goes on in a further sheet when one is full. */
export function createXlsxSink(path: string, fields: string[], sheet: string, o: XlsxSinkOptions = {}, notes?: LossNotes): DocSink {
  if (fields.length > MAX_COLUMNS) throw new Error(`An Excel sheet has at most ${MAX_COLUMNS.toLocaleString('en-US')} columns, the export has ${fields.length.toLocaleString('en-US')}: choose fewer fields`)
  const out = createWriteStream(path)
  let outError: Error | null = null
  out.on('error', (e) => (outError = e))
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: out, useStyles: true, useSharedStrings: false })
  const get = cellSource(fields)
  const names = fields.map((f) => o.headerNames?.[f] || f)
  const dateFormat = o.dateFormat || DATE_FORMAT
  const maxRows = o.maxRows ?? MAX_ROWS
  const cells = (doc: Doc | ODoc, n?: LossNotes): ReturnType<typeof xlsxCell>[] =>
    fields.map((f) => {
      const r = get(doc, f)
      if (r.found && (r.value === null || r.value === undefined || r.value === '')) n?.add('emptyCells')
      return xlsxCell(r.value, n)
    })
  const widths = names.map((n) => {
    if (typeof o.width === 'number') return Math.min(255, Math.max(1, o.width))
    return Math.min(MAX_WIDTH, Math.max(o.width === 'auto' ? 4 : 10, n.length + 2))
  })
  if (o.width === 'auto') {
    for (const d of o.sample ?? []) cells(d).forEach((v, i) => (widths[i] = Math.min(MAX_WIDTH, Math.max(widths[i], shownLength(v, dateFormat) + 2))))
  }

  let sheets = 0
  let rows = 0
  const newSheet = (): ExcelJS.Worksheet => {
    sheets++
    const suffix = sheets > 1 ? ` (${sheets})` : ''
    const name = sheetName(sheet).slice(0, 31 - suffix.length) + suffix
    const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] })
    if (sheets > 1) o.onSheet?.(name)
    ws.columns = fields.map((f, i) => ({ key: f, width: widths[i] }))
    const header = ws.addRow(names)
    if (o.boldHeader ?? true) header.font = { bold: true }
    header.commit()
    rows = 1
    return ws
  }
  let ws = newSheet()
  let written = 0
  return {
    async write(doc) {
      if (outError) throw outError
      const values = cells(doc, notes)
      if (rows >= maxRows) {
        ws.commit()
        ws = newSheet()
      }
      const row = ws.addRow(values)
      values.forEach((v, i) => {
        const format = isDateValue(v) ? dateFormat : typeof v === 'number' ? (Number.isInteger(v) ? o.integerFormat : o.numberFormat) : undefined
        if (format) row.getCell(i + 1).numFmt = format
      })
      row.commit()
      rows++
      // Let the zip stream drain now and then; exceljs does not apply back-pressure itself.
      if (++written % 1000 === 0) await new Promise((r) => setImmediate(r))
    },
    async close() {
      ws.commit()
      await wb.commit()
      await finished(out).catch(() => {})
      if (outError) throw outError
    },
    async destroy() {
      out.destroy()
      await finished(out).catch(() => {})
      await fs.rm(path, { force: true }).catch(() => {})
    }
  }
}

/**
 * Stream documents from an Excel sheet (first sheet unless `sheet` names one). The first row holds the
 * field names; cell types (numbers, dates, booleans) are kept.
 */
export function readXlsxDocs(path: string, o: XlsxImportOptions = { columnTypes: {} }, signal?: AbortSignal): DocSource & { headers: () => string[]; sheets: () => string[] } {
  let headers: string[] = []
  let sheets: string[] = []
  const remarks: string[] = []
  const nameless = new Nameless(remarks)
  let progress = (): number => 0
  return {
    progress: () => progress(),
    headers: () => headers,
    sheets: () => sheets,
    remarks: () => remarks,
    async *[Symbol.asyncIterator](): AsyncGenerator<ImportItem> {
      const wb = await openXlsx(path)
      progress = () => wb.progress()
      sheets = wb.sheets.map((s) => s.name)
      const wanted = o.sheet ? wb.sheets.find((s) => s.name === o.sheet) : wb.sheets[0]
      if (!wanted) throw new Error(o.sheet ? `Sheet '${o.sheet}' not found` : 'The workbook has no sheets')
      if (!o.sheet && sheets.length > 1) remarks.push(`The workbook has ${sheets.length} sheets: only "${sheets[0]}" is imported`)
      let first = true
      let extra = 0
      for await (const row of wb.rows(wanted, signal)) {
        if (row.number <= (o.skipLines ?? 0)) continue
        const cells = row.cells.map((c) => plainCell(c) as XlsxCell)
        if (first) {
          headers = columnNames(cells.map((c) => (c === null ? '' : c instanceof Date ? c.toISOString() : String(c))), o, remarks, nameless)
          first = false
          if (o.header !== false) continue
        }
        if (!cells.some((c) => c !== null && c !== '')) continue
        if (cells.length > headers.length) {
          if (o.header === false) headers = columnNames(cells.map(() => ''), o, [])
          else if (!extra++ && cells.slice(headers.length).some((c) => c !== null)) remarks.push(`Row ${row.number} has more cells than the header: cells without a column name are not imported`)
        }
        let item: ImportItem
        try {
          item = { doc: rowToDoc(headers, cells, (c, h) => convertCell(c ?? null, o.columnTypes[h] ?? 'auto', o.empty, o), (c, i) => nameless.skip(i, c === undefined || c === null || c === '', headers[i])) }
        } catch (e) {
          item = { error: `Row ${row.number}: ${(e as Error).message}` }
        }
        yield item
      }
      const errors = wb.errorCells()
      if (errors) remarks.push(`${errors.toLocaleString('en-US')} ${errors === 1 ? 'cell holds' : 'cells hold'} an Excel error such as #N/A or #DIV/0!: imported as empty`)
      progress = () => 1
    }
  }
}

export async function previewXlsx(path: string, o: XlsxImportOptions = { columnTypes: {} }, max = 20): Promise<FilePreview> {
  const src = readXlsxDocs(path, o)
  const sample: Doc[] = []
  const errors: string[] = []
  for await (const item of src) {
    if (item.doc) sample.push(toPlainDoc(item.doc))
    else if (item.error) errors.push(item.error)
    if (sample.length + errors.length >= max) break
  }
  return { columns: src.headers(), sample, sheets: src.sheets(), ...(errors.length ? { errors } : {}) }
}
