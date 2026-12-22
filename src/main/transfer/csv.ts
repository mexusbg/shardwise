import { createReadStream } from 'fs'
import { pipeline, Transform } from 'stream'
import { parse } from 'csv-parse'
import { cellSource, normDelimiter, rowWriter } from '@shared/delimited'
import type { DelimitedOptions } from '@shared/delimited'
import type { CellOptions, CsvImportOptions, Doc, FilePreview, TextEncoding } from '@shared/api'
import type { LossNotes } from '@shared/lossNotes'
import { toPlainDoc } from '@shared/orderedDoc'
import { convertCsvCell, NULL_CELL, QUOTED_EMPTY, rowToDoc } from './tabular'
import type { Cell } from './tabular'
import { fileSize, TextFile } from './io'
import type { DocSink, DocSource, ImportItem } from './io'
import { encodingRemark } from './json'
import { resolveEncoding, toUtf8Stream } from './encoding'
import type { EncodingChoice } from './encoding'

export type CsvExportOptions = DelimitedOptions & {
  fields: string[]
  /** Write a UTF-8 BOM first (Excel on Windows otherwise reads the file in the ANSI code page). */
  bom?: boolean
}

export function createCsvSink(path: string, o: CsvExportOptions, notes?: LossNotes): DocSink {
  const file = new TextFile(path)
  const rows = rowWriter(o, notes)
  const get = cellSource(o.fields)
  let started = false
  const start = async (): Promise<void> => {
    if (started) return
    started = true
    if (o.bom) await file.write('\uFEFF')
    if (o.header ?? true) await file.write(rows.header(o.fields))
  }
  return {
    async write(doc) {
      const text = rows.row(o.fields.map((f) => get(doc, f)))
      await start()
      await file.write(text)
    },
    async close() {
      await start()
      await file.close()
    },
    destroy: () => file.destroy()
  }
}

/** Drops the first lines of a UTF-8 stream. */
function skipLines(count: number): Transform {
  let left = count
  let cr = false
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      let i = 0
      for (; i < chunk.length && (left > 0 || cr); i++) {
        const c = chunk[i]
        // "\r\n" ends one line, not two.
        if (cr) {
          cr = false
          if (c === 10) continue
          if (left <= 0) break
        }
        if (c === 13) cr = true
        if (c === 13 || c === 10) left--
      }
      cb(null, i < chunk.length ? chunk.subarray(i) : undefined)
    }
  })
}

const UNESCAPE: Record<string, string> = { n: '\n', r: '\r', t: '\t', '\\': '\\' }

/**
 * Field names of the columns: the chosen names, else the header, else field1, field2 … A name that comes twice is
 * numbered, so no column overwrites another; `remarks` says so.
 */
export function columnNames(header: string[], o: CellOptions, remarks: string[]): string[] {
  const used = new Set<string>()
  return header.map((h, i) => {
    const name = (o.columns?.[i] ?? (o.header === false ? `field${i + 1}` : h)).trim()
    if (!name || !used.has(name)) {
      used.add(name)
      return name
    }
    let n = 2
    while (used.has(`${name}_${n}`) || header.includes(`${name}_${n}`)) n++
    used.add(`${name}_${n}`)
    remarks.push(`Column ${i + 1} is also called "${name}": it is imported as "${name}_${n}"`)
    return `${name}_${n}`
  })
}

/**
 * Stream documents from a CSV file whose first row holds the field names (dot paths nest). The text is decoded
 * with `encoding` (`auto`: BOM, else UTF-8 when valid, else a legacy code page such as windows-1251).
 */
export function readCsvDocs(path: string, o: CsvImportOptions, signal?: AbortSignal, encoding: TextEncoding = 'auto'): DocSource & { headers: () => string[]; encoding: () => EncodingChoice | undefined } {
  let size = 0
  let read = 0
  let headers: string[] = []
  let chosen: EncodingChoice | undefined
  const remarks: string[] = []
  return {
    progress: () => (size ? Math.min(1, read / size) : 0),
    headers: () => headers,
    encoding: () => chosen,
    remarks: () => [...encodingRemark(chosen, path), ...remarks],
    async *[Symbol.asyncIterator](): AsyncGenerator<ImportItem> {
      size = await fileSize(path)
      chosen = await resolveEncoding(path, encoding)
      const stream = createReadStream(path, { highWaterMark: 1 << 20 })
      const quote = o.quote ?? '"'
      const parser = parse({
        delimiter: normDelimiter(o.delimiter),
        bom: true,
        quote: quote || null,
        escape: o.escape === 'backslash' ? '\\' : quote || null,
        ...(o.recordSeparator ? { record_delimiter: o.recordSeparator } : {}),
        relax_column_count: true,
        relax_quotes: true,
        skip_empty_lines: true,
        // An empty or null cell means something else when it is quoted.
        cast: (value, ctx) => {
          if (value === '') return ctx.quoting ? QUOTED_EMPTY : ''
          if (!ctx.quoting && o.nullText && value === o.nullText) return NULL_CELL
          return o.escapeControl && value.includes('\\') ? value.replace(/\\([nrt\\])/g, (_, c: string) => UNESCAPE[c]) : value
        }
      })
      // The decoder drops a UTF-8 / UTF-16 BOM; `bom: true` stays as a safety net.
      pipeline(stream, toUtf8Stream(chosen.encoding), skipLines(o.skipLines ?? 0), parser, () => {})
      let row = 0
      let extra = 0
      try {
        for await (const record of parser as AsyncIterable<Cell[]>) {
          signal?.throwIfAborted()
          read = stream.bytesRead
          row++
          if (row === 1) {
            headers = columnNames(record.map((h) => (typeof h === 'string' ? h : '')), o, remarks)
            if (o.header !== false) continue
          }
          // Cells beyond the named columns have no field to go to.
          if (record.length > headers.length && record.slice(headers.length).some((c) => c !== '' && c !== undefined)) {
            if (o.header === false) headers = columnNames(record.map(() => ''), o, [])
            else if (!extra++) remarks.push(`Row ${row} has more cells than the header: cells without a column name are not imported`)
          }
          let item: ImportItem
          try {
            item = { doc: rowToDoc(headers, record, (cell, h) => convertCsvCell(cell, o.columnTypes[h] ?? 'auto', o.empty, o)) }
          } catch (e) {
            item = { error: `Row ${row}: ${(e as Error).message}` }
          }
          yield item
        }
        read = size
      } finally {
        stream.destroy()
        parser.destroy()
      }
    }
  }
}

export async function previewCsv(path: string, o: CsvImportOptions, max = 20, encoding: TextEncoding = 'auto'): Promise<FilePreview> {
  const src = readCsvDocs(path, o, undefined, encoding)
  const sample: Doc[] = []
  const errors: string[] = []
  for await (const item of src) {
    if (item.doc) sample.push(toPlainDoc(item.doc))
    else if (item.error) errors.push(item.error)
    if (sample.length + errors.length >= max) break
  }
  const enc = src.encoding()
  return { columns: src.headers(), sample, encoding: enc?.encoding, ...(errors.length ? { errors } : {}), ...(enc?.note ? { encodingNote: enc.note } : {}) }
}

