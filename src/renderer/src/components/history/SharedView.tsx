import { useCallback, useEffect, useMemo, useState } from 'react'
import type { KeyboardEvent, ReactElement } from 'react'
import type { SavedQueryEntry } from '@shared/api'
import type { SharedItem, SharedKind, SharedListing } from '@shared/sharedApi'
import { api } from '../../lib/api'
import { errorText, openPlaygroundTab, reloadConnections, saveSettings, toast, useStore } from '../../state/store'
import type { ToolTab } from '../../state/store'
import { CodeEditor } from '../CodeEditor'
import { ConnectionRoute } from '../connections/confirmShared'
import { Icon } from '../Icon'
import { confirmDialog } from '../Modal'
import { copyText, fullTime, openFindInNewTab, openInAggregation, relativeTime, saveAsNew, shellText } from './historyActions'
import { chooseSharedFolder } from './sharing'

const POLL_MS = 5000
const LS_SEEN = 'shardwise.shared.seen'
const KINDS: Record<SharedKind, { label: string; icon: string }> = {
  query: { label: 'Query', icon: 'star' },
  script: { label: 'Script', icon: 'code' },
  connection: { label: 'Connection', icon: 'server' }
}

type Seen = Record<string, string>

function loadSeen(folder: string): Seen | null {
  try {
    const v = JSON.parse(localStorage.getItem(LS_SEEN) ?? 'null') as { folder: string; seen: Seen } | null
    return v?.folder === folder && v.seen ? v.seen : null
  } catch {
    return null
  }
}
function storeSeen(folder: string, seen: Seen): void {
  try {
    localStorage.setItem(LS_SEEN, JSON.stringify({ folder, seen }))
  } catch {
    // storage unavailable
  }
}

/** A shared query in the shape the library opens and saves; it has no connection of its own. */
const asEntry = (i: SharedItem): SavedQueryEntry => ({ id: i.path, name: i.name, folder: i.group, ...i.query!, createdAt: i.modifiedAt, updatedAt: i.modifiedAt })

export function SharedList({ items, seen, current, onSelect }: { items: SharedItem[]; seen: Seen; current: string | null; onSelect: (i: SharedItem) => void }): ReactElement {
  return (
    <table className="qm-table">
      <thead>
        <tr>
          <th className="qm-name">Name</th>
          <th className="qm-conn">Kind</th>
          <th className="qm-conn">Folder</th>
          <th className="qm-ns">For</th>
          <th className="qm-num">Changed</th>
        </tr>
      </thead>
      <tbody>
        {items.map((i) => (
          <tr key={i.path} data-id={i.path} className={i.path === current ? 'current' : ''} onClick={() => onSelect(i)}>
            <td className="qm-name">
              <div className="ellipsis" title={i.path}>
                <Icon name={KINDS[i.kind].icon} size={12} /> {i.name}
                {seen[i.path] !== i.rev && <span className="qm-new">{seen[i.path] ? 'changed' : 'new'}</span>}
              </div>
            </td>
            <td className="qm-conn">{KINDS[i.kind].label}</td>
            <td className="qm-conn ellipsis">{i.group ?? <span className="faint">None</span>}</td>
            <td className="qm-ns ellipsis">{i.query ? `${i.query.db}.${i.query.coll}` : i.connection ? (i.connection.mode === 'srv' ? i.connection.srvHost : i.connection.hosts.map((h) => h.host).join(', ')) : ''}</td>
            <td className="qm-num faint" title={fullTime(i.modifiedAt)}>
              {relativeTime(i.modifiedAt)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** Third section of the query library: what a team keeps in a folder. Read again every few seconds while it is visible. */
export function SharedView({ tab, active }: { tab: ToolTab; active: boolean }): ReactElement {
  const folder = useStore((s) => s.settings.sharedFolder)
  const live = useStore((s) => !!s.live[tab.connId])
  const [list, setList] = useState<SharedListing | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [text, setText] = useState('')
  const [kind, setKind] = useState<'' | SharedKind>('')
  const [current, setCurrent] = useState<string | null>(null)
  const [seen, setSeen] = useState<Seen>({})

  const load = useCallback(async (): Promise<void> => {
    try {
      const l = await api.sharedList()
      setList(l)
      setError(null)
      // The first look at a folder: everything counts as seen, or all of it would be marked.
      const known = loadSeen(l.folder)
      if (!known && l.folder && !l.error) storeSeen(l.folder, Object.fromEntries(l.items.map((i) => [i.path, i.rev])))
      setSeen(loadSeen(l.folder) ?? {})
    } catch (e) {
      setError(errorText(e))
    }
  }, [])

  useEffect(() => {
    if (!active) return
    let stop = false
    let timer: ReturnType<typeof setTimeout>
    // The next read starts after the last one ended: a slow network drive is not asked twice at once.
    const round = (): void => void load().finally(() => void (!stop && (timer = setTimeout(round, POLL_MS))))
    round()
    return () => {
      stop = true
      clearTimeout(timer)
    }
  }, [active, load, folder])

  const items = useMemo(() => {
    const t = text.trim().toLowerCase()
    return (list?.items ?? []).filter((i) => {
      if (kind && i.kind !== kind) return false
      const p = i.query?.payload
      const hay = [i.name, i.group, i.query?.db, i.query?.coll, i.script?.code, p?.kind === 'find' ? p.query : p?.pipeline]
      return !t || hay.some((h) => h?.toLowerCase().includes(t))
    })
  }, [list, text, kind])
  const item = items.find((i) => i.path === current) ?? null

  const markSeen = (all: SharedItem[]): void => {
    const next = { ...seen, ...Object.fromEntries(all.map((i) => [i.path, i.rev])) }
    setSeen(next)
    if (list) storeSeen(list.folder, next)
  }
  const select = (i: SharedItem): void => {
    setCurrent(i.path)
    markSeen([i])
  }
  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const at = items.findIndex((i) => i.path === current)
    const next = items[Math.max(0, Math.min(items.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))]
    if (next) select(next)
  }

  const act = async (fn: () => Promise<unknown>): Promise<void> => {
    try {
      await fn()
    } catch (e) {
      toast(errorText(e), 'error')
    }
    await load()
  }
  const addConnection = (i: SharedItem): Promise<void> =>
    act(async () => {
      await api.sharedAddConnection(i.path, i.rev)
      await reloadConnections()
      toast(`Added “${i.name}” to your connections. Its servers are shown again before the first connect.`, 'success')
    })
  const remove = (i: SharedItem): Promise<void> =>
    act(async () => {
      const ok = await confirmDialog({
        title: 'Delete From the Shared Folder',
        message: (
          <>
            Delete <b>{i.name}</b> ({i.path}) for everyone who uses this folder? What others already took from it stays with them.
          </>
        ),
        confirmLabel: 'Delete',
        danger: true
      })
      if (!ok) return
      if (await api.sharedDelete(i.path, i.rev)) toast('Deleted from the shared folder', 'success')
      else toast('Not deleted: somebody changed it meanwhile. Look at the new version first.', 'error')
    })
  const stop = async (): Promise<void> => {
    if (await confirmDialog({ title: 'Stop Using the Shared Folder', message: 'Shardwise no longer reads this folder. The files in it stay as they are.', confirmLabel: 'Stop using it' })) await act(() => saveSettings({ sharedFolder: '' }))
  }

  if (!folder) {
    return (
      <div className="qm-body">
        <div className="qm-list">
          <div className="qm-empty">
            <Icon name="folder" size={34} />
            <h3>Share with your team</h3>
            <p className="muted">
              Choose a folder everyone can reach: a network drive, a synced folder or a git working copy. Queries, scripts and connections you share are kept there as readable files. Passwords and keys are never
              written.
            </p>
            <button className="btn primary" style={{ marginTop: 10 }} onClick={() => void chooseSharedFolder()}>
              <Icon name="folder" size={13} /> Choose folder…
            </button>
          </div>
        </div>
      </div>
    )
  }
  const q = item?.query
  const failure = error ?? list?.error
  return (
    <>
      <div className="qm-filters">
        <span className="ellipsis mono qm-shared-path" title={folder}>
          {folder}
        </span>
        <button className="btn small" onClick={() => void chooseSharedFolder()}>
          Change…
        </button>
        <button className="btn ghost small" onClick={() => void stop()}>
          Stop using it
        </button>
        <span className="spacer" />
        <select className="select small" aria-label="Kind" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
          <option value="">Everything</option>
          <option value="query">Queries</option>
          <option value="script">Scripts</option>
          <option value="connection">Connections</option>
        </select>
        <input className="input small" aria-label="Search the shared folder" placeholder="Search…" value={text} onChange={(e) => setText(e.target.value)} />
        <button className="btn ghost small" disabled={!list?.items.some((i) => seen[i.path] !== i.rev)} onClick={() => markSeen(list?.items ?? [])}>
          Mark all as seen
        </button>
      </div>
      <div className="qm-body">
        <div className="qm-listwrap">
          <div className="qm-list" tabIndex={0} aria-label="Shared items" onKeyDown={onKey}>
            {failure && <div className="notice error qm-msg selectable">{failure}</div>}
            {!!list?.problems.length && (
              <details className="notice qm-msg">
                <summary>
                  {list.problems.length === 1 ? '1 file needs attention' : `${list.problems.length} files need attention`}
                </summary>
                <ul className="qm-problems selectable">
                  {list.problems.map((p) => (
                    <li key={`${p.path}${p.message}`}>
                      {p.path && <span className="mono">{p.path}: </span>}
                      {p.message}
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {!list && !failure && <div className="qm-msg faint">Loading…</div>}
            {list && !failure && !items.length && (
              <div className="qm-empty">
                <Icon name="folder" size={34} />
                <h3>{list.items.length ? 'Nothing matches the search' : 'Nothing is shared yet'}</h3>
                {!list.items.length && <p className="muted">Use “Share…” on a saved query, in a playground, or in the menu of a connection.</p>}
              </div>
            )}
            {items.length > 0 && <SharedList items={items} seen={seen} current={current} onSelect={select} />}
          </div>
        </div>
        <div className="qm-detail">
          {!item ? (
            <div className="qm-detail-empty faint">
              <Icon name="code" size={28} />
              <div>Select an item to see all of it.</div>
            </div>
          ) : (
            <>
              <div className="qm-detail-head">
                <Icon name={KINDS[item.kind].icon} size={15} />
                <span className="qm-detail-title ellipsis selectable">{item.name}</span>
              </div>
              <dl className="qm-meta selectable">
                <dt>File</dt>
                <dd className="ellipsis mono" title={item.path}>
                  {item.path}
                </dd>
                <dt>Changed</dt>
                <dd>{fullTime(item.modifiedAt)}</dd>
              </dl>
              {item.connection ? (
                <div className="qm-msg">
                  <div>Connects to</div>
                  <ConnectionRoute config={item.connection} />
                </div>
              ) : (
                <div className="qm-code">
                  <CodeEditor value={q ? shellText(q.db, q.coll, q.payload) : item.script!.code} readOnly full className="qm-editor" />
                </div>
              )}
              <div className="qm-actions">
                {q && (
                  <button className="btn primary small" disabled={!live} onClick={() => void act(() => (q.payload.kind === 'find' ? openFindInNewTab : openInAggregation)(asEntry(item), tab.connId))}>
                    <Icon name={q.payload.kind === 'find' ? 'play' : 'aggregate'} size={12} /> {q.payload.kind === 'find' ? 'Open and run' : 'Open in Pipeline Editor'}
                  </button>
                )}
                {q && (
                  <button className="btn small" onClick={() => void act(() => saveAsNew(q, item.name))}>
                    <Icon name="star" size={12} /> Save to mine…
                  </button>
                )}
                {item.script && (
                  <button
                    className="btn primary small"
                    disabled={!live}
                    title="Opens the script; it runs only when you press Run"
                    onClick={() => openPlaygroundTab(tab.connId, tab.db, { code: item.script!.code, language: item.script!.language, title: item.name, dirty: true })}
                  >
                    <Icon name="code" size={12} /> Open in Playground
                  </button>
                )}
                {item.connection && (
                  <button className="btn primary small" onClick={() => void addConnection(item)}>
                    <Icon name="plus" size={12} /> Add to my connections
                  </button>
                )}
                {!item.connection && (
                  <button className="btn small" onClick={() => void copyText(q ? shellText(q.db, q.coll, q.payload) : item.script!.code)}>
                    <Icon name="copy" size={12} /> Copy
                  </button>
                )}
                <span className="spacer" />
                <button className="btn ghost icon small danger" title="Delete from the shared folder…" aria-label="Delete from the shared folder" onClick={() => void remove(item)}>
                  <Icon name="trash" size={13} />
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </>
  )
}
