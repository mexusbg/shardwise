import { rowWriter, SPREADSHEET_CLIPBOARD } from './delimited'
import type { LossNotes } from './lossNotes'
import { isUuid, uuidString } from './uuid'
import type { UuidOrder } from './uuid'

/*
 * Rows and columns of the table view as text for the clipboard.
 */

export type CopyFormat = 'csv' | 'excel' | 'json'

export const COPY_FORMATS: { value: CopyFormat; label: string }[] = [
  { value: 'excel', label: 'For Excel' },
  { value: 'csv', label: 'As CSV' },
  { value: 'json', label: 'As JSON' }
]

export interface TableCell {
  v: unknown
  missing: boolean
}

export interface TableCopy {
  /** Column names, written when `headers` is on. */
  names: string[]
  rows: TableCell[][]
  headers: boolean
  uuids?: UuidOrder
  /** JSON text in the style of the settings. */
  jsonText: (v: unknown) => string
}

/** One object per row, or without headers one array per row; a single column without headers is a plain list. */
function jsonRows({ names, rows, headers }: TableCopy): unknown[] {
  if (headers) return rows.map((r) => Object.fromEntries(r.flatMap((c, i) => (c.missing ? [] : [[names[i], c.v]]))))
  const cells = rows.map((r) => r.map((c) => (c.missing ? null : c.v)))
  return names.length === 1 ? cells.map((r) => r[0]) : cells
}

export function tableText(t: TableCopy, format: CopyFormat, notes?: LossNotes): string {
  if (format === 'json') return t.jsonText(jsonRows(t))
  const w = rowWriter(format === 'excel' ? SPREADSHEET_CLIPBOARD : { delimiter: ',' }, notes)
  // UUIDs as the table shows them, old ones in the byte order of the connection.
  const cell = (c: TableCell): { found: boolean; value?: unknown } => (c.missing ? { found: false } : { found: true, value: isUuid(c.v) ? uuidString(c.v, t.uuids) : c.v })
  return (t.headers ? w.header(t.names) : '') + t.rows.map((r) => w.row(r.map(cell))).join('')
}
