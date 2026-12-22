import { COPY_FORMATS, tableText } from '@shared/copyTable'
import type { CopyFormat, TableCell } from '@shared/copyTable'
import { api } from '../../lib/api'
import { prefDocText } from '../../lib/docText'
import { uuidOrderOf } from '../../lib/uuidOrder'
import { errorText, toast } from '../../state/store'
import type { MenuItem } from '../ContextMenu'

const KEY = 'shardwise.copyHeaders'

/** Column names are written unless switched off in the menu; remembered in this window. */
export function copyHeaders(): boolean {
  try {
    return localStorage.getItem(KEY) !== '0'
  } catch {
    return true
  }
}

function setCopyHeaders(on: boolean): void {
  try {
    localStorage.setItem(KEY, on ? '1' : '0')
  } catch {
    // Then the names are written.
  }
}

export interface CopySource {
  connId: string
  names: string[]
  /** Read when the text is made, so opening a menu costs nothing. */
  rows: () => TableCell[][]
  /** What was copied, for the message: "3 rows". */
  what: string
}

export async function copyCells(s: CopySource, format: CopyFormat): Promise<void> {
  const uuids = uuidOrderOf(s.connId)
  try {
    await api.copyText(tableText({ names: s.names, rows: s.rows(), headers: copyHeaders(), uuids, jsonText: (v) => prefDocText(v, 2, uuids) }, format))
    toast(`${s.what} copied ${format === 'excel' ? 'for Excel' : `as ${format.toUpperCase()}`}`, 'success')
  } catch (e) {
    toast(errorText(e), 'error')
  }
}

/** Formats to copy in, and whether the column names go along. */
export const copyFormatMenu = (s: CopySource): MenuItem[] => [
  ...COPY_FORMATS.map((f): MenuItem => ({ label: f.label, onClick: () => void copyCells(s, f.value) })),
  { separator: true },
  { label: 'With Column Names', checked: copyHeaders(), onClick: () => setCopyHeaders(!copyHeaders()) }
]
