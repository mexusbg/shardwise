import { useEffect, useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import type { HistoryEntry } from '@shared/api'
import { newConnectionConfig } from '@shared/connection'
import type { RecentCollection } from '@shared/recents'
import { api } from '../../lib/api'
import { shortcutLabel, useShortcut } from '../../lib/commands'
import { openInBrowser, README_URL } from '../../lib/help'
import { recentCollections } from '../../lib/recents'
import { restoreSession } from '../../lib/session'
import { connect, liveOf, openCollectionTab, reloadConnections, useStore } from '../../state/store'
import { reopenClosedTabs } from '../../state/tabs'
import { editConnection } from '../connections/ConnectionEditor'
import { openConnectionManager } from '../connections/ConnectionManager'
import { openImportConnections } from '../connections/ConnectionTransfer'
import { openFindInNewTab, openInAggregation, payloadWithoutValues, previewOf, relativeTime } from '../history/historyActions'
import { Icon } from '../Icon'
import { openQuickOpen } from '../QuickOpen'
import { openTool } from '../tools/collectionTools'

const RECENT_SHOWN = 6

function RestoreCard(): ReactElement | null {
  const pending = useStore((s) => s.pendingSession)
  const connections = useStore((s) => s.connections)
  const [busy, setBusy] = useState(false)
  if (!pending) return null
  const names = [...new Set(pending.tabs.map((t) => connections.find((c) => c.id === t.configId)?.name).filter(Boolean))]
  return (
    <div className="restore-card">
      <Icon name="history" size={16} />
      <div className="grow">
        <b>
          Restore your last session? {pending.tabs.length} tab{pending.tabs.length === 1 ? '' : 's'}
        </b>
        <div className="faint">{names.length ? `on ${names.join(', ')}` : 'connections no longer saved'}</div>
      </div>
      <button className="btn" onClick={() => useStore.setState({ pendingSession: null })}>
        Dismiss
      </button>
      <button
        className="btn primary"
        disabled={busy || !names.length}
        onClick={async () => {
          setBusy(true)
          await restoreSession(pending)
          setBusy(false)
        }}
      >
        {busy ? 'Reconnecting…' : 'Restore'}
      </button>
    </div>
  )
}

async function newConnection(): Promise<void> {
  if (await editConnection(newConnectionConfig(), (c) => void reloadConnections().then(() => connect(c.id)))) await reloadConnections()
}

async function openRecent(r: RecentCollection): Promise<void> {
  const connId = liveOf(r.configId)?.connId ?? (await connect(r.configId))
  if (connId) openCollectionTab(connId, r.db, r.coll, !!r.view)
}

/** A step to take next: what it does, and its shortcut. */
function Step({ icon, label, shortcut, onClick, primary }: { icon: string; label: string; shortcut?: string; onClick: () => void; primary?: boolean }): ReactElement {
  return (
    <button className={`btn start-step ${primary ? 'primary' : ''}`} onClick={onClick}>
      <Icon name={icon} size={15} />
      <span className="grow">{label}</span>
      {shortcut && <kbd>{shortcut}</kbd>}
    </button>
  )
}

/** Recent queries of saved connections, each query once. */
function useRecentQueries(known: Set<string>): HistoryEntry[] {
  const [list, setList] = useState<HistoryEntry[]>([])
  useEffect(() => {
    let gone = false
    api.listHistory({ limit: 60 }).then(
      (l) => !gone && setList(l),
      () => {}
    )
    return () => {
      gone = true
    }
  }, [])
  return useMemo(() => {
    const seen = new Set<string>()
    return list
      .filter((e) => {
        const key = `${e.configId}/${e.db}/${e.coll}/${previewOf(e.payload)}`
        // "{}" says nothing the collection list does not say already.
        if (!known.has(e.configId) || seen.has(key) || previewOf(e.payload) === '{}') return false
        seen.add(key)
        return true
      })
      .slice(0, RECENT_SHOWN)
  }, [list, known])
}

/** Shown while no tab is open: what to do next, depending on what there is already. */
export function Welcome(): ReactElement {
  const live = useStore((s) => s.live)
  const connections = useStore((s) => s.connections)
  const canReopen = useStore((s) => s.closedTabs.length > 0)
  useShortcut('app.quickOpen')
  const connected = Object.keys(live).length > 0
  const known = useMemo(() => new Set(connections.map((c) => c.id)), [connections])
  const recents = useMemo(() => recentCollections().filter((r) => known.has(r.configId)).slice(0, RECENT_SHOWN), [known])
  const queries = useRecentQueries(known)
  const name = (configId: string): string => connections.find((c) => c.id === configId)?.name ?? ''
  const preview = (e: HistoryEntry): string => previewOf(connections.find((c) => c.id === e.configId)?.sensitive ? payloadWithoutValues(e.payload) : e.payload)
  const color = (configId: string): string => connections.find((c) => c.id === configId)?.color ?? 'var(--leaf)'

  return (
    <div className="welcome">
      <div className="welcome-card">
        <Icon name="leaf" size={40} style={{ color: 'var(--leaf)' }} />
        <h1>Shardwise</h1>
        <p>
          {connected
            ? 'Double-click a collection in the tree to open it, or start here.'
            : connections.length
              ? 'Connect to one of your servers to browse its data.'
              : 'Add your first MongoDB server. You need its address, or a connection string that starts with mongodb:// or mongodb+srv://.'}
        </p>
        <RestoreCard />
        <div className="start-steps">
          {connected ? (
            <>
              <Step primary icon="search" label="Go to a collection…" shortcut={shortcutLabel('app.quickOpen')} onClick={openQuickOpen} />
              <Step icon="terminal" label="New shell" shortcut={shortcutLabel('app.openShell')} onClick={() => openTool('shell')} />
              <Step icon="code" label="New playground script" shortcut={shortcutLabel('app.openPlayground')} onClick={() => openTool('playground')} />
              {canReopen && <Step icon="history" label="Reopen closed tab" shortcut={shortcutLabel('tab.reopenClosed')} onClick={() => void reopenClosedTabs()} />}
              <Step icon="plug" label="Connect to another server…" shortcut={shortcutLabel('app.connectionManager')} onClick={() => void openConnectionManager()} />
            </>
          ) : connections.length ? (
            <>
              <Step primary icon="plug" label="Connect…" shortcut={shortcutLabel('app.connectionManager')} onClick={() => void openConnectionManager()} />
              <Step icon="plus" label="New connection…" shortcut={shortcutLabel('app.newConnection')} onClick={() => void newConnection()} />
            </>
          ) : (
            <>
              <Step primary icon="plus" label="New connection…" shortcut={shortcutLabel('app.newConnection')} onClick={() => void newConnection()} />
              <Step icon="import" label="Import connections…" onClick={() => void openImportConnections()} />
              <Step icon="link" label="Read how it works" onClick={() => openInBrowser(README_URL)} />
            </>
          )}
        </div>
        {(recents.length > 0 || queries.length > 0) && (
          <div className="start-recents">
            {recents.length > 0 && (
              <section aria-label="Recent collections">
                <h2>Recent collections</h2>
                {recents.map((r) => (
                  <button key={`${r.configId}/${r.db}/${r.coll}`} className="start-recent" onClick={() => void openRecent(r)} title={`${name(r.configId)} › ${r.db}.${r.coll}`}>
                    <span className="conn-dot" style={{ background: color(r.configId) }} />
                    <Icon name={r.view ? 'view' : 'collection'} size={13} />
                    <span className="ellipsis">{r.coll}</span>
                    <span className="start-where ellipsis">
                      {r.db} · {name(r.configId)}
                    </span>
                  </button>
                ))}
              </section>
            )}
            {queries.length > 0 && (
              <section aria-label="Recent queries">
                <h2>Recent queries</h2>
                {queries.map((e) => (
                  <button
                    key={e.id}
                    className="start-recent"
                    onClick={() => void (e.payload.kind === 'find' ? openFindInNewTab(e) : openInAggregation(e))}
                    title={`${preview(e)}\n${name(e.configId)} › ${e.db}.${e.coll}, ${relativeTime(e.at)}`}
                  >
                    <span className="conn-dot" style={{ background: color(e.configId) }} />
                    <span className="mono ellipsis">{preview(e)}</span>
                    <span className="start-where ellipsis">{e.coll}</span>
                  </button>
                ))}
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
