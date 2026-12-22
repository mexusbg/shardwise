import { useMemo, useState } from 'react'
import type { KeyboardEvent, MouseEvent, ReactElement } from 'react'
import { connectionHostLabel, connectionTooltip, newConnectionConfig, oneLine } from '@shared/connection'
import type { ConnectionConfig } from '@shared/connection'
import { api } from '../../lib/api'
import { connect, errorText, reloadConnections, toast, toggleStarred, useStore } from '../../state/store'
import { showMenu } from '../ContextMenu'
import { Icon } from '../Icon'
import { confirmDialog, Modal, openModal } from '../Modal'
import { editConnection } from './ConnectionEditor'
import { byName, byUsage } from '@shared/connectionUsage'
import { connectionSort, connectionUsage, setConnectionSort } from '../../lib/connectionUsage'
import type { ConnectionSort } from '../../lib/connectionUsage'
import { openExportConnections, openImportConnections } from './ConnectionTransfer'
import { shareItem } from '../history/sharing'

interface Group {
  folder: string
  items: ConnectionConfig[]
  starred?: boolean
}

function Manager({ close }: { close: () => void }): ReactElement {
  const connections = useStore((s) => s.connections)
  const live = useStore((s) => s.live)
  const [selected, setSelected] = useState<string | null>(connections[0]?.id ?? null)
  const [filter, setFilter] = useState('')
  const [sort, setSort] = useState<ConnectionSort>(connectionSort)

  const groups = useMemo(() => {
    const f = filter.toLowerCase()
    const matching = connections.filter((c) => !f || c.name.toLowerCase().includes(f) || connectionHostLabel(c).toLowerCase().includes(f) || !!c.comment?.toLowerCase().includes(f))
    const sorted = byName(matching)
    const list = sort === 'usage' ? byUsage(sorted, connectionUsage()) : sorted
    const map = new Map<string, ConnectionConfig[]>()
    for (const c of list) {
      if (c.starred) continue
      const k = c.folder ?? ''
      map.set(k, [...(map.get(k) ?? []), c])
    }
    const groups: Group[] = [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([folder, items]) => ({ folder, items }))
    // Starred connections come first, in a group of their own (their folder is shown next to the name).
    const starred = list.filter((c) => c.starred)
    return starred.length ? [{ folder: '', items: starred, starred: true }, ...groups] : groups
  }, [connections, filter, sort])

  // Buttons and keys only ever act on a connection that is listed.
  const shown = groups.flatMap((g) => g.items)
  const sel = shown.find((c) => c.id === selected) ?? shown[0]
  const rowId = (c: ConnectionConfig): string => `cm-${c.id}`
  const pick = (c: ConnectionConfig | undefined): void => {
    if (!c) return
    setSelected(c.id)
    requestAnimationFrame(() => document.getElementById(rowId(c))?.scrollIntoView({ block: 'nearest' }))
  }
  /** Arrow keys, Home, End and Enter, in the list and in the filter field above it. */
  const onKeyDown = (e: KeyboardEvent, inFilter = false): void => {
    if (e.ctrlKey || e.metaKey || e.altKey || !sel || (e.target !== e.currentTarget && !inFilter)) return
    const at = shown.indexOf(sel)
    if (e.key === 'ArrowDown') pick(shown[Math.min(shown.length - 1, at + 1)])
    else if (e.key === 'ArrowUp') pick(shown[Math.max(0, at - 1)])
    else if (e.key === 'Enter') void doConnect(sel.id)
    else if (inFilter) return
    else if (e.key === 'Home') pick(shown[0])
    else if (e.key === 'End') pick(shown[shown.length - 1])
    else if (e.key === 'F2') void edit(sel)
    else if (e.key === 'Delete') void remove(sel)
    else return
    e.preventDefault()
  }

  const doConnect = async (id: string): Promise<void> => {
    close()
    await connect(id)
  }

  /** "Save & connect" in the editor. */
  const saveAndConnect = async (c: ConnectionConfig): Promise<void> => {
    await reloadConnections()
    await doConnect(c.id)
  }

  const create = async (): Promise<void> => {
    const c = await editConnection(newConnectionConfig(), (n) => void saveAndConnect(n))
    if (c) {
      await reloadConnections()
      setSelected(c.id)
    }
  }

  const edit = async (c: ConnectionConfig): Promise<void> => {
    const isLive = Object.values(live).some((l) => l.configId === c.id && !l.member)
    if (await editConnection(c, isLive ? undefined : (n) => void saveAndConnect(n))) await reloadConnections()
  }

  const clone = async (c: ConnectionConfig): Promise<void> => {
    try {
      const copy = await api.saveConnection({ ...structuredClone(c), id: '', name: `${c.name} (copy)` })
      await reloadConnections()
      setSelected(copy.id)
    } catch (e) {
      toast(errorText(e), 'error')
    }
  }

  const remove = async (c: ConnectionConfig): Promise<void> => {
    if (!(await confirmDialog({ title: 'Delete connection', message: <>Delete the saved connection <b>{c.name}</b>?</>, confirmLabel: 'Delete', danger: true }))) return
    await api.deleteConnection(c.id)
    await reloadConnections()
    setSelected(null)
  }

  const copyUri = async (c: ConnectionConfig): Promise<void> => {
    await api.copyText(await api.buildUri(c, false), 'app')
    toast('Connection string copied (without password)', 'success')
  }

  const menu = (e: MouseEvent, c: ConnectionConfig): void => {
    setSelected(c.id)
    showMenu(e, [
      { label: 'Connect', icon: 'plug', onClick: () => void doConnect(c.id) },
      { separator: true },
      { label: 'Edit…', icon: 'edit', shortcut: 'F2', onClick: () => void edit(c) },
      { label: 'Clone', icon: 'duplicate', onClick: () => void clone(c) },
      { label: 'Copy URI', icon: 'link', onClick: () => void copyUri(c) },
      { label: 'Share…', icon: 'export', onClick: () => void shareItem({ kind: 'connection', configId: c.id }) },
      { label: c.starred ? 'Unstar' : 'Star', icon: 'star', onClick: () => void toggleStarred(c.id) },
      { separator: true },
      { label: 'Delete…', icon: 'trash', danger: true, shortcut: 'Del', onClick: () => void remove(c) }
    ])
  }

  return (
    <Modal
      title="Connection Manager"
      icon="server"
      kind="connection-manager"
      onClose={close}
      width={760}
      footer={
        <>
          <button className="btn" onClick={create}>
            <Icon name="plus" /> New connection
          </button>
          <button className="btn" onClick={() => openImportConnections()} title="Import connections from Shardwise, Studio 3T, Compass, Robo 3T or a URI list">
            <Icon name="import" /> Import…
          </button>
          <button className="btn" onClick={() => openExportConnections(sel ? [sel.id] : [])} disabled={!connections.length}>
            <Icon name="export" /> Export…
          </button>
          <span className="spacer" />
          <button className="btn" onClick={close}>
            Close
          </button>
          <button className="btn primary" disabled={!sel} onClick={() => sel && doConnect(sel.id)}>
            <Icon name="plug" /> Connect
          </button>
        </>
      }
    >
      <div className="row" style={{ marginBottom: 10 }}>
        <input className="input grow" placeholder="Filter connections…" aria-label="Filter connections" value={filter} onChange={(e) => setFilter(e.target.value)} onKeyDown={(e) => onKeyDown(e, true)} />
        <div className="segmented" role="group" aria-label="Order" title="Order of the connections (within each folder)">
          {(
            [
              ['name', 'A–Z'],
              ['usage', 'Most used']
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              className={sort === k ? 'on' : ''}
              aria-pressed={sort === k}
              onClick={() => {
                setSort(k)
                setConnectionSort(k)
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <button className="btn" disabled={!sel} onClick={() => sel && edit(sel)}>
          <Icon name="edit" /> Edit
        </button>
        <button className="btn" disabled={!sel} onClick={() => sel && clone(sel)}>
          <Icon name="duplicate" /> Clone
        </button>
        <button className="btn" disabled={!sel} onClick={() => sel && copyUri(sel)}>
          <Icon name="link" /> Copy URI
        </button>
        <button className="btn danger" disabled={!sel} onClick={() => sel && remove(sel)}>
          <Icon name="trash" /> Delete
        </button>
      </div>
      <div
        className="list conn-list"
        style={{ height: 'min(360px, calc(100vh - 260px))' }}
        role="listbox"
        aria-label="Saved connections. Enter connects, F2 edits, Delete deletes."
        tabIndex={connections.length ? 0 : -1}
        aria-activedescendant={sel ? rowId(sel) : undefined}
        onKeyDown={(e) => onKeyDown(e)}
      >
        {connections.length === 0 && (
          <div className="tree-empty">
            No saved connections yet.
            <br />
            <button className="btn primary" style={{ marginTop: 10 }} onClick={create}>
              <Icon name="plus" /> New connection
            </button>
          </div>
        )}
        {connections.length > 0 && !shown.length && <div className="tree-empty">No connection matches “{filter}”.</div>}
        {groups.map((g) => (
          <div role="group" aria-label={g.starred ? 'Starred' : g.folder || 'Connections'} key={g.starred ? ' starred' : g.folder}>
            {(g.folder || g.starred || groups[0].starred) && (
              <div className="list-row" style={{ background: 'var(--bg-2)', fontWeight: 600 }}>
                <Icon name={g.starred ? 'star' : g.folder ? 'folder' : 'server'} /> {g.starred ? 'Starred' : g.folder || 'Connections'}
              </div>
            )}
            {g.items.map((c) => {
              const isLive = Object.values(live).some((l) => l.configId === c.id && !l.member)
              return (
                <div
                  key={c.id}
                  id={rowId(c)}
                  role="option"
                  aria-selected={sel?.id === c.id}
                  className={`list-row conn-row ${sel?.id === c.id ? 'selected' : ''}`}
                  onContextMenu={(e) => menu(e, c)}
                  onClick={() => setSelected(c.id)}
                  onDoubleClick={() => doConnect(c.id)}
                  title={connectionTooltip(c)}
                  style={{ paddingLeft: g.folder || g.starred || groups[0].starred ? 26 : 10 }}
                >
                  <button
                    className={`conn-star ${c.starred ? 'on' : ''}`}
                    tabIndex={-1}
                    title={c.starred ? 'Unstar: list it with the other connections' : 'Star: list it first'}
                    aria-label={c.starred ? `Unstar ${c.name}` : `Star ${c.name}`}
                    aria-pressed={!!c.starred}
                    onClick={(e) => {
                      e.stopPropagation()
                      void toggleStarred(c.id)
                    }}
                    onDoubleClick={(e) => e.stopPropagation()}
                  >
                    <Icon name="star" size={13} />
                  </button>
                  <span style={{ width: 8, height: 8, borderRadius: '50%', background: c.color ?? 'transparent', border: c.color ? 0 : '1px solid var(--border-strong)' }} />
                  <Icon name="server" />
                  <b className="ellipsis" style={{ minWidth: 120 }}>
                    {c.name}
                  </b>
                  {g.starred && c.folder && (
                    <span className="faint" style={{ flex: 'none' }}>
                      <Icon name="folder" size={12} /> {c.folder}
                    </span>
                  )}
                  {/* The comment, when there is one, replaces the address (which stays in the tooltip). */}
                  {c.comment?.trim() ? <span className="muted ellipsis grow conn-comment-text">{oneLine(c.comment)}</span> : <span className="muted mono ellipsis grow">{connectionHostLabel(c)}</span>}
                  {c.readOnly && (
                    <span className="badge" style={{ color: 'var(--warn)', background: 'var(--warn-soft)' }} title="Read-only connection: changes are blocked">
                      Read-only
                    </span>
                  )}
                  {c.ssh.enabled && <span className="badge">SSH</span>}
                  {c.tls.enabled && <span className="badge">TLS</span>}
                  {c.auth.mechanism !== 'none' && <span className="badge">{c.auth.username ?? c.auth.mechanism}</span>}
                  {c.exposeToMcp && (
                    <span className="badge" style={{ color: 'var(--accent-2)', background: 'var(--accent-soft)' }} title="Exposed to MCP clients">
                      MCP
                    </span>
                  )}
                  {isLive && <span className="badge" style={{ color: 'var(--ok)' }}>connected</span>}
                </div>
              )
            })}
          </div>
        ))}
      </div>
    </Modal>
  )
}

export function openConnectionManager(): Promise<void> {
  return openModal<void>((close) => <Manager close={() => close()} />)
}
