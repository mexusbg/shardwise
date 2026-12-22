import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { rankCollections } from '@shared/quickOpen'
import type { QuickOpenItem } from '@shared/quickOpen'
import { databaseLabel, searchAllDatabases, stopSearch, useCollectionIndex } from '../state/collectionIndex'
import { collKey, dbKey, openCollectionTab, useStore } from '../state/store'
import { Icon } from './Icon'
import { Modal, openModal } from './Modal'

const SHOWN = 100

/** Ctrl+P: find a collection or view of any open connection by name; Enter opens the highlighted one. */
export function openQuickOpen(): void {
  void openModal<void>((close) => <QuickOpen onDone={() => close()} />)
}

function QuickOpen({ onDone }: { onDone: () => void }): ReactElement {
  const live = useStore((s) => s.live)
  const known = useStore((s) => s.collections)
  // Databases never expanded in the tree: listed here only (no counts, no tree change).
  const { lists: fetched, failed, pending } = useCollectionIndex()
  const id = useId()
  const [q, setQ] = useState('')
  const [hi, setHi] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    searchAllDatabases()
    return stopSearch
  }, [live])

  const items = useMemo(() => {
    const out: QuickOpenItem[] = []
    for (const l of Object.values(live))
      for (const d of l.databases ?? []) {
        const k = dbKey(l.connId, d.name)
        for (const c of known[k] ?? fetched[k] ?? []) out.push({ connId: l.connId, connName: l.name, db: d.name, coll: c.name, view: c.type === 'view' })
      }
    return out
  }, [live, known, fetched])
  const matches = useMemo(() => rankCollections(items, q), [items, q])
  const shown = matches.slice(0, SHOWN)
  const multiConn = Object.keys(live).length > 1
  const loading = pending > 0 || Object.values(live).some((l) => l.loading)
  const failedKeys = Object.keys(failed).filter((k) => !known[k])

  useEffect(() => {
    setHi(0)
  }, [q])
  useEffect(() => {
    listRef.current?.children[hi]?.scrollIntoView({ block: 'nearest' })
  }, [hi])

  const open = (it: QuickOpenItem | undefined): void => {
    if (!it) return
    onDone()
    openCollectionTab(it.connId, it.db, it.coll, it.view)
    useStore.setState({ treeSelection: collKey(it.connId, it.db, it.coll) })
  }

  return (
    <Modal title="Go to collection" icon="search" onClose={onDone} width={600}>
      <input
        className="input"
        autoFocus
        style={{ width: '100%' }}
        placeholder="Collection name, or database.collection"
        role="combobox"
        aria-label="Collection name, or database.collection"
        aria-expanded={shown.length > 0}
        aria-controls={id}
        aria-activedescendant={shown.length ? `${id}-${hi}` : undefined}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            const n = shown.length
            if (n) setHi((h) => (h + (e.key === 'ArrowDown' ? 1 : n - 1)) % n)
          } else if (e.key === 'Enter') {
            e.preventDefault()
            open(shown[hi])
          }
        }}
      />
      <div className="qo-list" ref={listRef} role="listbox" id={id} aria-label="Collections">
        {shown.map((it, i) => (
          <div
            key={`${it.connId}/${it.db}/${it.coll}`}
            role="option"
            id={`${id}-${i}`}
            aria-selected={i === hi}
            className={`qo-row${i === hi ? ' active' : ''}`}
            onMouseMove={() => setHi(i)}
            onClick={() => open(it)}
          >
            <Icon name={it.view ? 'view' : 'collection'} size={13} />
            <span className="qo-name ellipsis">{it.coll}</span>
            <span className="qo-where faint ellipsis">
              {it.db}
              {multiConn ? ` · ${it.connName}` : ''}
            </span>
          </div>
        ))}
        {!shown.length && (
          <div className="faint qo-empty">{!Object.keys(live).length ? 'Connect to a server to search its collections' : loading ? 'Loading…' : items.length ? 'No matching collections' : 'No collections on the connected servers'}</div>
        )}
      </div>
      <div className="faint qo-more" role="status">
        {!loading || !shown.length ? '' : pending ? `Loading the collections of ${pending.toLocaleString()} more database${pending === 1 ? '' : 's'}…` : 'Loading…'}
      </div>
      {failedKeys.length > 0 && (
        <div className="qo-more error-text" title={failedKeys.map((k) => `${databaseLabel(k)}: ${failed[k]}`).join('\n')}>
          Could not list: {failedKeys.slice(0, 4).map(databaseLabel).join(', ')}
          {failedKeys.length > 4 ? ` and ${failedKeys.length - 4} more` : ''}.{' '}
          <button className="link" onClick={() => searchAllDatabases(true)}>
            Try again
          </button>
        </div>
      )}
      {matches.length > SHOWN && <div className="faint qo-more">{(matches.length - SHOWN).toLocaleString()} more — keep typing to narrow down</div>}
    </Modal>
  )
}
