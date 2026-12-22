import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactElement } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { bsonTypeOf, cellText, editText, isInlineType } from '@shared/bsonValue'
import { findInDocs } from '@shared/findInDocs'
import { columnPath, columnValue, MAX_WIDTH, MIN_WIDTH, moveColumn, SCALAR_COL, togglePin } from '@shared/tableLayout'
import { patchTab, useStore } from '../../state/store'
import { useDateSettingsKey } from '../../lib/datetime'
import type { QueryTab } from '../../state/store'
import { runQuery, syncTextToVqb, toggleSort } from '../../state/queryActions'
import { formatQuery } from '../../lib/queryText'
import { showMenu } from '../ContextMenu'
import type { MenuItem } from '../ContextMenu'
import { canWrite, copyPath, copyValue, deleteSelected, editValueDialog, fieldOpDialog } from '../editing/dialogs'
import { addFieldToBuilder } from '../vqb/vqbActions'
import { docMenu, isContainer, isLocked, sameResultTab, selectRow, startFieldDrag, ValueText } from './common'
import { useCellEdit } from './cellEdit'
import { CellEditor } from './CellEditor'
import { ColumnsPanel, useColumns } from './ColumnsPanel'
import { copyCells, copyFormatMenu } from './copyCells'
import type { CopySource } from './copyCells'
import { FindBar } from './FindBar'
import { useViewTab } from './viewTab'
import { Icon } from '../Icon'
import { matchCommand, shortcutLabel } from '../../lib/commands'
import { UuidOrderContext, useUuidOrderOf } from '../../lib/uuidOrder'
import './views.css'

const TABLE_COMMANDS = ['table.edit', 'table.parent', 'table.delete', 'table.copyValue', 'table.copyRows', 'table.find', 'table.selectAll'] as const

const MIN_ROW_H = 26
const HEAD_H = 28
/** Row number of the header for the keyboard focus. */
const HEADER = -1

/** Type of the value; dates also show the exact UTC instant, whatever zone they are displayed in. */
function cellTitle(v: unknown): string {
  const t = bsonTypeOf(v)
  return t === 'date' && !isNaN((v as Date).getTime()) ? `date · ${(v as Date).toISOString()}` : t
}

const NUMBERS = new Set(['int', 'long', 'double', 'decimal'])

/** Above this many columns only the visible ones are drawn (documents with a different key set each: thousands). */
const VIRTUAL_COLUMNS = 60
const ROWNUM_W = 56
const spacer = { padding: 0, border: 0 }
/** Pinned columns take at most this part of the table, so the others can still be reached. */
const PINNED_PART = 0.6

/** Column being dragged by its header; the data of a drag cannot be read while it is over a target. */
let dragged: { grid: string; column: string } | null = null
const MIME_COLUMN = 'application/x-shardwise-column'

const plural = (n: number, s: string): string => `${n.toLocaleString()} ${s}${n === 1 ? '' : 's'}`

export const TableView = memo(function TableView({ tab: given }: { tab: QueryTab }): ReactElement {
  // Date cells depend on the date settings, which are not part of the tab.
  useDateSettingsKey()
  const uuids = useUuidOrderOf(given.connId)
  const [tab, patch] = useViewTab(given)
  const docs = tab.docs ?? []
  const { base, values, layout, arranged } = useColumns(tab)
  const { columns } = arranged
  const [resize, setResize] = useState<{ c: string; w: number } | null>(null)
  const [focus, setFocus] = useState<{ row: number; col: number } | null>(null)
  const [panel, setPanel] = useState<{ x: number; y: number } | null>(null)
  const [drop, setDrop] = useState<{ c: string; after: boolean } | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const sortTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const gridId = useId()
  const closePanel = useCallback(() => setPanel(null), [])

  // The cells use the font size of the editors (Settings → Editor), so the rows grow with it.
  const fontSize = useStore((s) => s.settings.editorFontSize)
  const rowH = Math.max(MIN_ROW_H, Math.ceil(fontSize * 1.4) + 8)
  const rowVirtualizer = useVirtualizer({
    count: docs.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => rowH,
    overscan: 20,
    // The header stands above the first row, and a horizontal scroll bar covers the end.
    scrollPaddingEnd: HEAD_H + 14
  })

  useEffect(() => {
    setFocus(null)
  }, [tab.applied, tab.page, base])

  useEffect(() => {
    rowVirtualizer.measure()
  }, [rowVirtualizer, rowH])

  const fullPath = (c: string): string => columnPath(base, c)
  const appliedSort = (tab.applied?.sort ?? {}) as Record<string, { valueOf(): unknown } | number>
  const sortKeys = Object.keys(appliedSort)
  const sortDir = (c: string): number => {
    const p = fullPath(c)
    const v = Object.hasOwn(appliedSort, p) ? appliedSort[p] : undefined
    return v === undefined ? 0 : Number(v.valueOf()) < 0 ? -1 : 1
  }

  const ownWidth = (p: string): number | undefined => (layout.widths && Object.hasOwn(layout.widths, p) ? layout.widths[p] : undefined)
  const width = (c: string): number => (resize?.c === c ? resize.w : (ownWidth(fullPath(c)) ?? (c === '_id' ? 230 : c === SCALAR_COL ? 220 : 170)))
  /** Left edge of every column, from the first one. */
  const lefts: number[] = [0]
  for (const c of columns) lefts.push(lefts[lefts.length - 1] + width(c))
  const room = (scroller.current?.clientWidth ?? 1200) * PINNED_PART
  let stuck = 0
  while (stuck < arranged.pinned && lefts[stuck + 1] <= room) stuck++
  const stuckW = lefts[stuck]

  const virtualCols = columns.length > VIRTUAL_COLUMNS
  const colVirtualizer = useVirtualizer({
    horizontal: true,
    count: virtualCols ? columns.length - stuck : 0,
    getScrollElement: () => scroller.current,
    estimateSize: (i) => width(columns[i + stuck]),
    paddingStart: ROWNUM_W + stuckW,
    overscan: 4
  })
  const colKey = columns.join('\u0000')
  useEffect(() => {
    if (virtualCols) colVirtualizer.measure()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout.widths, resize, colKey, stuck, virtualCols])
  const cellValue = (row: number, c: string): { v: unknown; missing: boolean } => columnValue(values[row], c)
  const editing = useCellEdit(
    tab,
    (row, p) => columns.some((c) => fullPath(c) === p && !cellValue(row, c).missing),
    () => scroller.current?.focus()
  )
  // The document moved to another row while its value is edited.
  useEffect(() => {
    if (editing.row >= 0) rowVirtualizer.scrollToIndex(editing.row)
  }, [rowVirtualizer, editing.row])
  const holdsContainers = (c: string): boolean => values.some((_, i) => isContainer(cellValue(i, c).v))

  /** Scrolls a column out from under the pinned ones or the right edge. */
  const reveal = (row: number, ci: number): void => {
    if (row >= 0) rowVirtualizer.scrollToIndex(row)
    const el = scroller.current
    if (!el || ci < stuck) return
    const left = ROWNUM_W + lefts[ci]
    const head = ROWNUM_W + stuckW
    if (left - el.scrollLeft < head) el.scrollLeft = left - head
    else if (ROWNUM_W + lefts[ci + 1] > el.scrollLeft + el.clientWidth) el.scrollLeft = Math.min(left - head, ROWNUM_W + lefts[ci + 1] - el.clientWidth)
  }

  // ---- find ----------------------------------------------------------------

  const find = tab.find
  const hits = useMemo(() => {
    if (!find?.text) return []
    const at = new Map(columns.map((c, i) => [c, i]))
    const out: { row: number; col: number }[] = []
    for (const m of findInDocs(values, find.text, { matchCase: find.matchCase, uuids })) {
      // A value inside an object or array is shown by the cell of the column that holds it.
      let col = m.segs.length ? undefined : at.get(SCALAR_COL)
      for (let n = m.segs.length; n > 0 && col === undefined; n--) col = at.get(m.segs.slice(0, n).join('.'))
      const last = out[out.length - 1]
      if (col !== undefined && !(last?.row === m.row && last.col === col)) out.push({ row: m.row, col })
    }
    // Matches come in the order of the document; the columns may be arranged differently.
    return out.sort((a, b) => a.row - b.row || a.col - b.col).filter((h, i, l) => !i || h.row !== l[i - 1].row || h.col !== l[i - 1].col)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [values, find?.text, find?.matchCase, colKey, uuids])
  const hitKeys = useMemo(() => new Set(hits.map((h) => `${h.row}|${h.col}`)), [hits])
  const hit = find && hits.length ? hits[Math.min(find.at, hits.length - 1)] : undefined
  useEffect(() => {
    if (hit) reveal(hit.row, hit.col)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hit?.row, hit?.col])
  const closeFind = (): void => {
    patch({ find: undefined })
    if (hit) setFocus(hit)
    scroller.current?.focus()
  }

  // ---- cells ---------------------------------------------------------------

  const stepInto = (c: string): void => {
    if (c === SCALAR_COL) return
    // A nested field shown as a column is several levels down, unless its own name has a dot.
    const own = values.some((v) => v !== null && typeof v === 'object' && Object.prototype.hasOwnProperty.call(v, c))
    patch({ tablePath: [...tab.tablePath, ...(own ? [c] : c.split('.'))] })
  }

  const activate = (row: number, ci: number): void => {
    const c = columns[ci]
    const { v, missing } = cellValue(row, c)
    if (missing) return
    if (isContainer(v)) return stepInto(c)
    const p = fullPath(c)
    if (!p || p === '_id' || p.startsWith('_id.') || !canWrite(tab)) return
    if (isInlineType(bsonTypeOf(v))) editing.start(row, p, editText(v, uuids), bsonTypeOf(v) === 'string')
    // Types without a one-line text open their own editor.
    else editValueDialog(tab, row, p)
  }

  // ---- columns -------------------------------------------------------------

  const setWidth = (c: string, w: number): void => patch({ layout: { ...layout, widths: { ...layout.widths, [fullPath(c)]: Math.round(Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, w))) } } })
  const fitWidth = (c: string): void => {
    const longest = Math.max(c.length + 2, ...values.slice(0, 100).map((_, i) => cellText(cellValue(i, c).v, uuids).length))
    setWidth(c, Math.min(600, Math.max(80, 7.5 * longest + 24)))
  }

  const startResize = (e: React.MouseEvent, c: string): void => {
    e.preventDefault()
    e.stopPropagation()
    const x0 = e.clientX
    const w0 = width(c)
    let w = w0
    setResize({ c, w })
    const move = (ev: MouseEvent): void => setResize({ c, w: (w = Math.max(MIN_WIDTH, w0 + ev.clientX - x0)) })
    const up = (): void => {
      setResize(null)
      if (w !== w0) setWidth(c, w)
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  /** Moves a column before the shown column at `to`; the focus goes with it. */
  const moveTo = (c: string, to: number): void => {
    const from = columns.indexOf(c)
    if (from < 0 || to < 0 || to > columns.length) return
    patch({ layout: moveColumn(layout, base, arranged, c, to) })
    if (focus?.col === from) setFocus({ row: focus.row, col: to > from ? to - 1 : to })
  }

  const sortBy = (c: string, dir: 1 | -1): void => {
    patchTab(tab.id, { sortText: formatQuery({ [fullPath(c)]: dir }) })
    syncTextToVqb(tab.id, 'sort')
    void runQuery(tab.id)
  }
  const canSort = tab === given
  const locked = isLocked(tab)

  const columnCopy = (c: string, rows: number[]): CopySource => ({
    connId: tab.connId,
    names: [fullPath(c) || 'value'],
    rows: () => rows.map((r) => [cellValue(r, c)]),
    what: `${plural(rows.length, 'value')} of ${c}`
  })
  const rowsCopy = (selection: readonly number[]): CopySource => {
    const rows = [...selection].sort((a, b) => a - b)
    return { connId: tab.connId, names: columns.map((c) => fullPath(c) || 'value'), rows: () => rows.map((r) => columns.map((c) => cellValue(r, c))), what: plural(rows.length, 'row') }
  }

  const headerMenu = (e: React.MouseEvent, c: string): void => {
    const p = fullPath(c)
    const ci = columns.indexOf(c)
    const isPinned = !!layout.pinned?.includes(p)
    const { clientX: x, clientY: y } = e
    const items: MenuItem[] = [
      { label: 'Open Nested Column', icon: 'stepIn', disabled: c === SCALAR_COL || !holdsContainers(c), onClick: () => stepInto(c) },
      ...(tab.tablePath.length ? [{ label: 'Back to Parent', icon: 'stepOut', onClick: () => patch({ tablePath: tab.tablePath.slice(0, -1) }) }] : []),
      { separator: true },
      ...(canSort && c !== SCALAR_COL
        ? ([
            { label: 'Sort Ascending', onClick: () => sortBy(c, 1) },
            { label: 'Sort Descending', onClick: () => sortBy(c, -1) },
            { label: 'Add to Filter Builder', icon: 'builder', onClick: () => addFieldToBuilder(tab.id, p, undefined, false) },
            { separator: true }
          ] as MenuItem[])
        : []),
      { label: 'Copy Column', icon: 'copy', submenu: [{ label: 'Copy Path', onClick: () => copyPath(p) }, { separator: true }, ...copyFormatMenu(columnCopy(c, docs.map((_, i) => i)))] },
      { separator: true },
      { label: 'Keep on the Left', checked: isPinned, onClick: () => patch({ layout: togglePin(layout, p) }) },
      { label: 'Move Left', shortcut: 'Alt+←', disabled: ci < 1, onClick: () => moveTo(c, ci - 1) },
      { label: 'Move Right', shortcut: 'Alt+→', disabled: ci >= columns.length - 1, onClick: () => moveTo(c, ci + 2) },
      { label: 'Fit Column Width', onClick: () => fitWidth(c) },
      { label: 'Hide Column', onClick: () => patch({ layout: { ...layout, hidden: [...(layout.hidden ?? []), p] } }) },
      { label: 'Nested Fields as Columns', checked: !!layout.flat, onClick: () => patch({ layout: { ...layout, flat: !layout.flat } }) },
      { label: 'Columns…', icon: 'table', onClick: () => setPanel({ x, y }) },
      { separator: true },
      { label: 'Add Field…', icon: 'plus', disabled: locked, onClick: () => fieldOpDialog(tab, 'add', base) },
      { label: 'Rename Field…', disabled: locked || c === SCALAR_COL || p === '_id', onClick: () => fieldOpDialog(tab, 'rename', p) },
      { label: 'Remove Field…', icon: 'trash', danger: true, disabled: locked || c === SCALAR_COL || p === '_id', onClick: () => fieldOpDialog(tab, 'remove', p) }
    ]
    showMenu(e, items)
  }

  const cellMenu = (e: React.MouseEvent, row: number, c: string | null): void => {
    const keep = tab.selection.includes(row)
    if (!keep) selectRow(tab, row, { ctrlKey: false, metaKey: false, shiftKey: false }, patch)
    const fresh = { ...tab, selection: keep ? tab.selection : [row] }
    const { v, missing } = c === null ? { v: undefined, missing: true } : cellValue(row, c)
    const extra: MenuItem[] = []
    if (c !== null && !missing && isContainer(v)) extra.push({ label: 'Open Nested Value', icon: 'stepIn', onClick: () => stepInto(c) })
    if (tab.tablePath.length) extra.push({ label: 'Back to Parent', icon: 'stepOut', onClick: () => patch({ tablePath: tab.tablePath.slice(0, -1) }) })
    if (extra.length) extra.push({ separator: true })
    const sel = fresh.selection
    const copies: MenuItem[] = [
      { label: sel.length > 1 ? `Selected Rows (${sel.length})` : 'Row', submenu: copyFormatMenu(rowsCopy(sel)) },
      ...(c === null
        ? []
        : ([
            ...(sel.length > 1 ? [{ label: `${c} in the Selected Rows`, submenu: copyFormatMenu(columnCopy(c, [...sel].sort((a, b) => a - b))) }] : []),
            { label: `Column ${c}`, submenu: copyFormatMenu(columnCopy(c, docs.map((_, i) => i))) }
          ] as MenuItem[]))
    ]
    showMenu(e, docMenu(fresh, row, missing || c === null ? '' : fullPath(c), extra, copies))
  }

  // ---- keyboard ------------------------------------------------------------

  const onKey = (e: React.KeyboardEvent): void => {
    if (editing.edit || !docs.length || e.target !== e.currentTarget) return
    const f = focus ?? { row: 0, col: 0 }
    const lastCol = Math.max(0, columns.length - 1)
    const move = (row: number, col: number): void => {
      e.preventDefault()
      const r = Math.max(HEADER, Math.min(docs.length - 1, row))
      const c = Math.max(0, Math.min(lastCol, col))
      setFocus({ row: r, col: c })
      reveal(r, c)
      if (r === f.row || r === HEADER) return
      if (e.shiftKey) selectRow(tab, r, { ctrlKey: false, metaKey: false, shiftKey: true }, patch)
      else if (!e.ctrlKey && !e.metaKey) patch({ selection: [r] })
    }
    const column = columns[f.col]
    if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && focus && column !== undefined) {
      e.preventDefault()
      const right = e.key === 'ArrowRight'
      if (e.shiftKey) setWidth(column, width(column) + (right ? 20 : -20))
      else moveTo(column, right ? f.col + 2 : f.col - 1)
      return
    }
    if (focus?.row === HEADER && e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      if (canSort && column !== SCALAR_COL) toggleSort(tab.id, fullPath(column), e.shiftKey)
      return
    }
    // Rebindable commands first (Settings → Shortcuts → Table view), then fixed navigation keys.
    switch (matchCommand(e.nativeEvent, TABLE_COMMANDS)) {
      case 'table.edit':
        e.preventDefault()
        if (focus && focus.row >= 0) activate(focus.row, focus.col)
        return
      case 'table.parent':
        if (tab.tablePath.length) {
          e.preventDefault()
          patch({ tablePath: tab.tablePath.slice(0, -1) })
        }
        return
      case 'table.delete':
        if (locked && tab !== given) return
        e.preventDefault()
        void deleteSelected(tab, focus && focus.row >= 0 ? focus.row : undefined)
        return
      case 'table.copyValue':
        if (focus) {
          e.preventDefault()
          if (focus.row === HEADER) return void copyPath(fullPath(column))
          const { v, missing } = cellValue(focus.row, column)
          if (!missing) void copyValue(v, tab.connId)
        }
        return
      case 'table.copyRows':
        e.preventDefault()
        if (tab.selection.length) void copyCells(rowsCopy(tab.selection), 'excel')
        return
      case 'table.find':
        e.preventDefault()
        patch({ find: tab.find ?? { text: '', at: 0 } })
        return
      case 'table.selectAll':
        e.preventDefault()
        patch({ selection: docs.map((_, i) => i) })
        return
    }
    if (e.altKey) return
    const jump = e.ctrlKey || e.metaKey
    switch (e.key) {
      case 'ArrowDown':
        return move(f.row + 1, f.col)
      case 'ArrowUp':
        return move(f.row - 1, f.col)
      case 'ArrowRight':
        return move(f.row, f.col + 1)
      case 'ArrowLeft':
        return move(f.row, f.col - 1)
      case 'Home':
        return move(jump ? 0 : f.row, 0)
      case 'End':
        return move(jump ? docs.length - 1 : f.row, lastCol)
      case 'PageDown':
        return jump ? undefined : move(f.row + 20, f.col)
      case 'PageUp':
        return jump ? undefined : move(Math.max(0, f.row - 20), f.col)
      case ' ':
        e.preventDefault()
        if (f.row >= 0) selectRow(tab, f.row, { ctrlKey: true, metaKey: false, shiftKey: false }, patch)
        return
    }
  }

  // ---- drawing -------------------------------------------------------------

  const items = rowVirtualizer.getVirtualItems()
  const padTop = items.length ? items[0].start : 0
  const padBottom = items.length ? rowVirtualizer.getTotalSize() - items[items.length - 1].end : 0
  const totalWidth = ROWNUM_W + lefts[columns.length]
  // Indexes (into `columns`) of the drawn columns, and the widths between the pinned ones and them, and right of them.
  const colItems = virtualCols ? colVirtualizer.getVirtualItems() : null
  const shown = colItems ? [...columns.slice(0, stuck).map((_, i) => i), ...colItems.map((c) => c.index + stuck)] : columns.map((_, i) => i)
  const padLeft = colItems?.length ? colItems[0].start - ROWNUM_W - stuckW : 0
  const padRight = colItems?.length ? colVirtualizer.getTotalSize() - colItems[colItems.length - 1].end : 0
  const spanAll = shown.length + 1 + (padLeft > 0 ? 1 : 0) + (padRight > 0 ? 1 : 0)
  const rowOffset = (tab.applied?.skip ?? 0) + tab.page * tab.pageSize
  const pinClass = (ci: number): string => (ci < stuck ? `pinned ${ci === stuck - 1 ? 'pinned-last' : ''}` : '')
  const pinStyle = (ci: number): { left: number } | undefined => (ci < stuck ? { left: ROWNUM_W + lefts[ci] } : undefined)
  /** The gap for columns that are not drawn comes after the pinned ones. */
  const withGap = (cells: ReactElement[], gap: ReactElement): ReactElement[] => (padLeft > 0 ? [...cells.slice(0, stuck), gap, ...cells.slice(stuck)] : cells)
  const cellId = (row: number, ci: number): string => `${gridId}-${row}-${ci}`
  const active = focus && shown.includes(focus.col) && (focus.row === HEADER || items.some((r) => r.index === focus.row)) ? cellId(focus.row, focus.col) : undefined
  const sortable = (c: string): boolean => canSort && c !== SCALAR_COL
  const numeric = (c: string): boolean => {
    const first = values.findIndex((_, i) => !cellValue(i, c).missing && cellValue(i, c).v !== null)
    return first >= 0 && NUMBERS.has(bsonTypeOf(cellValue(first, c).v))
  }

  const header = (ci: number): ReactElement => {
    const c = columns[ci]
    const dir = sortDir(c)
    return (
      <th
        key={c}
        id={cellId(HEADER, ci)}
        role="columnheader"
        aria-colindex={ci + 2}
        aria-sort={sortable(c) ? (dir > 0 ? 'ascending' : dir < 0 ? 'descending' : 'none') : undefined}
        title={fullPath(c) || 'value'}
        draggable
        onDragStart={(e) => {
          dragged = { grid: gridId, column: c }
          if (c !== SCALAR_COL) startFieldDrag(e, fullPath(c))
          e.dataTransfer.setData(MIME_COLUMN, c)
          e.dataTransfer.effectAllowed = 'copyMove'
        }}
        onDragEnd={() => {
          dragged = null
          setDrop(null)
        }}
        onDragOver={(e) => {
          if (dragged?.grid !== gridId) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'move'
          const r = e.currentTarget.getBoundingClientRect()
          const after = e.clientX > r.left + r.width / 2
          if (drop?.c !== c || drop.after !== after) setDrop({ c, after })
        }}
        onDragLeave={() => setDrop((d) => (d?.c === c ? null : d))}
        onDrop={(e) => {
          if (dragged?.grid !== gridId) return
          e.preventDefault()
          const from = dragged.column
          const after = drop?.c === c && drop.after
          setDrop(null)
          if (from !== c) moveTo(from, ci + (after ? 1 : 0))
        }}
        onMouseDown={(e) => {
          if (e.button === 0) setFocus({ row: HEADER, col: ci })
        }}
        onContextMenu={(e) => {
          setFocus({ row: HEADER, col: ci })
          headerMenu(e, c)
        }}
        onClick={(e) => {
          if (!sortable(c) || e.detail > 1) return
          // Wait so a double-click (step into) does not also sort.
          const add = e.shiftKey
          clearTimeout(sortTimer.current)
          sortTimer.current = setTimeout(() => toggleSort(tab.id, fullPath(c), add), 250)
        }}
        onDoubleClick={() => {
          clearTimeout(sortTimer.current)
          if (holdsContainers(c)) stepInto(c)
        }}
        style={{ position: 'sticky', ...pinStyle(ci) }}
        className={`${dir ? 'sorted' : ''} ${pinClass(ci)} ${numeric(c) ? 'num' : ''} ${focus?.row === HEADER && focus.col === ci ? 'cell-focus' : ''} ${drop?.c === c ? (drop.after ? 'drop-right' : 'drop-left') : ''}`}
      >
        {c === SCALAR_COL ? <span className="sub">value</span> : c}
        {base && c !== SCALAR_COL && <span className="sub"> ({fullPath(c)})</span>}
        {dir !== 0 && (
          <span className="sort-ind" title={dir === 1 ? 'Ascending' : 'Descending'}>
            <span aria-hidden>{dir === 1 ? '▲' : '▼'}</span>
            {sortKeys.length > 1 && <sup>{sortKeys.indexOf(fullPath(c)) + 1}</sup>}
          </span>
        )}
        <span
          className="col-resize"
          title="Drag to change the width, double-click to fit"
          onMouseDown={(e) => startResize(e, c)}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => {
            e.stopPropagation()
            fitWidth(c)
          }}
        />
      </th>
    )
  }

  const cell = (row: number, ci: number): ReactElement => {
    const c = columns[ci]
    const { v, missing } = cellValue(row, c)
    const p = fullPath(c)
    const isEditing = editing.row === row && editing.edit?.path === p
    const focused = focus?.row === row && focus.col === ci
    const type = missing ? '' : bsonTypeOf(v)
    const found = hitKeys.has(`${row}|${ci}`) ? (hit?.row === row && hit.col === ci ? 'find-hit find-at' : 'find-hit') : ''
    return (
      <td
        key={c}
        id={cellId(row, ci)}
        role="gridcell"
        aria-colindex={ci + 2}
        style={pinStyle(ci)}
        className={`${focused ? 'cell-focus' : ''} ${missing ? 'missing' : ''} ${p === '_id' ? 'id-col' : ''} ${NUMBERS.has(type) && !isEditing ? 'num' : ''} ${pinClass(ci)} ${found}`}
        onMouseDown={(e) => {
          if (e.button !== 0) return
          setFocus({ row, col: ci })
          selectRow(tab, row, e, patch)
        }}
        onDoubleClick={() => activate(row, ci)}
        onContextMenu={(e) => {
          setFocus({ row, col: ci })
          cellMenu(e, row, c)
        }}
        draggable={!missing && !isEditing}
        onDragStart={(e) => startFieldDrag(e, p, tab.valuesHidden ? undefined : v)}
        title={missing ? undefined : cellTitle(v)}
      >
        {isEditing ? <CellEditor edit={editing.edit!} onDone={editing.finish} onExpand={editing.expand} /> : <ValueText v={v} missing={missing} />}
      </td>
    )
  }

  const findKey = shortcutLabel('table.find')
  return (
    <UuidOrderContext.Provider value={uuids}>
      {find && <FindBar find={find} count={hits.length} onChange={(f) => patch({ find: f })} onClose={closeFind} />}
      <div
        className="grid"
        ref={scroller}
        tabIndex={0}
        role="grid"
        aria-label={`Documents of ${tab.coll}${base ? `, ${base}` : ''}`}
        aria-description={`Arrow keys move, Enter edits or sorts, Alt and arrow keys move a column${findKey ? `, ${findKey} finds` : ''}`}
        aria-rowcount={docs.length + 1}
        aria-colcount={columns.length + 1}
        aria-multiselectable
        aria-activedescendant={active}
        onKeyDown={onKey}
        onFocus={(e) => {
          if (e.target === e.currentTarget && docs.length && columns.length) setFocus((f) => f ?? { row: tab.selection[0] ?? 0, col: 0 })
        }}
        style={resize ? { cursor: 'col-resize' } : undefined}
      >
        <table role="presentation" style={{ width: totalWidth, '--row-h': `${rowH}px` } as CSSProperties}>
          <colgroup>
            <col style={{ width: ROWNUM_W }} />
            {withGap(
              shown.map((ci) => <col key={columns[ci]} style={{ width: width(columns[ci]) }} />),
              <col key="gap" style={{ width: padLeft }} />
            )}
            {padRight > 0 && <col style={{ width: padRight }} />}
          </colgroup>
          <thead role="rowgroup">
            <tr role="row" aria-rowindex={1}>
              <th className="rownum" role="columnheader" aria-colindex={1}>
                <button className="corner" aria-label="Columns: choose, arrange and pin" title="Columns…" aria-haspopup="dialog" onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect()
                  setPanel(panel ? null : { x: r.left, y: r.bottom + 4 })
                }}>
                  <Icon name="table" size={13} />
                </button>
              </th>
              {withGap(shown.map(header), <th key="gap" style={spacer} />)}
              {padRight > 0 && <th style={spacer} />}
            </tr>
          </thead>
          <tbody role="rowgroup">
            {padTop > 0 && (
              <tr style={{ height: padTop }} aria-hidden>
                <td colSpan={spanAll} style={spacer} />
              </tr>
            )}
            {items.map((vr) => {
              const row = vr.index
              const sel = tab.selection.includes(row)
              return (
                <tr key={row} role="row" aria-rowindex={row + 2} aria-selected={sel} className={sel ? 'sel' : ''} style={{ height: rowH }}>
                  <td className="rownum" role="rowheader" aria-colindex={1} onMouseDown={(e) => selectRow(tab, row, e, patch)} onContextMenu={(e) => cellMenu(e, row, null)}>
                    {rowOffset + row + 1}
                  </td>
                  {withGap(
                    shown.map((ci) => cell(row, ci)),
                    <td key="gap" style={spacer} />
                  )}
                  {padRight > 0 && <td style={spacer} />}
                </tr>
              )
            })}
            {padBottom > 0 && (
              <tr style={{ height: padBottom }} aria-hidden>
                <td colSpan={spanAll} style={spacer} />
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {panel && <ColumnsPanel tab={tab} onLayout={(l) => patch({ layout: l })} at={panel} close={closePanel} />}
    </UuidOrderContext.Provider>
  )
}, sameResultTab)
