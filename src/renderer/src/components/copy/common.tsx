import { useEffect, useId, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { connectionHostLabel } from '@shared/connection'
import { COPY_CONFLICT_HINTS, COPY_CONFLICT_LABELS, isDestructive } from '@shared/copyApi'
import type { CopyConflict, CopyTargetCheck } from '@shared/copyApi'
import type { DatabaseInfo } from '@shared/api'
import { api, onEvent } from '../../lib/api'
import { documentsLost } from '@shared/copyTargets'
import type { Impact } from '@shared/copyTargets'
import { connName, errorText, refreshCollections, refreshDatabases, toast, useStore } from '../../state/store'
import { Icon } from '../Icon'
import { Modal, openModal } from '../Modal'
import { copyApi } from './copyClient'
import './copy.css'

/** Parts shared by the dialogs that copy into another place: paste, query results, indexes. */

export interface Place {
  connId: string
  db: string
}

const fmt = (n: number): string => n.toLocaleString()

/** "db1:27017" of an open connection. */
export function serverOf(connId: string): string {
  const s = useStore.getState()
  const c = s.connections.find((x) => x.id === s.live[connId]?.configId)
  return c ? connectionHostLabel(c) : ''
}

/** "Production (db1:27017)" for texts that must leave no doubt. */
export function serverText(connId: string): string {
  const host = serverOf(connId)
  return host ? `${connName(connId)} (${host})` : connName(connId)
}

export function ConnDot({ connId }: { connId: string }): ReactElement {
  const color = useStore((s) => s.live[connId]?.color)
  return <span className="cp-dot" style={{ background: color ?? 'var(--leaf)' }} />
}

export type TargetCheck =
  | { state: 'idle' | 'checking'; check: CopyTargetCheck | null }
  | { state: 'ready'; check: CopyTargetCheck }
  | { state: 'failed'; error: string; retry: () => void; check: null }

/**
 * Asks what the target holds, again after every change of the target. Only `ready` speaks about the target as it is
 * entered now; until then `check` may hold the last answer for the same database.
 */
export function useTargetCheck(source: Place, target: Place | null, names: string[]): TargetCheck {
  const place = target ? JSON.stringify([source.connId, source.db, target.connId, target.db]) : ''
  const key = target ? JSON.stringify([place, [...new Set(names)].sort()]) : ''
  const [attempt, setAttempt] = useState(0)
  const [answer, setAnswer] = useState<{ key: string; place: string; check?: CopyTargetCheck; error?: string } | null>(null)
  useEffect(() => {
    if (!target) return
    let alive = true
    const t = setTimeout(() => {
      copyApi
        .copyCheckTarget({ connId: source.connId, db: source.db }, target, names)
        .then((check) => alive && setAnswer({ key, place, check }))
        .catch((e) => alive && setAnswer({ key, place, error: errorText(e) }))
    }, 250)
    return () => {
      alive = false
      clearTimeout(t)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt])
  if (!target) return { state: 'idle', check: null }
  const last = answer?.place === place ? (answer.check ?? null) : null
  if (answer?.key !== key) return { state: 'checking', check: last }
  if (answer.check) return { state: 'ready', check: answer.check }
  return {
    state: 'failed',
    error: answer.error ?? 'unknown error',
    check: null,
    retry: () => {
      setAnswer(null)
      setAttempt((n) => n + 1)
    }
  }
}

/** Says that the target is being checked, or why that failed. */
export function CheckStatus({ target }: { target: TargetCheck }): ReactElement {
  return (
    <div role="status" className="cp-check">
      {target.state === 'checking' && <span className="muted">Checking what the target already has…</span>}
      {target.state === 'failed' && (
        <div className="notice error cp-msg">
          <Icon name="warn" size={13} />
          <span className="grow selectable">Could not check the target: {target.error}</span>
          <button className="btn small" onClick={target.retry}>
            <Icon name="refresh" size={12} /> Retry
          </button>
        </div>
      )}
    </div>
  )
}

/** The choice for existing collections, each option with its explanation in plain sight. */
export function ConflictPicker({
  legend,
  value,
  onChange,
  hints
}: {
  legend: string
  value: CopyConflict
  onChange: (c: CopyConflict) => void
  hints?: Partial<Record<CopyConflict, string>>
}): ReactElement {
  const id = useId()
  return (
    <fieldset className="cp-conflicts">
      <legend className="cp-label">{legend}</legend>
      <div className="cp-conflict-list">
        {(Object.keys(COPY_CONFLICT_LABELS) as CopyConflict[]).map((c) => (
          <label key={c} className={`cp-conflict ${value === c ? 'on' : ''} ${isDestructive(c) ? 'danger' : ''}`}>
            <input type="radio" name={`cp-conflict-${id}`} checked={value === c} aria-describedby={value === c ? `cp-hint-${id}` : undefined} onChange={() => onChange(c)} />
            {COPY_CONFLICT_LABELS[c]}
          </label>
        ))}
      </div>
      <div id={`cp-hint-${id}`} className="cp-hint">
        {hints?.[value] ?? COPY_CONFLICT_HINTS[value]}
      </div>
    </fieldset>
  )
}

/** Lists what happens to documents the target has now. */
export function ImpactNotice({ impact, db }: { impact: Impact[]; db: string }): ReactElement {
  if (!impact.length) return <></>
  const bad = impact.some((i) => isDestructive(i.conflict))
  return (
    <div className={`notice ${bad ? 'error' : ''} cp-impact`}>
      <div>
        <Icon name="warn" size={13} /> Already in {db}:
      </div>
      <ul>
        {impact.map((i) => (
          <li key={i.target}>
            <b className="mono">{i.target}</b>: {i.text}
          </li>
        ))}
      </ul>
    </div>
  )
}

/** Asks before documents of the target are deleted. The harmless button has the focus. */
export function confirmDeletion(impact: Impact[], target: Place, action: string): Promise<boolean> {
  const list = impact.filter((i) => isDestructive(i.conflict))
  if (!list.length) return Promise.resolve(true)
  const lost = documentsLost(list)
  const dropped = list.filter((i) => i.conflict === 'drop').length
  const verb = dropped === list.length ? 'Drop' : dropped ? 'Drop and empty' : 'Empty'
  const what = `${list.length} ${list.length === 1 ? 'collection' : 'collections'}`
  return openModal<boolean>((close) => (
    <Modal
      title={`${verb} ${what} on ${connName(target.connId)}?`}
      icon="warn"
      width={520}
      onClose={() => close(false)}
      footer={
        <>
          <button className="btn" autoFocus onClick={() => close(false)}>
            Cancel
          </button>
          <button className="btn danger solid" onClick={() => close(true)}>
            {verb} and {action}
          </button>
        </>
      }
    >
      <div className="cp-confirm selectable">
        <dl>
          <dt>Server</dt>
          <dd>
            <ConnDot connId={target.connId} /> {serverText(target.connId)}
          </dd>
          <dt>Database</dt>
          <dd className="mono">{target.db}</dd>
        </dl>
        <ul>
          {list.map((i) => (
            <li key={i.target}>
              <b className="mono">{i.target}</b>: {i.text}
            </li>
          ))}
        </ul>
        <p>{lost === null ? 'These documents are deleted.' : `${fmt(lost)} ${lost === 1 ? 'document is' : 'documents are'} deleted in all.`} This cannot be undone.</p>
      </div>
    </Modal>
  ))
}

/** Refreshes the tree when a copy ends, and says how it went. */
export function watchCopy(jobId: string, target: Place, what = 'Copy'): void {
  const off = onEvent('job:progress', (p) => {
    if (p.jobId !== jobId || p.state === 'running') return
    off()
    if (useStore.getState().live[target.connId]) {
      void refreshDatabases(target.connId)
      void refreshCollections(target.connId, target.db)
    }
    if (p.state !== 'done') return
    if (p.problems) toast(`${what} finished with problems: ${p.problem ?? p.message ?? ''}`, 'error')
    else toast(`${what} finished: ${p.message ?? ''}`, 'success')
  })
}

export function useDatabases(connId: string): DatabaseInfo[] | null {
  const live = useStore((s) => !!s.live[connId])
  const [dbs, setDbs] = useState<{ connId: string; list: DatabaseInfo[] } | null>(null)
  useEffect(() => {
    if (!live) return
    let alive = true
    api
      .listDatabases(connId)
      .then((list) => alive && setDbs({ connId, list }))
      // Not everyone may list databases; the name can be typed.
      .catch(() => alive && setDbs({ connId, list: [] }))
    return () => {
      alive = false
    }
  }, [connId, live])
  return dbs?.connId === connId ? dbs.list : null
}

export interface TargetPlace extends Place {
  coll: string
}

/** Another open, writable connection first: copying there is what these dialogs are for. */
export function defaultTarget(source: TargetPlace): TargetPlace {
  const live = Object.values(useStore.getState().live)
  const other = live.find((l) => l.connId !== source.connId && !l.readOnly)
  return { connId: (other ?? live.find((l) => l.connId === source.connId))?.connId ?? source.connId, db: source.db, coll: source.coll }
}

/** Connection, database and collection to copy into. */
export function TargetFields({ value, onChange, names, disabled }: { value: TargetPlace; onChange: (t: TargetPlace) => void; names: string[]; disabled?: boolean }): ReactElement {
  const live = useStore((s) => s.live)
  const dbs = useDatabases(value.connId)
  const id = useId()
  const set = (p: Partial<TargetPlace>): void => onChange({ ...value, ...p })
  return (
    <div className="cp-fields">
      <label htmlFor={`${id}-conn`}>Connection</label>
      <div className="cp-field">
        <ConnDot connId={value.connId} />
        <select id={`${id}-conn`} className="select small grow" value={value.connId} disabled={disabled} onChange={(e) => set({ connId: e.target.value })}>
          {Object.values(live).map((l) => (
            <option key={l.connId} value={l.connId} disabled={l.readOnly}>
              {serverText(l.connId)}
              {l.readOnly ? ', read-only' : ''}
            </option>
          ))}
        </select>
      </div>
      <label htmlFor={`${id}-db`}>Database</label>
      <div className="cp-field">
        <Icon name="database" size={12} />
        <input id={`${id}-db`} className="input small mono grow" list={`${id}-dbs`} value={value.db} disabled={disabled} onChange={(e) => set({ db: e.target.value })} />
        <datalist id={`${id}-dbs`}>
          {(dbs ?? []).map((d) => (
            <option key={d.name} value={d.name} />
          ))}
        </datalist>
      </div>
      <label htmlFor={`${id}-coll`}>Collection</label>
      <div className="cp-field">
        <Icon name="collection" size={12} />
        <input id={`${id}-coll`} className="input small mono grow" list={`${id}-colls`} value={value.coll} disabled={disabled} onChange={(e) => set({ coll: e.target.value })} />
        <datalist id={`${id}-colls`}>
          {names.map((n) => (
            <option key={n} value={n} />
          ))}
        </datalist>
      </div>
    </div>
  )
}

export function SourceLine({ connId, children }: { connId: string; children: ReactNode }): ReactElement {
  return (
    <div className="cp-source">
      <div className="cp-end-conn">
        <ConnDot connId={connId} /> <span className="ellipsis">{serverText(connId)}</span>
      </div>
      {children}
    </div>
  )
}
