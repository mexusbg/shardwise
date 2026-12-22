import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactElement } from 'react'
import { create } from 'zustand'
import { connectionTooltip } from '@shared/connection'
import type { ConnectionConfig } from '@shared/connection'
import { byName, byUsage, starredFirst } from '@shared/connectionUsage'
import { treeRows } from '@shared/treeKeys'
import { connectionUsage } from '../lib/connectionUsage'
import { withShortcut } from '../lib/commands'
import { databaseLabel, searchAllDatabases, stopSearch, useCollectionIndex } from '../state/collectionIndex'
import { useFolds } from '../state/folds'
import { connect, refreshConnection, toggleStarred, useStore } from '../state/store'
import type { LiveConn } from '../state/store'
import { Icon } from './Icon'
import { openConnectionManager } from './connections/ConnectionManager'
import { ConnectionTree } from './tree/ConnectionTree'

/** Saved connections to open with one click while nothing is connected: as many as fit, most used first. */
function QuickConnect({ saved }: { saved: ConnectionConfig[] }): ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  const [fit, setFit] = useState(8)

  useLayoutEffect(() => {
    const list = ref.current
    const tree = list?.closest('.tree')
    const empty = list?.closest('.tree-empty')
    if (!list || !(tree instanceof HTMLElement) || !(empty instanceof HTMLElement)) return
    const measure = (): void => {
      const rows = list.querySelectorAll<HTMLElement>(':scope > .sb-saved')
      if (!rows.length) return
      const gap = parseFloat(getComputedStyle(list).rowGap) || 0
      const step = rows[0].offsetHeight + gap
      const rowsHeight = rows.length * step - gap
      // Everything but the rows ("Not connected.", the link, paddings) stays the same whatever the count.
      const fixed = empty.offsetHeight - rowsHeight + (parseFloat(getComputedStyle(tree).paddingBottom) || 0)
      const n = Math.max(1, Math.floor((tree.clientHeight - fixed + gap) / step))
      setFit((prev) => (prev === n ? prev : n))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(tree)
    return () => {
      ro.disconnect()
    }
  }, [saved.length])

  return (
    <div ref={ref} className="col" style={{ marginTop: 12, alignItems: 'stretch' }}>
      {starredFirst(byUsage(byName(saved), connectionUsage())).slice(0, fit).map((c) => (
        <div key={c.id} className="sb-saved conn-row">
          <button className="btn" onClick={() => connect(c.id)} title={connectionTooltip(c)}>
            <Icon name="server" style={{ color: c.color ?? 'var(--leaf)' }} />
            <span className="ellipsis">{c.name}</span>
            {c.readOnly && <Icon name="lock" size={11} style={{ marginLeft: 'auto', opacity: 0.7 }} />}
          </button>
          <button
            className={`conn-star${c.starred ? ' on' : ''}`}
            aria-label={c.starred ? `Unstar ${c.name}` : `Star ${c.name}`}
            aria-pressed={!!c.starred}
            title={c.starred ? 'Unstar: list it with the other connections' : 'Star: list it first'}
            onClick={() => void toggleStarred(c.id)}
          >
            <Icon name="star" size={12} />
          </button>
        </div>
      ))}
      <button className="link" style={{ marginTop: 6 }} onClick={() => openConnectionManager()}>
        Open Connection Manager…
      </button>
    </div>
  )
}

/** Below the filter: how far the search through databases that are not open in the tree has got, and what it missed. */
function FilterStatus({ conns, filter }: { conns: LiveConn[]; filter: string }): ReactElement {
  const { lists, failed, pending, total } = useCollectionIndex()
  const collections = useStore((s) => s.collections)
  const failedKeys = Object.keys(failed).filter((k) => !collections[k])
  const matches = useMemo(
    () => treeRows({ conns, expanded: {}, lists: { ...lists, ...Object.fromEntries(Object.entries(collections).filter(([, v]) => v)) }, filter }).filter((r) => r.kind === 'coll' || r.kind === 'db').length,
    [conns, lists, collections, filter]
  )
  return (
    <>
      <div className="tree-filter-status" role="status">
        {pending > 0 ? `Searching ${(total - pending + 1).toLocaleString()} of ${total.toLocaleString()} databases…` : !matches ? `No collection or database matches “${filter.trim()}”` : ''}
      </div>
      {failedKeys.length > 0 && (
        <div className="tree-filter-status warn" title={failedKeys.map((k) => `${databaseLabel(k)}: ${failed[k]}`).join('\n')}>
          Not searched: {failedKeys.slice(0, 3).map(databaseLabel).join(', ')}
          {failedKeys.length > 3 ? ` and ${failedKeys.length - 3} more` : ''}.{' '}
          <button className="link" onClick={() => searchAllDatabases(true)}>
            Try again
          </button>
        </div>
      )}
    </>
  )
}

/** Which part of the sidebar a command asked for; kept outside it, because the sidebar may still be folded then. */
const useWanted = create<{ wanted: 'tree' | 'filter' | null }>(() => ({ wanted: null }))

/** Shows the sidebar if it is folded and moves the focus to the tree or its filter. */
export function focusSidebar(wanted: 'tree' | 'filter'): boolean {
  if (!Object.keys(useStore.getState().live).length) return false
  useFolds.getState().setFolded('sidebar', false)
  useWanted.setState({ wanted })
  return true
}

export function Sidebar(): ReactElement {
  const live = useStore((s) => s.live)
  const saved = useStore((s) => s.connections)
  const [filter, setFilter] = useState('')
  const shownFilter = useDeferredValue(filter)
  const searching = !!filter.trim()
  const treeRef = useRef<HTMLDivElement>(null)
  const filterRef = useRef<HTMLInputElement>(null)
  const wanted = useWanted((s) => s.wanted)
  // Starred connections first, then in the order they were opened.
  const lives = useMemo(() => {
    const starred = new Set(saved.filter((c) => c.starred).map((c) => c.id))
    const all = Object.values(live)
    return [...all.filter((l) => starred.has(l.configId)), ...all.filter((l) => !starred.has(l.configId))]
  }, [live, saved])

  // The filter also looks into databases that were never opened: their collection names are loaded now, a few at a time.
  const databases = lives.map((l) => `${l.connId}:${l.databases?.map((d) => d.name).join('/') ?? ''}`).join('\n')
  useEffect(() => {
    if (!searching) return
    searchAllDatabases()
    return stopSearch
    // Databases opened in the tree meanwhile are left out of the next round only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searching, databases])

  useEffect(() => {
    if (wanted === 'tree') treeRef.current?.focus()
    else if (wanted === 'filter') {
      filterRef.current?.focus()
      filterRef.current?.select()
    }
    if (wanted) useWanted.setState({ wanted: null })
  }, [wanted])

  const clear = (): void => {
    setFilter('')
    filterRef.current?.focus()
  }
  const onFilterKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && filter) {
      e.preventDefault()
      clear()
    } else if (e.key === 'ArrowDown' || e.key === 'Enter') {
      e.preventDefault()
      treeRef.current?.focus()
      // Straight to the first match, so Enter opens it.
      const first = treeRef.current?.querySelector<HTMLElement>('[aria-level="3"][data-tree-key]') ?? treeRef.current?.querySelector<HTMLElement>('[data-tree-key]')
      if (first?.dataset.treeKey && searching) useStore.setState({ treeSelection: first.dataset.treeKey, treeMulti: [] })
    }
  }

  return (
    <>
      <div className="tree-header">
        <span className="grow">Connections</span>
        <button className="btn ghost icon small" title="Connection Manager" aria-label="Connection Manager" onClick={() => openConnectionManager()}>
          <Icon name="plug" size={14} />
        </button>
        <button className="btn ghost icon small" title="Refresh all" aria-label="Refresh all connections" onClick={() => lives.forEach((l) => void refreshConnection(l.connId))} disabled={!lives.length}>
          <Icon name="refresh" size={14} />
        </button>
        <button
          className="btn ghost icon small"
          title={withShortcut('Fold the connections', 'app.toggleSidebar')}
          aria-label="Fold the connections"
          onClick={() => useFolds.getState().setFolded('sidebar', true)}
        >
          <Icon name="panelLeft" size={14} />
        </button>
      </div>
      {lives.length > 0 && (
        <div className="tree-filter">
          <div className="tree-filter-box">
            <input
              ref={filterRef}
              className="input small"
              placeholder="Filter collections…"
              aria-label="Filter collections in all databases"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={onFilterKey}
            />
            {filter && (
              <button className="btn ghost icon small" title="Clear the filter (Esc)" aria-label="Clear the filter" onClick={clear}>
                <Icon name="close" size={11} />
              </button>
            )}
          </div>
          {searching && <FilterStatus conns={lives} filter={shownFilter} />}
        </div>
      )}
      <ConnectionTree conns={lives} filter={shownFilter} treeRef={treeRef}>
        {lives.length === 0 && (
          <div className="tree-empty">
            <div>Not connected.</div>
            {saved.length > 0 ? (
              <QuickConnect saved={saved} />
            ) : (
              <button className="btn primary" style={{ marginTop: 12 }} onClick={() => openConnectionManager()}>
                <Icon name="plug" /> Connect…
              </button>
            )}
          </div>
        )}
      </ConnectionTree>
    </>
  )
}
