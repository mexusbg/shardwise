import { useEffect, useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import type { Doc } from '@shared/api'
import type { CopyConflict, CopyItem, CopyOptions, CopyPlanEntry, CopyRequest, CopySecurityPlan, CopyTargetInfo } from '@shared/copyApi'
import { COPY_CONFLICT_LABELS, DEFAULT_COLLECTIONS_AT_ONCE, deletesTargetData, isDestructive, MAX_COLLECTIONS_AT_ONCE } from '@shared/copyApi'
import { api } from '../../lib/api'
import { collNameProblem, conflictProblem, dbNameProblem, freeName, impactOf, targetInfos, wholeNumber } from '@shared/copyTargets'
import type { PlannedCopy } from '@shared/copyTargets'
import { tryParse } from '../../lib/queryText'
import { connName, errorText, useStore } from '../../state/store'
import type { TreeClipboard } from '../../state/store'
import { CodeEditor } from '../CodeEditor'
import { Icon } from '../Icon'
import { Modal, openModal } from '../Modal'
import { openSaveTaskDialog } from '../tasks/SaveTaskDialog'
import { CheckStatus, confirmDeletion, ConflictPicker, ConnDot, ImpactNotice, serverOf, serverText, useDatabases, useTargetCheck, watchCopy } from './common'
import { copyApi } from './copyClient'
import { useDialogScope, useShownError } from '../sensitive/Sensitive'
import './copy.css'

export interface PasteRequest {
  source: TreeClipboard
  target: { connId: string; db?: string }
}

interface Row {
  source: string
  target: string
  type: CopyPlanEntry['type']
  count: number
  viewOn?: string
  checked: boolean
  /** The user typed a target name: keep it when the target database changes. */
  edited: boolean
  /** Overrides the general choice. */
  conflict?: CopyConflict
}

const fmt = (n: number): string => n.toLocaleString()
const MAX_BATCH = 100_000

const remembered = (key: string, fallback: number): string => {
  try {
    return localStorage.getItem(key) ?? String(fallback)
  } catch {
    return String(fallback)
  }
}
const remember = (key: string, value: number): void => {
  try {
    localStorage.setItem(key, String(value))
  } catch {
    // Only a convenience.
  }
}

function defaultTargetDb(req: PasteRequest, dbs: string[]): string {
  const s = req.source
  if (req.target.db) return req.target.db
  if (s.kind === 'collection') return s.db
  if (req.target.connId !== s.connId) return s.db
  return freeName(s.db, new Set(dbs), true)
}

function TypeIcon({ type }: { type: Row['type'] }): ReactElement {
  return <Icon name={type === 'view' ? 'view' : 'collection'} size={13} className={`cp-type cp-type-${type}`} />
}

/** What the target has under this name now. */
function TargetNow({ info, known }: { info?: CopyTargetInfo; known: boolean }): ReactElement {
  if (!known) return <span className="muted">…</span>
  if (!info) return <span className="cp-pill new">new</span>
  return <span className="cp-pill warn">{info.type === 'view' ? 'view' : `${info.count < 0 ? '?' : fmt(info.count)} ${info.count === 1 ? 'doc' : 'docs'}`}</span>
}

interface SecurityChoice {
  on: boolean
  roles: boolean
  passwords: Record<string, string>
}

/** A user may be called "constructor". */
const passwordOf = (s: SecurityChoice, user: string): string => (Object.hasOwn(s.passwords, user) ? s.passwords[user] : '')

/** Custom roles and users of the source database; a user is copied once it has a new password. */
function SecuritySection({ plan, error, value, onChange }: { plan: CopySecurityPlan | null; error: string | null; value: SecurityChoice; onChange: (v: SecurityChoice) => void }): ReactElement {
  return (
    <div className="cp-security">
      <label className="check">
        <input type="checkbox" checked={value.on} onChange={(e) => onChange({ ...value, on: e.target.checked })} /> Users and roles of this database
      </label>
      {value.on && error && <div className="error-text selectable">{error}</div>}
      {value.on && !plan && !error && <div className="muted">Reading users and roles…</div>}
      {value.on && plan && (
        <>
          {!plan.roles.length && !plan.users.length && <div className="muted">This database has no users or roles of its own.</div>}
          {plan.roles.length > 0 && (
            <label className="check">
              <input type="checkbox" checked={value.roles} onChange={(e) => onChange({ ...value, roles: e.target.checked })} />
              <span>
                Custom roles: <span className="mono">{plan.roles.map((r) => (r.exists ? `${r.role} (exists, stays as it is)` : r.role)).join(', ')}</span>
              </span>
            </label>
          )}
          {plan.users.length > 0 && (
            <>
              <div className="cp-hint">Servers do not hand out passwords. Enter a new one for each user to copy; users without one are left out. Existing users are never changed.</div>
              <div className="cp-users">
                {plan.users.map((u) => (
                  <div key={u.user} className="cp-user">
                    <b className="mono ellipsis" title={u.user}>
                      {u.user}
                    </b>
                    <span className="muted ellipsis" title={u.roles}>
                      {u.roles || 'no roles'}
                    </span>
                    {u.exists ? (
                      <span className="muted">exists</span>
                    ) : (
                      <input
                        className="input small"
                        type="password"
                        autoComplete="new-password"
                        aria-label={`New password for ${u.user}`}
                        placeholder="New password"
                        value={passwordOf(value, u.user)}
                        onChange={(e) => onChange({ ...value, passwords: { ...value.passwords, [u.user]: e.target.value } })}
                      />
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </div>
  )
}

function PasteBody({ req, close }: { req: PasteRequest; close: (jobId: string | null) => void }): ReactElement {
  const src = req.source
  const live = useStore((s) => s.live)
  const sourceLive = !!live[src.connId]
  const targetLive = !!live[req.target.connId]
  const readOnly = !!live[req.target.connId]?.readOnly
  const sameConn = src.connId === req.target.connId
  const isDb = src.kind === 'database'

  const dbs = useDatabases(req.target.connId)
  const [targetDb, setTargetDb] = useState<string | null>(null)
  const [rows, setRows] = useState<Row[] | null>(null)
  const [systemColls, setSystemColls] = useState<string[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [filterText, setFilterText] = useState('')
  const [fields, setFields] = useState<string[]>([])
  const [opts, setOpts] = useState<CopyOptions>({ documents: true, indexes: true, collectionOptions: true, views: true, conflict: 'abort', batchSize: 1000 })
  const [batch, setBatch] = useState(() => remembered('copy.batchSize', 1000))
  const [atOnce, setAtOnce] = useState(() => remembered('copy.collectionsAtOnce', DEFAULT_COLLECTIONS_AT_ONCE))
  const [security, setSecurity] = useState<SecurityChoice>({ on: false, roles: true, passwords: {} })
  const [secPlan, setSecPlan] = useState<{ key: string; plan: CopySecurityPlan | null; error: string | null } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const shownError = useShownError(src.connId, useDialogScope())
  const patchOpts = (p: Partial<CopyOptions>): void => setOpts((o) => ({ ...o, ...p }))
  const db = (targetDb ?? '').trim()

  useEffect(() => {
    if (dbs) setTargetDb((cur) => cur ?? defaultTargetDb(req, dbs.map((d) => d.name)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dbs])

  // Source entries: the whole database or the copied collections.
  useEffect(() => {
    if (!sourceLive || targetDb === null || rows) return
    const items: CopyItem[] | undefined = src.kind === 'collection' ? src.colls.map((c) => ({ source: c, target: c })) : undefined
    setLoadError(null)
    copyApi
      .copyPlan({ source: { connId: src.connId, db: src.db }, target: { connId: req.target.connId, db: targetDb || src.db }, items, options: opts })
      .then((plan) => {
        if (plan.missing.length) setLoadError(`No longer in ${src.db}: ${plan.missing.join(', ')}`)
        setSystemColls(plan.systemCollections)
        setRows(plan.entries.map((e) => ({ source: e.source, target: e.source, type: e.type, count: e.count, viewOn: e.viewOn, checked: true, edited: false })))
      })
      .catch((e) => setLoadError(errorText(e)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceLive, targetDb === null, loadAttempt])

  const chosen = (rows ?? []).filter((r) => r.checked)
  const views = (rows ?? []).filter((r) => r.type === 'view')
  const effective = chosen.filter((r) => r.type !== 'view' || opts.views)

  // Collections already in the target database.
  const dbProblem = dbNameProblem(db)
  const target = useMemo(() => (targetLive && targetDb !== null && !dbProblem ? { connId: req.target.connId, db } : null), [targetLive, targetDb === null, dbProblem, req.target.connId, db]) // eslint-disable-line react-hooks/exhaustive-deps
  const checked = useTargetCheck(
    src,
    target,
    (rows ?? []).map((r) => r.target.trim())
  )
  const names = checked.check?.names
  const ready = checked.state === 'ready'

  // Default target names: `<name>_copy` when pasting into the source database itself.
  const sameServer = sameConn || checked.check?.sameServer === 'same'
  const intoSource = sameServer && db === src.db
  useEffect(() => {
    if (!rows || !names) return
    const existing = new Set(names)
    const taken = new Set(names)
    setRows((rs) =>
      rs!.map((r) => {
        if (r.edited) return r
        // Elsewhere keep the name: an existing collection is handled by the conflict policy.
        const name = intoSource ? freeName(r.source, taken, true, existing) : r.source
        taken.add(name)
        return name === r.target ? r : { ...r, target: name }
      })
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [names?.join('\n'), intoSource, rows === null])

  const single = rows && rows.length === 1 && rows[0].type !== 'view' && src.kind === 'collection' ? rows[0] : null
  useEffect(() => {
    if (!single || !sourceLive) return
    api
      .sampleFields(src.connId, src.db, single.source, 200)
      .then(setFields)
      .catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [single?.source, sourceLive])

  // Roles and users belong to one database; pasting it next to itself on the same server is not a move of users.
  const canCopySecurity = isDb && !intoSource
  const withSecurity = canCopySecurity && security.on
  const secKey = `${req.target.connId}/${db}`
  useEffect(() => {
    if (!withSecurity || !target || secPlan?.key === secKey) return
    let alive = true
    const t = setTimeout(() => {
      copyApi
        .copySecurityPlan({ connId: src.connId, db: src.db }, target)
        .then((plan) => alive && setSecPlan({ key: secKey, plan, error: null }))
        .catch((e) => alive && setSecPlan({ key: secKey, plan: null, error: `Users and roles cannot be read: ${errorText(e)}` }))
    }, 250)
    return () => {
      alive = false
      clearTimeout(t)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [withSecurity, target, secKey])
  const secNow = secPlan?.key === secKey ? secPlan : null

  const found = targetInfos(ready ? checked.check : null)
  const conflictOf = (r: Row): CopyConflict => r.conflict ?? opts.conflict
  const planned = (r: Row): PlannedCopy => ({ target: r.target.trim(), type: r.type, count: r.count, conflict: conflictOf(r) })
  const conflicts = effective.filter((r) => found.has(r.target.trim()))
  const blocked = conflicts.filter((r) => conflictOf(r) === 'abort')
  const impact = impactOf(effective.map(planned), found, opts.documents)
  const deletes = impact.some((i) => isDestructive(i.conflict))
  const docTotal = effective.filter((r) => r.type !== 'view').reduce((n, r) => n + Math.max(0, r.count), 0)
  const filter = single ? tryParse('query', filterText) : {}
  const batchSize = wholeNumber(batch, MAX_BATCH)
  const collectionsAtOnce = wholeNumber(atOnce, MAX_COLLECTIONS_AT_ONCE)

  const problem = ((): string | null => {
    if (!sourceLive) return `The source connection (${connName(src.connId)}) is closed. Copy again after reconnecting.`
    if (!targetLive) return 'The target connection is closed.'
    if (readOnly) return `${connName(req.target.connId)} is a read-only connection; nothing can be pasted there.`
    if (targetDb === null) return null
    if (dbProblem) return dbProblem
    if (!rows) return null
    if (!effective.length) return chosen.length ? 'Enable "Views" to copy the selected views.' : 'Select at least one collection.'
    const seen = new Set<string>()
    for (const r of effective) {
      const t = r.target.trim()
      if (!t) return `Enter a target name for ${r.source}.`
      const bad = collNameProblem(t)
      if (bad) return bad
      if (seen.has(t)) return `Two collections would be copied to "${t}".`
      seen.add(t)
      if (intoSource && t === r.source) return `"${t}" would be copied onto itself; rename the target.`
      const wrong = conflictProblem(planned(r), found.get(t), opts.documents)
      if (wrong) return wrong
    }
    if (filter === undefined) return 'The filter is not valid.'
    if (batchSize === null) return `The batch size must be a whole number from 1 to ${fmt(MAX_BATCH)}.`
    if (collectionsAtOnce === null) return `Collections at once must be a whole number from 1 to ${MAX_COLLECTIONS_AT_ONCE}.`
    if (withSecurity && !secNow) return 'Users and roles are still being read.'
    if (withSecurity && secNow?.error) return 'Turn off "Users and roles", or use a user who may read them.'
    return null
  })()
  const usable = !busy && !problem && !!rows && ready

  const setRow = (i: number, p: Partial<Row>): void => setRows((rs) => rs!.map((r, j) => (j === i ? { ...r, ...p } : r)))

  /** `now`: for a copy that starts at once, as opposed to a saved one. */
  const request = (now: boolean): CopyRequest => {
    const general = isDestructive(opts.conflict)
    const wholeDb = isDb && effective.length === rows!.length && effective.every((r) => r.target.trim() === r.source && !r.conflict)
    const items: CopyItem[] = effective.map((r) => {
      const it: CopyItem = { source: r.source, target: r.target.trim() }
      if (r.conflict) it.conflict = r.conflict
      // A collection somebody creates in the meantime was not agreed to be deleted.
      if (now && !found.has(it.target) && isDestructive(conflictOf(r))) it.conflict = 'abort'
      if (single && filter && Object.keys(filter).length) it.filter = filter as Doc
      return it
    })
    const users = secNow?.plan?.users.filter((u) => !u.exists && passwordOf(security, u.user)).map((u) => ({ user: u.user, password: passwordOf(security, u.user) })) ?? []
    return {
      source: { connId: src.connId, db: src.db },
      target: { connId: req.target.connId, db },
      items: wholeDb && !(now && general) ? undefined : items,
      options: { ...opts, batchSize: batchSize!, collectionsAtOnce: collectionsAtOnce! },
      ...(withSecurity ? { security: { roles: security.roles, users } } : {})
    }
  }

  const start = async (): Promise<void> => {
    if (!usable || blocked.length) return
    if (!(await confirmDeletion(impact, { connId: req.target.connId, db }, 'paste'))) return
    setBusy(true)
    setError(null)
    remember('copy.batchSize', batchSize!)
    remember('copy.collectionsAtOnce', collectionsAtOnce!)
    try {
      const jobId = await copyApi.copyStart(request(true))
      watchCopy(jobId, { connId: req.target.connId, db })
      close(jobId)
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
    }
  }

  const saveTask = async (): Promise<void> => {
    if (!usable) return
    const r = request(false)
    const notes: string[] = []
    if (effective.some((x) => conflictOf(x) === 'abort')) notes.push('With "Abort", a run fails when a target collection already exists. After the first run that is always the case.')
    if (effective.some((x) => conflictOf(x) === 'newIds')) notes.push('With "Insert all with a new _id", every run adds all documents once more.')
    if (!r.items) notes.push('Every run copies all collections the database has at that time.')
    if (withSecurity && secNow?.plan?.users.length) notes.push('Users are not copied by a task, because their new passwords are never stored.')
    const deleting = deletesTargetData(r)
    const affected = r.items ? effective.filter((x) => isDestructive(conflictOf(x))).map((x) => x.target.trim()) : ['every collection that is copied']
    const saved = await openSaveTaskDialog({ kind: 'copy', request: deleting ? { ...r, destructiveConsent: true } : r }, `Copy ${single ? `${src.db}.${single.source}` : src.db} → ${db}`, {
      notes,
      ...(deleting ? { consent: `Every run deletes what these hold in ${db} on ${serverText(req.target.connId)}, without asking again: ${affected.join(', ')}. I want that.` } : {})
    })
    if (saved) close(null)
  }

  const title = isDb ? `Paste Database "${src.db}"` : src.colls.length > 1 ? `Paste ${src.colls.length} Collections` : `Paste "${src.colls[0]}"`
  const allChecked = !!rows && rows.every((r) => r.checked)
  const isNewDb = targetDb !== null && dbs && dbs.length > 0 && db && !dbs.some((d) => d.name === db)

  return (
    <Modal
      title={title}
      icon="paste"
      width={820}
      onClose={() => close(null)}
      footer={
        <>
          <span className="cp-foot-summary muted ellipsis">
            {rows && !problem && (
              <>
                {effective.length} {effective.length === 1 ? 'item' : 'items'}
                {opts.documents && docTotal > 0 && <> · ~{fmt(docTotal)} documents</>}
                {conflicts.length > 0 && <> · {conflicts.length} existing</>}
              </>
            )}
          </span>
          <button className="btn" disabled={!usable} title="Save this copy with a name and a schedule" onClick={() => void saveTask()}>
            <Icon name="tasks" size={13} /> Save as task…
          </button>
          <button className="btn" onClick={() => close(null)}>
            Cancel
          </button>
          <button className={`btn ${deletes ? 'danger solid' : 'primary'}`} disabled={!usable || blocked.length > 0} onClick={() => void start()}>
            <Icon name="paste" size={13} /> {deletes ? 'Paste…' : 'Paste'}
          </button>
        </>
      }
    >
      <div className="cp">
        <div className="cp-flow">
          <div className="cp-end">
            <div className="cp-label">From</div>
            <div className="cp-end-conn" title={serverText(src.connId)}>
              <ConnDot connId={src.connId} /> <span className="ellipsis">{connName(src.connId)}</span> <span className="cp-host ellipsis">{serverOf(src.connId)}</span>
            </div>
            <div className="cp-end-ns mono" title={src.db}>
              <Icon name="database" size={12} /> <span className="ellipsis">{src.db}</span>
            </div>
          </div>
          <div className="cp-flow-arrow" aria-hidden>
            <Icon name="chevronRight" size={18} />
          </div>
          <div className="cp-end">
            <div className="cp-label">To</div>
            <div className="cp-end-conn" title={serverText(req.target.connId)}>
              <ConnDot connId={req.target.connId} /> <span className="ellipsis">{connName(req.target.connId)}</span> <span className="cp-host ellipsis">{serverOf(req.target.connId)}</span>
              {sameConn && <span className="badge">same connection</span>}
              {!sameConn && sameServer && <span className="badge">same server</span>}
            </div>
            <div className="cp-end-ns">
              <Icon name="database" size={12} />
              <input
                className="input small mono grow"
                list="cp-dbs"
                aria-label="Target database"
                value={targetDb ?? ''}
                placeholder="database"
                disabled={targetDb === null}
                onChange={(e) => setTargetDb(e.target.value)}
              />
              <datalist id="cp-dbs">
                {(dbs ?? []).map((d) => (
                  <option key={d.name} value={d.name} />
                ))}
              </datalist>
              {isNewDb && <span className="badge cp-new">new</span>}
            </div>
          </div>
        </div>

        <div className="cp-list" role="table" aria-label="Collections to copy">
          <div className="cp-list-head" role="row">
            <span role="columnheader" aria-label="Copy" className="cp-col-check">
              <input
                type="checkbox"
                aria-label="Copy all"
                checked={allChecked}
                disabled={!rows || rows.length < 2}
                onChange={(e) => setRows((rs) => rs!.map((r) => ({ ...r, checked: e.target.checked })))}
              />
            </span>
            <span role="columnheader" className="grow">
              Source
            </span>
            <span role="columnheader" className="cp-col-count">
              Documents
            </span>
            <span role="columnheader" className="cp-col-target">
              Target name
            </span>
            <span role="columnheader" className="cp-col-now">
              In target
            </span>
            <span role="columnheader" className="cp-col-policy">
              If it exists
            </span>
          </div>
          <div className="cp-list-body" role="rowgroup">
            {!rows && !loadError && <div className="cp-empty muted">Reading {src.db}…</div>}
            {loadError && (
              <div className="cp-empty error-text selectable" role="alert">
                {loadError}{' '}
                {!rows && (
                  <button className="btn small" onClick={() => setLoadAttempt((n) => n + 1)}>
                    <Icon name="refresh" size={12} /> Retry
                  </button>
                )}
              </div>
            )}
            {rows && !rows.length && !loadError && <div className="cp-empty muted">{src.db} has no collections.</div>}
            {rows?.map((r, i) => {
              const info = found.get(r.target.trim())
              const off = !r.checked || (r.type === 'view' && !opts.views)
              return (
                <div key={r.source} role="row" className={`cp-row ${off ? 'off' : ''}`}>
                  <span role="cell" className="cp-col-check">
                    <input type="checkbox" aria-label={`Copy ${r.source}`} checked={r.checked} disabled={rows.length < 2} onChange={(e) => setRow(i, { checked: e.target.checked })} />
                  </span>
                  <span role="cell" className="grow cp-src" title={r.viewOn ? `View on ${r.viewOn}` : r.source}>
                    <TypeIcon type={r.type} />
                    <span className="mono ellipsis">{r.source}</span>
                    {r.type !== 'collection' && <span className="badge">{r.type}</span>}
                  </span>
                  <span role="cell" className="cp-col-count mono">
                    {r.type === 'view' ? '—' : r.count < 0 ? '?' : fmt(r.count)}
                  </span>
                  <span role="cell" className="cp-col-target">
                    <input
                      className={`input small mono ${info && !off ? 'cp-exists' : ''}`}
                      aria-label={`Target name for ${r.source}`}
                      value={r.target}
                      disabled={off}
                      onChange={(e) => setRow(i, { target: e.target.value, edited: true })}
                    />
                  </span>
                  <span role="cell" className="cp-col-now">
                    {!off && <TargetNow info={info} known={ready} />}
                  </span>
                  <span role="cell" className="cp-col-policy">
                    <select
                      className="select small"
                      aria-label={`If ${r.target.trim() || r.source} exists`}
                      value={r.conflict ?? ''}
                      disabled={off}
                      onChange={(e) => setRow(i, { conflict: (e.target.value || undefined) as CopyConflict | undefined })}
                    >
                      <option value="">As below</option>
                      {(Object.keys(COPY_CONFLICT_LABELS) as CopyConflict[]).map((c) => (
                        <option key={c} value={c}>
                          {COPY_CONFLICT_LABELS[c]}
                        </option>
                      ))}
                    </select>
                  </span>
                </div>
              )
            })}
          </div>
        </div>

        <CheckStatus target={checked} />

        {single && (
          <div className="cp-filter">
            <div className="cp-label">
              Filter <span className="cp-optional">optional: copies only matching documents</span>
            </div>
            <CodeEditor value={filterText} onChange={setFilterText} fields={fields} invalid={filter === undefined} placeholder="{ } — all documents" maxHeight={80} />
          </div>
        )}

        <div className="cp-options">
          <fieldset className="cp-opt-group">
            <legend className="cp-label">Copy</legend>
            <label className="check">
              <input type="checkbox" checked={opts.documents} onChange={(e) => patchOpts({ documents: e.target.checked })} /> Documents
            </label>
            <label className="check">
              <input type="checkbox" checked={opts.indexes} onChange={(e) => patchOpts({ indexes: e.target.checked })} /> Indexes
            </label>
            <label className="check">
              <input type="checkbox" checked={opts.collectionOptions} onChange={(e) => patchOpts({ collectionOptions: e.target.checked })} /> Collection options
            </label>
            {views.length > 0 && (
              <label className="check">
                <input type="checkbox" checked={opts.views} onChange={(e) => patchOpts({ views: e.target.checked })} /> Views ({views.length})
              </label>
            )}
          </fieldset>
          <ConflictPicker legend="If a target collection exists" value={opts.conflict} onChange={(conflict) => patchOpts({ conflict })} />
        </div>

        {canCopySecurity && <SecuritySection plan={secNow?.plan ?? null} error={secNow?.error ?? null} value={security} onChange={setSecurity} />}

        <details className="cp-advanced">
          <summary>Advanced</summary>
          <div className="cp-fields">
            <label htmlFor="cp-batch">Batch size</label>
            <div className="cp-field">
              <input id="cp-batch" className={`input small mono cp-num ${batchSize === null ? 'invalid' : ''}`} type="number" min={1} max={MAX_BATCH} value={batch} onChange={(e) => setBatch(e.target.value)} />
              <span className="cp-hint">documents per write</span>
            </div>
            <label htmlFor="cp-at-once">Collections at once</label>
            <div className="cp-field">
              <input
                id="cp-at-once"
                className={`input small mono cp-num ${collectionsAtOnce === null ? 'invalid' : ''}`}
                type="number"
                min={1}
                max={MAX_COLLECTIONS_AT_ONCE}
                value={atOnce}
                onChange={(e) => setAtOnce(e.target.value)}
              />
              <span className="cp-hint">1 copies them one after the other and puts less load on the servers</span>
            </div>
          </div>
        </details>

        <div className="cp-hint">
          Not copied: {withSecurity ? '' : 'users, roles and '}system collections{systemColls.length > 0 && ` (${systemColls.join(', ')})`}.
          {opts.documents && ' Documents are written without checking the validation rules of the target, if your user may do that; otherwise the ones that break a rule are listed as failed.'}
        </div>

        {ready && checked.check.sameServer === 'unknown' && db === src.db && conflicts.length > 0 && (
          <div className="notice cp-msg">
            The servers do not tell whether both connections reach the same one. To find out, the copy briefly creates a small collection in {db} on the target. If it stays unclear, only "
            {COPY_CONFLICT_LABELS.merge}" is allowed for existing collections, so that the source cannot be overwritten.
          </div>
        )}
        {blocked.length > 0 && !problem && (
          <div className="notice cp-msg">
            <span>
              <b className="mono">{blocked.map((r) => r.target.trim()).join(', ')}</b> already {blocked.length === 1 ? 'exists' : 'exist'} in {db}. Rename the target, or choose what to do with
              existing collections.
            </span>
          </div>
        )}
        <ImpactNotice impact={impact} db={db} />
        {problem && <div className="error-text cp-msg">{problem}</div>}
        {error && (
          <div className="notice error cp-msg selectable" role="alert">
            {shownError(error)}
          </div>
        )}
      </div>
    </Modal>
  )
}

/** Paste copied collections / a copied database into a connection or database (runs as a job). */
export function openPasteDialog(req: PasteRequest): Promise<string | null> {
  return openModal<string | null>((close) => <PasteBody req={req} close={close} />)
}
