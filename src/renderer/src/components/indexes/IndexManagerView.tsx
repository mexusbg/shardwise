import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, ReactElement } from 'react'
import type { Doc, IndexDetail } from '@shared/api'
import { hideValues } from '@shared/sensitive'
import type { DataOrigin } from '@shared/sensitive'
import { usageSource, usageVerdict, YOUNG_DAYS } from '@shared/indexAdvice'
import type { IndexUsageReport, UsageVerdict } from '@shared/indexAdvice'
import type { SavedIndex } from '@shared/indexEdit'
import { humanBytes, isSpecialKey, keyLabel, logicalKeys, shellLiteral, specCommand } from '@shared/indexForm'
import { api } from '../../lib/api'
import { errorText, guardWrite, toast, useStore } from '../../state/store'
import type { ToolTab } from '../../state/store'
import { showMenu } from '../ContextMenu'
import type { MenuItem } from '../ContextMenu'
import { Icon } from '../Icon'
import { confirmDialog } from '../Modal'
import { Message, TargetFacts } from '../objects/parts'
import { openCopyIndexesDialog } from '../copy/CopyIndexesDialog'
import { SensitiveBar, useSensitive, useShownError } from '../sensitive/Sensitive'
import { openCreateIndexDialog } from './CreateIndexDialog'
import './indexes.css'
import { fmtDate, fmtDateTime } from '../../lib/datetime'

const TYPE_LABEL: Record<string, string> = {
  regular: 'Regular',
  compound: 'Compound',
  text: 'Text',
  '2dsphere': '2dsphere',
  '2d': '2d',
  hashed: 'Hashed',
  wildcard: 'Wildcard',
  ttl: 'TTL'
}

function ago(d: Date): string {
  const s = Math.max(0, (Date.now() - d.getTime()) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  if (s < 86400 * 60) return `${Math.round(s / 86400)} d ago`
  return fmtDate(d)
}

function ttlText(sec: number): string {
  if (sec === 0) return 'at date'
  if (sec % 86400 === 0) return `${sec / 86400} d`
  if (sec % 3600 === 0) return `${sec / 3600} h`
  if (sec % 60 === 0) return `${sec / 60} min`
  return `${sec} s`
}

const asDoc = (ix: IndexDetail): Doc => ix as unknown as Doc

function KeyChips({ ix }: { ix: IndexDetail }): ReactElement {
  const keys = logicalKeys(ix as unknown as { key: Doc; weights?: Doc })
  return (
    <span className="ixm-keys">
      {keys.map(([f, v]) => (
        <span key={f} className={`ixm-key mono ${isSpecialKey(v) ? 'special' : ''}`} title={`${f}: ${shellLiteral(v)}`}>
          <span className="ixm-key-f">{f}</span>
          <b>{keyLabel(v)}</b>
        </span>
      ))}
    </span>
  )
}

/** Keys and options are the app's to give away; the condition of a partial index can hold values of documents. */
const indexOrigin = (spec: Doc): DataOrigin | undefined => (spec.partialFilterExpression ? undefined : 'app')

function PropChips({ ix, hidden }: { ix: IndexDetail; hidden: boolean }): ReactElement {
  const d = asDoc(ix)
  const col = d.collation as { locale?: string; strength?: number } | undefined
  const chips: ReactElement[] = []
  if (ix.unique) chips.push(<span key="u" className="ixm-prop accent" title="Rejects duplicate values">unique</span>)
  if (ix.sparse) chips.push(<span key="s" className="ixm-prop" title="Only documents containing the field are indexed">sparse</span>)
  if (ix.partialFilterExpression)
    chips.push(
      <span key="p" className="ixm-prop" title={`partialFilterExpression: ${shellLiteral(hidden ? hideValues(ix.partialFilterExpression) : ix.partialFilterExpression)}`}>
        <Icon name="filter" size={11} /> partial
      </span>
    )
  if (ix.expireAfterSeconds != null) {
    const sec = Number(ix.expireAfterSeconds)
    chips.push(
      <span key="t" className="ixm-prop ttl" title={`expireAfterSeconds: ${sec}`}>
        TTL {ttlText(sec)}
      </span>
    )
  }
  if (col?.locale && col.locale !== 'simple')
    chips.push(
      <span key="c" className="ixm-prop" title={`collation: ${shellLiteral(col)}`}>
        {col.locale}
        {col.strength != null && Number(col.strength) !== 3 ? ` · s${Number(col.strength)}` : ''}
      </span>
    )
  if (typeof d.default_language === 'string' && d.default_language !== 'english')
    chips.push(
      <span key="l" className="ixm-prop" title="Default language of the text index">
        {d.default_language}
      </span>
    )
  if (ix.hidden)
    chips.push(
      <span key="h" className="ixm-prop hidden" title="Hidden from the query planner (still maintained)">
        <Icon name="view" size={11} /> hidden
      </span>
    )
  return <span className="ixm-props">{chips.length ? chips : <span className="faint">—</span>}</span>
}

function Usage({ ix, verdict }: { ix: IndexDetail; verdict: UsageVerdict }): ReactElement {
  if (ix.building !== undefined) {
    const known = ix.building > 0
    return (
      <div className="ixm-build" title="Index build in progress">
        <div className={`progress ${known ? '' : 'indeterminate'}`}>
          <div style={{ width: `${known ? ix.building : 30}%` }} />
        </div>
        <span className="mono">{known ? `${ix.building}%` : 'building…'}</span>
      </div>
    )
  }
  if (verdict.kind === 'unknown') return <span className="faint">—</span>
  const since = verdict.since ? new Date(verdict.since) : null
  const counted = since ? `Counted since ${fmtDateTime(since)}.` : ''
  const why =
    verdict.kind === 'unused'
      ? 'No query used it on any member. Hide it first to check that nothing needs it, then drop it.'
      : verdict.kind === 'used'
        ? ''
        : verdict.why
  return (
    <span className="ixm-usage" title={[counted, why].filter(Boolean).join(' ')}>
      <span>
        <b className="mono">{verdict.ops.toLocaleString()}</b> {verdict.ops === 1 ? 'use' : 'uses'}
        {since && <span className="muted"> since {ago(since)}</span>}
      </span>
      {verdict.kind === 'unused' && (
        <span className="ixm-unused">
          <Icon name="warn" size={12} /> not used, could be dropped
        </span>
      )}
      {(verdict.kind === 'needed' || verdict.kind === 'unsure') && <span className="faint ixm-why">{verdict.why}</span>}
    </span>
  )
}

/** Indexes that were dropped to be changed and are not back yet. */
function Dropped({ connId, scope, db, coll, list, onChange }: { connId: string; scope: string; db: string; coll: string; list: SavedIndex[]; onChange: () => void }): ReactElement {
  const [busy, setBusy] = useState(false)
  const shownError = useShownError(connId, scope)
  const restore = async (s: SavedIndex): Promise<void> => {
    if (!guardWrite(connId)) return
    setBusy(true)
    try {
      await api.restoreDroppedIndex(connId, s.id)
      toast(`Index ${s.name} created again`, 'success')
    } catch (e) {
      toast(`Could not create ${s.name}: ${errorText(e)}`, 'error')
    } finally {
      setBusy(false)
      onChange()
    }
  }
  const forget = async (s: SavedIndex): Promise<void> => {
    const ok = await confirmDialog({ title: 'Forget this index?', danger: true, confirmLabel: 'Forget', message: <>The saved definition of <b className="mono">{s.name}</b> is deleted. The server is not changed.</> })
    if (!ok) return
    await api.forgetDroppedIndex(connId, s.id).catch((e) => toast(errorText(e), 'error'))
    onChange()
  }
  return (
    <div className="ixm-dropped">
      {list.map((s) => (
        <Message key={s.id} kind="error">
          <div>
            <b className="mono">{s.name}</b> was dropped on {fmtDateTime(new Date(s.at))} and is missing. {shownError(s.why)}.
          </div>
          <div className="ixm-dropped-actions">
            <button className="btn small primary" disabled={busy} onClick={() => void restore(s)}>
              Create it again
            </button>
            <button className="btn small" onClick={() => void api.copyText(specCommand(coll, s.spec), indexOrigin(s.spec)).then(() => toast('createIndex command copied', 'success'))}>
              Copy command
            </button>
            <button className="btn small ghost" disabled={busy} onClick={() => void forget(s)}>
              Forget it
            </button>
            <span className="faint mono">
              {db}.{coll}
            </span>
          </div>
        </Message>
      ))}
    </div>
  )
}

/** Indexes of one collection: list, usage, create, hide / unhide, drop. */
export function IndexManagerView({ tab }: { tab: ToolTab }): ReactElement {
  const { connId, db } = tab
  const coll = tab.coll ?? ''
  const live = useStore((s) => s.live[connId])
  const connected = !!live
  const [list, setList] = useState<IndexDetail[] | null>(null)
  const [count, setCount] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [pending, setPending] = useState(0)
  const [busy, setBusy] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [usage, setUsage] = useState<IndexUsageReport | null>(null)
  const [usageError, setUsageError] = useState<string | null>(null)
  const [dropped, setDropped] = useState<SavedIndex[]>([])
  const readOnly = !!live?.readOnly
  const { hidden } = useSensitive(connId, tab.id)
  const seq = useRef(0)

  const load = useCallback(
    async (quiet = false) => {
      const my = ++seq.current
      if (!quiet) {
        setLoading(true)
        // Asks every member over its own connection, so not on the frequent refreshes of a running build.
        api.indexUsage(connId, db, coll).then(
          (u) => (setUsage(u), setUsageError(null)),
          (e) => (setUsage(null), setUsageError(errorText(e)))
        )
      }
      api.droppedIndexes(connId, db, coll).then(setDropped, () => {})
      try {
        const [l, c] = await Promise.all([api.indexDetails(connId, db, coll), api.estimatedCount(connId, db, coll).catch(() => -1)])
        if (my !== seq.current) return
        setList(l)
        setCount(c)
        setError(null)
      } catch (e) {
        if (my === seq.current) setError(errorText(e))
      } finally {
        if (my === seq.current) setLoading(false)
      }
    },
    [connId, db, coll]
  )

  useEffect(() => {
    if (connected) void load()
  }, [load, connected])

  const building = pending > 0 || !!list?.some((i) => i.building !== undefined)
  useEffect(() => {
    if (!building || !connected) return
    const t = setInterval(() => void load(true), 2000)
    return () => clearInterval(t)
  }, [building, connected, load])

  const totalSize = useMemo(() => (list ?? []).reduce((n, i) => n + (i.size ?? 0), 0), [list])
  const maxSize = useMemo(() => Math.max(1, ...(list ?? []).map((i) => i.size ?? 0)), [list])
  const verdicts = useMemo(() => new Map((list ?? []).map((i) => [i.name, usageVerdict(i, usage)])), [list, usage])
  const unused = (list ?? []).filter((i) => i.building === undefined && verdicts.get(i.name)?.kind === 'unused').length

  /** With `edit` the same dialog changes that index. */
  const create = async (edit?: IndexDetail): Promise<void> => {
    if (!guardWrite(connId)) return
    await openCreateIndexDialog({
      connId,
      db,
      coll,
      edit,
      existing: list ?? undefined,
      docCount: count,
      onStart: () => {
        setPending((p) => p + 1)
        setTimeout(() => void load(true), 400)
      },
      onDone: () => {
        setPending((p) => p - 1)
        void load(!edit)
      }
    })
  }

  const setHidden = async (ix: IndexDetail, hidden: boolean): Promise<void> => {
    setBusy(ix.name)
    try {
      await api.setIndexHidden(connId, db, coll, ix.name, hidden)
      toast(hidden ? `Index ${ix.name} is now hidden from the query planner` : `Index ${ix.name} is visible again`, 'success')
      await load(true)
    } catch (e) {
      toast(`Could not ${hidden ? 'hide' : 'unhide'} ${ix.name}: ${errorText(e)}`, 'error')
    } finally {
      setBusy(null)
    }
  }

  const drop = async (ix: IndexDetail): Promise<void> => {
    if (ix.name === '_id_') return
    const ok = await confirmDialog({
      title: 'Drop index',
      danger: true,
      confirmLabel: 'Drop index',
      message: (
        <div className="col" style={{ gap: 10 }}>
          <div>
            Drop index <b className="mono">{ix.name}</b>?
          </div>
          <TargetFacts connId={connId} db={db} coll={coll}>
            <dt>Documents</dt>
            <dd>{count == null || count < 0 ? 'unknown' : `about ${count.toLocaleString()}`}</dd>
          </TargetFacts>
          <div className="muted">
            Queries that rely on it fall back to other indexes or a full collection scan
            {ix.unique ? ', and uniqueness will no longer be enforced' : ''}. Rebuilding it later scans the whole collection.
          </div>
          {!ix.hidden && <div className="faint">Tip: hide the index first to test the impact safely; unhiding is instant.</div>}
        </div>
      )
    })
    if (!ok) return
    setBusy(ix.name)
    try {
      await api.dropIndex(connId, db, coll, ix.name)
      toast(`Index ${ix.name} dropped`, 'success')
      await load(true)
    } catch (e) {
      toast(`Could not drop ${ix.name}: ${errorText(e)}`, 'error')
    } finally {
      setBusy(null)
    }
  }

  const copy = async (ix: IndexDetail): Promise<void> => {
    await api.copyText(specCommand(coll, asDoc(ix)), indexOrigin(asDoc(ix)))
    toast('createIndex command copied', 'success')
  }

  const menu = (e: ReactMouseEvent, ix: IndexDetail): void => {
    setSelected(ix.name)
    const isId = ix.name === '_id_'
    const roHint = readOnly ? 'Read-only connection' : undefined
    const items: MenuItem[] = [
      { label: 'Change index…', icon: 'edit', disabled: isId || readOnly || ix.building !== undefined, hint: isId ? 'The _id index cannot be changed' : roHint, onClick: () => void create(ix) },
      { separator: true },
      { label: 'Copy createIndex command', icon: 'copy', onClick: () => void copy(ix) },
      { label: 'Copy name', icon: 'copy', onClick: () => void api.copyText(ix.name, 'app').then(() => toast('Name copied', 'success')) },
      {
        label: 'Copy to another collection…',
        icon: 'paste',
        disabled: isId,
        onClick: () => void openCopyIndexesDialog({ connId, db, coll }, list ?? [], [ix.name])
      },
      { separator: true },
      ix.hidden
        ? { label: 'Unhide index', icon: 'view', disabled: isId || readOnly || ix.building !== undefined, hint: roHint, onClick: () => void setHidden(ix, false) }
        : { label: 'Hide index', icon: 'view', disabled: isId || readOnly || ix.building !== undefined, hint: roHint, onClick: () => void setHidden(ix, true) },
      { label: isId ? 'Drop index (the _id index is required)' : 'Drop index…', icon: 'trash', danger: true, disabled: isId || readOnly, hint: roHint, onClick: () => void drop(ix) },
      { separator: true },
      { label: 'Create index…', icon: 'plus', disabled: readOnly, hint: roHint, onClick: () => void create() },
      { label: 'Refresh', icon: 'refresh', onClick: () => void load() }
    ]
    showMenu(e, items)
  }

  if (!live)
    return (
      <div className="ixm">
        <div className="ixm-empty">
          <Icon name="unplug" size={36} />
          <h3>Disconnected</h3>
          <p className="muted">Reconnect to manage the indexes of {coll}.</p>
        </div>
      </div>
    )

  return (
    <div className="ixm">
      <div className="ixm-head">
        <Icon name="key" size={16} className="ixm-head-icon" />
        <span className="ixm-title ellipsis" title={`${db}.${coll}`}>
          <span className="faint">{db}.</span>
          {coll}
        </span>
        <span className="ixm-stats">
          <span>
            <b>{list?.length ?? '–'}</b> {list?.length === 1 ? 'index' : 'indexes'}
          </span>
          <span title="Total size of all indexes">
            <b>{list ? humanBytes(totalSize) : '–'}</b> total
          </span>
          <span title="Estimated document count">
            <b>{count == null ? '–' : count < 0 ? '?' : count.toLocaleString()}</b> docs
          </span>
          {unused > 0 && (
            <span className="ixm-stat-warn" title={`No query used them on any member for at least ${YOUNG_DAYS} days`}>
              <Icon name="warn" size={12} /> {unused} not used
            </span>
          )}
          {building && (
            <span className="ixm-stat-build">
              <span className="ixf-spinner" /> building
            </span>
          )}
        </span>
        <span className="spacer" />
        <button className="btn small" onClick={() => void load()} disabled={loading} title="Refresh">
          <Icon name="refresh" size={13} className={loading ? 'ixm-spin' : undefined} /> Refresh
        </button>
        <button className="btn small primary" disabled={readOnly} title={readOnly ? 'Read-only connection' : undefined} onClick={() => void create()}>
          <Icon name="plus" size={13} /> Create index…
        </button>
      </div>

      {error && (
        <div className="notice error ixm-error selectable">
          <b>Could not load indexes:</b> {error}
        </div>
      )}

      {dropped.length > 0 && <Dropped connId={connId} scope={tab.id} db={db} coll={coll} list={dropped} onChange={() => void load()} />}

      {list?.some((i) => i.partialFilterExpression) && <SensitiveBar connId={connId} scope={tab.id} />}

      <div className="ixm-body">
        {list && list.length > 0 && (
          <table className="ixm-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Keys</th>
                <th>Type</th>
                <th>Properties</th>
                <th className="num">Size</th>
                <th>Usage</th>
                <th className="ixm-actions" aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {list.map((ix) => {
                const isId = ix.name === '_id_'
                const locked = isId || readOnly || busy === ix.name || ix.building !== undefined
                const lockedWhy = readOnly ? 'Read-only connection' : null
                return (
                  <tr
                    key={ix.name}
                    className={`${selected === ix.name ? 'sel' : ''} ${ix.hidden ? 'is-hidden' : ''} ${busy === ix.name ? 'is-busy' : ''}`}
                    onMouseDown={() => setSelected(ix.name)}
                    onContextMenu={(e) => menu(e, ix)}
                  >
                    <td className="ixm-name">
                      <span className="mono selectable" title={ix.name}>
                        {ix.name}
                      </span>
                    </td>
                    <td>
                      <KeyChips ix={ix} />
                    </td>
                    <td>
                      <span className={`ixm-type ty-${ix.type}`}>{TYPE_LABEL[ix.type] ?? ix.type}</span>
                    </td>
                    <td>
                      <PropChips ix={ix} hidden={hidden} />
                    </td>
                    <td className="num">
                      <div className="ixm-size" title={ix.size != null ? `${ix.size.toLocaleString()} bytes` : undefined}>
                        <span className="mono">{humanBytes(ix.size)}</span>
                        {ix.size != null && (
                          <span className="ixm-size-bar">
                            <span style={{ width: `${Math.max(2, (ix.size / maxSize) * 100)}%` }} />
                          </span>
                        )}
                      </div>
                    </td>
                    <td>
                      <Usage ix={ix} verdict={verdicts.get(ix.name) ?? { kind: 'unknown' }} />
                    </td>
                    <td className="ixm-actions">
                      <button
                        className="btn ghost icon small"
                        title={isId ? 'The _id index cannot be changed' : (lockedWhy ?? 'Change index')}
                        aria-label={`Change index ${ix.name}`}
                        disabled={locked}
                        onClick={() => void create(ix)}
                      >
                        <Icon name="edit" size={14} />
                      </button>
                      <button
                        className={`btn ghost icon small ${ix.hidden ? 'on' : ''}`}
                        title={isId ? 'The _id index cannot be hidden' : (lockedWhy ?? (ix.hidden ? 'Unhide: let the query planner use it again' : 'Hide from the query planner (reversible)'))}
                        aria-label={`Hide index ${ix.name}`}
                        aria-pressed={!!ix.hidden}
                        disabled={locked}
                        onClick={() => void setHidden(ix, !ix.hidden)}
                      >
                        <Icon name="view" size={14} />
                      </button>
                      <button
                        className="btn ghost icon small ixm-drop"
                        title={isId ? 'The _id index cannot be dropped' : (lockedWhy ?? 'Drop index')}
                        aria-label={`Drop index ${ix.name}`}
                        disabled={isId || readOnly || busy === ix.name}
                        onClick={() => void drop(ix)}
                      >
                        <Icon name="trash" size={14} />
                      </button>
                      <button className="btn ghost icon small" title="More" aria-label={`More for index ${ix.name}`} aria-haspopup="menu" onClick={(e) => menu(e, ix)}>
                        <Icon name="more" size={14} />
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
        {list && list.length === 0 && !error && (
          <div className="ixm-empty">
            <Icon name="key" size={32} />
            <h3>No indexes</h3>
            <p className="muted">The collection does not exist yet or is a view. Views use the indexes of their source collection.</p>
          </div>
        )}
        {!list && !error && (
          <div className="ixm-empty">
            <span className="ixf-spinner big" />
            <p className="muted">Loading indexes…</p>
          </div>
        )}
      </div>

      {list && list.length > 0 && (
        <div className="ixm-foot faint">
          {usage ? usageSource(usage) : usageError ? `Use could not be read from every member: ${usageError}` : 'Reading use from every member…'} Counting starts again when a server restarts.
        </div>
      )}
    </div>
  )
}
