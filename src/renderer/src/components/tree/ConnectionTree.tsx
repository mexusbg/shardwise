import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, MouseEvent, ReactElement, ReactNode, RefObject } from 'react'
import type { CollectionInfo } from '@shared/api'
import { activeMulti, clickMulti } from '@shared/treeMulti'
import { isTreeRow, selectableSiblings, treeKey, treeRows } from '@shared/treeKeys'
import type { TreeRow } from '@shared/treeKeys'
import { TYPE_AHEAD_RESET_MS, typeAheadTarget } from '@shared/typeAhead'
import { openCollectionTab, refreshCollections, revealTabInTree, toggleExpanded, useStore } from '../../state/store'
import type { LiveConn } from '../../state/store'
import { useMark } from '../../state/marks'
import { useCollectionIndex } from '../../state/collectionIndex'
import { showMenu } from '../ContextMenu'
import { Icon } from '../Icon'
import { dropCollections } from './dropDialogs'
import { collMenu, connMenu, dbMenu, multiCollMenu, multiDbMenu } from './treeMenus'

const fmtCount = (n: number | undefined): string => {
  if (n === undefined || n < 0) return ''
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`
  return String(n)
}

/** How long a newly active tab waits for its collection row to appear (the list may still be loading). */
const REVEAL_WAIT_MS = 3_000

const rowId = (key: string): string => `tree:${key}`

const collInfo = (r: TreeRow): CollectionInfo => {
  const s = useStore.getState()
  const list = s.collections[r.parent] ?? useCollectionIndex.getState().lists[r.parent]
  return list?.find((c) => c.name === r.name) ?? { name: r.name, type: r.view ? 'view' : 'collection' }
}

/** Open or close a row; a database asks for its collections the first time. */
function setExpanded(r: TreeRow, open: boolean): void {
  if (r.kind === 'db' && open && !useStore.getState().collections[r.key]) void refreshCollections(r.connId, r.name)
  toggleExpanded(r.key, open)
}

/** Double-click or Enter: collections open in a tab, the others fold or unfold. */
function openRow(r: TreeRow): void {
  if (r.kind === 'coll') openCollectionTab(r.connId, r.db!, r.name, !!r.view)
  else setExpanded(r, !r.expanded)
}

const selectOnly = (key: string): void => useStore.setState({ treeSelection: key, treeMulti: [] })

interface RowProps {
  row: TreeRow
  selected: boolean
  /** The keyboard is on this row. */
  current: boolean
  onClick: (e: MouseEvent, r: TreeRow) => void
  onMenu: (e: MouseEvent, r: TreeRow) => void
}

const sameRow = (a: RowProps, b: RowProps): boolean =>
  a.selected === b.selected &&
  a.current === b.current &&
  a.onClick === b.onClick &&
  a.onMenu === b.onMenu &&
  a.row.key === b.row.key &&
  a.row.name === b.row.name &&
  a.row.expanded === b.row.expanded &&
  a.row.view === b.row.view &&
  a.row.pos === b.row.pos &&
  a.row.size === b.row.size

const Row = memo(function Row({ row: r, selected, current, onClick, onMenu }: RowProps): ReactElement {
  return (
    <div
      id={rowId(r.key)}
      role="treeitem"
      aria-level={r.level}
      aria-posinset={r.pos}
      aria-setsize={r.size}
      aria-expanded={r.expandable ? r.expanded : undefined}
      aria-selected={selected}
      className={`tree-row ${selected ? 'selected' : ''} ${current ? 'current' : ''}`}
      style={{ paddingLeft: [4, 22, 40][r.level - 1] }}
      data-tree-key={r.key}
      data-tree-parent={r.parent}
      data-tree-name={r.name}
      onMouseDown={(e) => {
        // Shift+click selects rows, not the text in them.
        if (e.shiftKey) e.preventDefault()
      }}
      onClick={(e) => onClick(e, r)}
      onDoubleClick={(e) => {
        if (!(e.ctrlKey || e.metaKey || e.shiftKey)) openRow(r)
      }}
      onContextMenu={(e) => onMenu(e, r)}
      draggable={r.kind === 'coll'}
      onDragStart={(e) => e.dataTransfer.setData('text/plain', r.name)}
      title={r.kind === 'coll' ? `${r.db}.${r.name}\nDouble-click or press Enter to open` : r.kind === 'db' ? r.name : undefined}
    >
      <span
        className="twisty"
        onClick={(e) => {
          if (!r.expandable) return
          e.stopPropagation()
          setExpanded(r, !r.expanded)
        }}
        onDoubleClick={(e) => r.expandable && e.stopPropagation()}
      >
        {r.expandable && <Icon name={r.expanded ? 'chevronDown' : 'chevronRight'} size={12} />}
      </span>
      {r.kind === 'conn' ? <ConnLabel connId={r.connId} /> : <PlainLabel row={r} />}
    </div>
  )
}, sameRow)

function ConnLabel({ connId }: { connId: string }): ReactNode {
  const l = useStore((s) => s.live[connId]) as LiveConn | undefined
  const comment = useStore((s) => s.connections.find((c) => c.id === l?.configId)?.comment?.trim())
  const sensitive = useStore((s) => !!s.connections.find((c) => c.id === l?.configId)?.sensitive)
  if (!l) return null
  return (
    <>
      <span className="ico server" style={l.color ? { color: l.color } : undefined}>
        <Icon name="server" />
      </span>
      <span className="label" style={{ fontWeight: 600 }} title={`${comment ? `${comment}\n\n` : ''}${l.name}\nMongoDB ${l.serverVersion} — ${l.topology}`}>
        {l.name}
      </span>
      {l.readOnly && (
        <span className="ro-badge" title="Read-only connection: changes are blocked">
          <Icon name="lock" size={11} /> read-only
        </span>
      )}
      {sensitive && (
        <span className="ro-badge" title="Sensitive data: values are hidden until you show them, and cannot be copied, exported or sent to AI services">
          <Icon name="shield" size={11} /> sensitive
        </span>
      )}
      {l.loading && <span className="count">…</span>}
    </>
  )
}

function PlainLabel({ row: r }: { row: TreeRow }): ReactElement {
  const count = useStore((s) => (r.kind === 'coll' ? s.counts[r.key] : undefined))
  const mark = useMark(r.connId, r.db ?? r.name, r.kind === 'coll' ? r.name : undefined)
  return (
    <>
      <span className="ico" style={mark?.color ? { color: mark.color } : undefined}>
        <Icon name={r.kind === 'db' ? 'database' : r.view ? 'view' : 'collection'} />
      </span>
      <span className="label" style={r.name.startsWith('system.') ? { color: 'var(--text-3)' } : undefined}>
        {r.name}
      </span>
      {mark?.note && (
        <span className="tree-note" role="img" aria-label={`Note: ${mark.note}`} title={mark.note}>
          <Icon name="bookmark" size={11} />
        </span>
      )}
      {r.kind === 'coll' && <span className="count">{fmtCount(count)}</span>}
    </>
  )
}

/**
 * The connections with their databases and collections. The tree has the focus as a whole; `aria-activedescendant`
 * names the row the keys act on, which is the selected one unless Ctrl or Shift moved on from it.
 */
export function ConnectionTree({ conns, filter, treeRef, children }: { conns: LiveConn[]; filter: string; treeRef: RefObject<HTMLDivElement | null>; children?: ReactNode }): ReactElement {
  const expanded = useStore((s) => s.expanded)
  const collections = useStore((s) => s.collections)
  const found = useCollectionIndex((s) => s.lists)
  const selection = useStore((s) => s.treeSelection)
  const treeMulti = useStore((s) => s.treeMulti)
  const activeTab = useStore((s) => s.activeTab)
  // Valid only while the selection it moved away from is still the selection.
  const [moved, setMoved] = useState<{ key: string; from: string | null } | null>(null)
  const typed = useRef({ text: '', at: 0 })

  const all = useMemo(
    () => treeRows({ conns, expanded, lists: filter.trim() ? { ...found, ...definedOnly(collections) } : collections, filter }),
    [conns, expanded, collections, found, filter]
  )
  const rows = useMemo(() => all.filter(isTreeRow), [all])
  const multi = useMemo(() => new Set(activeMulti({ selection, multi: treeMulti })), [selection, treeMulti])
  const current = moved && moved.from === selection ? moved.key : selection
  const currentShown = current !== null && rows.some((r) => r.key === current)

  // The active tab's collection is selected and scrolled to; its rows may appear only once the list has loaded.
  useEffect(() => {
    const key = revealTabInTree(activeTab)
    if (!key) return
    const until = Date.now() + REVEAL_WAIT_MS
    let frame = 0
    const scroll = (): void => {
      const row = document.getElementById(rowId(key))
      if (row) row.scrollIntoView({ block: 'nearest' })
      else if (Date.now() < until) frame = requestAnimationFrame(scroll)
    }
    frame = requestAnimationFrame(scroll)
    return () => {
      cancelAnimationFrame(frame)
    }
  }, [activeTab])

  // Stable callbacks (the rows are memoized) that see the latest rows.
  const latest = useRef(rows)
  latest.current = rows
  const pick = (key: string, mode: 'toggle' | 'range'): void => {
    const s = useStore.getState()
    const siblings = selectableSiblings(latest.current, key)
    if (!siblings.length) return choose(key)
    const next = clickMulti({ selection: s.treeSelection, multi: s.treeMulti }, key, siblings, mode)
    useStore.setState({ treeSelection: next.selection, treeMulti: next.multi })
    setMoved({ key, from: next.selection })
  }
  const choose = (key: string): void => {
    selectOnly(key)
    setMoved(null)
  }
  const [onClick] = useState(() => (e: MouseEvent, r: TreeRow): void => {
    // Ctrl/Cmd+click adds or removes a row, Shift+click selects a run of them (collections of one database, or databases of one connection).
    if (e.ctrlKey || e.metaKey || e.shiftKey) pick(r.key, e.shiftKey ? 'range' : 'toggle')
    else choose(r.key)
  })
  const [onMenu] = useState(() => (e: MouseEvent, r: TreeRow): void => {
    const s = useStore.getState()
    const together = activeMulti({ selection: s.treeSelection, multi: s.treeMulti })
    if (together.includes(r.key)) {
      const names = latest.current.filter((x) => together.includes(x.key))
      return showMenu(e, r.kind === 'db' ? multiDbMenu(r.connId, names.map((x) => x.name)) : multiCollMenu(r.connId, r.db!, names.map(collInfo)))
    }
    choose(r.key)
    if (r.kind === 'conn') {
      const l = s.live[r.connId]
      if (l) showMenu(e, connMenu(l))
    } else showMenu(e, r.kind === 'db' ? dbMenu(r.connId, r.name) : collMenu(r.connId, r.db!, collInfo(r)))
  })

  const scrollTo = (key: string): void => {
    requestAnimationFrame(() => document.getElementById(rowId(key))?.scrollIntoView({ block: 'nearest' }))
  }

  // Delete drops the selected collection(s), after the usual confirmation. Databases only through their menu.
  const deleteSelected = (): boolean => {
    const s = useStore.getState()
    const keys = multi.size ? [...multi] : current ? [current] : []
    const chosen = rows.filter((r) => keys.includes(r.key))
    const first = chosen[0]
    if (!first || chosen.some((r) => r.kind !== 'coll' || r.parent !== first.parent) || !s.live[first.connId]) return false
    void dropCollections(first.connId, first.db!, chosen.map(collInfo))
    return true
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.target !== e.currentTarget || e.altKey) return
    const ctrl = e.ctrlKey || e.metaKey
    if (e.key === 'Delete' && !ctrl) {
      if (deleteSelected()) e.preventDefault()
      return
    }
    const now = Date.now()
    const typing = now - typed.current.at <= TYPE_AHEAD_RESET_MS
    // A space inside a typed name belongs to the name.
    const action = e.key === ' ' && typing && !ctrl ? null : treeKey(rows, current, { key: e.key, ctrl, shift: e.shiftKey })
    if (action) {
      e.preventDefault()
      e.stopPropagation()
      const row = rows.find((r) => r.key === action.key)
      if (!row) return
      if (action.do === 'select') choose(row.key)
      else if (action.do === 'cursor') setMoved({ key: row.key, from: selection })
      else if (action.do === 'range') pick(row.key, 'range')
      else if (action.do === 'pick') pick(row.key, 'toggle')
      else if (action.do === 'expand') setExpanded(row, action.open)
      else openRow(row)
      scrollTo(row.key)
      return
    }
    // Type-to-jump: letters select the next row at the same level whose name starts with them.
    if (ctrl || e.key.length !== 1) return
    typed.current = { text: typing ? typed.current.text + e.key : e.key, at: now }
    const hit = typeAheadTarget(rows, current, typed.current.text)
    e.preventDefault()
    if (!hit) return
    choose(hit)
    scrollTo(hit)
  }

  return (
    <div
      ref={treeRef}
      className="tree"
      tabIndex={0}
      role={conns.length ? 'tree' : undefined}
      aria-label="Connections"
      aria-multiselectable={conns.length ? true : undefined}
      aria-activedescendant={currentShown ? rowId(current) : undefined}
      onKeyDown={onKeyDown}
    >
      {all.map((r) =>
        isTreeRow(r) ? (
          <Row key={r.key} row={r} selected={r.key === selection || multi.has(r.key)} current={r.key === current} onClick={onClick} onMenu={onMenu} />
        ) : (
          <div key={r.key} className={`tree-row note ${r.error ? 'error' : 'faint'}`} role="note" style={{ paddingLeft: r.level === 2 ? 40 : 58 }} title={r.error ? r.text : undefined}>
            <span className="label">{r.text}</span>
          </div>
        )
      )}
      {children}
    </div>
  )
}

const definedOnly = <T,>(r: Record<string, T | undefined>): Record<string, T> => Object.fromEntries(Object.entries(r).filter((x): x is [string, T] => x[1] !== undefined))
