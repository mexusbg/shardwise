import { useState } from 'react'
import type { ReactElement } from 'react'
import type { ComparePairRow, CompareSetSummary, CompareSummary, SetSyncRequest, SyncDirection, SyncOptions, SyncPlan, SyncRequest } from '@shared/compareApi'
import { pickOf, tickedCount, totalTicked } from '@shared/compareSelection'
import type { Selections } from '@shared/compareSelection'
import { confirmedOf, planFor } from '@shared/compareSync'
import type { HeldPlan } from '@shared/compareSync'
import { connName, errorText, isConnReadOnly, READ_ONLY_HINT } from '../../state/store'
import { Icon } from '../Icon'
import { Modal, openModal } from '../Modal'
import { openSaveTaskDialog } from '../tasks/SaveTaskDialog'
import { compareApi } from './compareClient'
import { Choice, confirmWrite, count, fmt, keyText, Ns, valueText } from './parts'
import { SensitiveCover, useShownError } from '../sensitive/Sensitive'

/** What is synced: one comparison (with ticked documents, if any) or chosen pairs of a set. */
type Job = { kind: 'one'; summary: CompareSummary; ticked: Selections; /** Ticks that a change of the filter took away. */ dropped: number } | { kind: 'set'; set: CompareSetSummary; rows: ComparePairRow[] }

const total = (plans: SyncPlan[], k: 'inserts' | 'updates' | 'deletes' | 'leftAlone'): number => plans.reduce((n, p) => n + p[k], 0)

/** Collections in which every match value is looked for without an index. */
function SlowNote({ plans }: { plans: SyncPlan[] }): ReactElement | null {
  const names = [...new Set(plans.flatMap((p) => p.noIndex ?? []).map((n) => `${n.db}.${n.coll}`))]
  if (!names.length) return null
  return (
    <div className="notice">
      The match fields have no index in {names.join(', ')}. This sync searches there for every document it inserts or deletes and can take long. An index on the match fields makes it fast.
    </div>
  )
}

function ConfirmText({ plans, overwrite, bypass }: { plans: SyncPlan[]; overwrite: SyncOptions['overwrite']; bypass: boolean }): ReactElement {
  const [ins, upd, del] = [total(plans, 'inserts'), total(plans, 'updates'), total(plans, 'deletes')]
  const { into, from } = plans[0]
  const many = plans.length > 1
  const emptied = plans.filter((p) => p.fromEmpty && p.deletes)
  return (
    <>
      <div>
        Write to <Ns side={many ? { connId: into.connId, db: into.db } : into} /> with the documents of <Ns side={many ? { connId: from.connId, db: from.db } : from} />:
      </div>
      <ul className="cmp-confirm-list">
        {ins > 0 && (
          <li>
            <b>Insert</b> {count(ins, 'document')}
          </li>
        )}
        {upd > 0 && (
          <li>
            <b>Overwrite</b> {count(upd, 'document')} ({overwrite === 'set' ? 'only the fields that differ' : 'the whole document'})
          </li>
        )}
        {del > 0 && (
          <li className="error-text">
            <b>Delete</b> {count(del, 'document')} from <Ns side={many ? { connId: into.connId, db: into.db } : into} />
          </li>
        )}
      </ul>
      {emptied.length > 0 && (
        <div className="notice error">
          <b>{emptied.length === 1 ? `${emptied[0].from.db}.${emptied[0].from.coll} has no documents to give.` : `${fmt(emptied.length)} collections have no documents to give: ${emptied.map((p) => p.from.coll).join(', ')}.`}</b> Everything that was compared on the receiving side is deleted. Check first that this is on purpose.
        </div>
      )}
      {many && (
        <div className="cmp-plan-ops">
          <table>
            <thead>
              <tr>
                <th>Collection in {into.db}</th>
                <th>Insert</th>
                <th>Overwrite</th>
                <th>Delete</th>
              </tr>
            </thead>
            <tbody>
              {plans.map((p) => (
                <tr key={p.into.coll}>
                  <td className="mono">{p.into.coll}</td>
                  <td>{fmt(p.inserts)}</td>
                  <td>{fmt(p.updates)}</td>
                  <td className={p.deletes ? 'error-text' : ''}>{fmt(p.deletes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <SlowNote plans={plans} />
      {bypass && <div>Validation rules of the receiving collection are not applied.</div>}
      <div className="muted">Every document is read again just before it is written. One that changed since the comparison is skipped and named in the result.</div>
    </>
  )
}

type Request = { kind: 'one'; sync: SyncRequest } | { kind: 'set'; sync: SetSyncRequest }

function SyncBody({ job, scope: tabId, close }: { job: Job; scope: string; close: (jobId: string | null) => void }): ReactElement {
  const ticked = job.kind === 'one' ? totalTicked(job.ticked) : 0
  const [scope, setScope] = useState<'all' | 'ticked'>(ticked ? 'ticked' : 'all')
  const sides = job.kind === 'one' ? job.summary.request : { source: { ...job.set.request.source, coll: '' }, target: { ...job.set.request.target, coll: '' } }
  const have = (cat: 'onlySource' | 'onlyTarget' | 'different'): number => {
    if (job.kind === 'set') return job.rows.reduce((n, r) => n + (r.counts?.[cat] ?? 0) - (r.counts?.settled[cat] ?? 0), 0)
    if (scope === 'ticked') return tickedCount(job.ticked[cat])
    const { summary: s } = job
    return s[cat] - s.settled[cat] - (cat === 'different' ? s.idOnly : s.outsideFilter[cat])
  }
  const [direction, setDirection] = useState<SyncDirection>(isConnReadOnly(sides.target.connId) && !isConnReadOnly(sides.source.connId) ? 'targetToSource' : 'sourceToTarget')
  const s2t = direction === 'sourceToTarget'
  const missing = have(s2t ? 'onlySource' : 'onlyTarget')
  const extra = have(s2t ? 'onlyTarget' : 'onlySource')
  const different = have('different')
  const [insert, setInsert] = useState(true)
  const [del, setDel] = useState(false)
  const [overwriteOn, setOverwriteOn] = useState(ticked > 0 || missing === 0)
  const [mode, setMode] = useState<'set' | 'replace'>('set')
  const [bypass, setBypass] = useState(false)
  const [emptySource, setEmptySource] = useState(false)
  const [held, setHeld] = useState<HeldPlan<Request> | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const connIds = [sides.source.connId, sides.target.connId]
  const shownError = useShownError(connIds, tabId)

  const [from, into] = s2t ? [sides.source, sides.target] : [sides.target, sides.source]
  const readOnly = isConnReadOnly(into.connId)
  const options: SyncOptions = {
    direction,
    insertMissing: insert && missing > 0,
    deleteExtra: del && extra > 0,
    overwrite: overwriteOn && different > 0 ? mode : 'none',
    ...(bypass && { bypassValidation: true })
  }
  const nothing = !options.insertMissing && !options.deleteExtra && options.overwrite === 'none'
  const change = (fn: () => void): void => {
    fn()
    setHeld(null)
    setError(null)
  }
  const jobIds = job.kind === 'set' ? job.rows.flatMap((r) => r.jobId ?? []) : []
  const request: Request =
    job.kind === 'one'
      ? { kind: 'one', sync: { ...options, compareJobId: job.summary.jobId, ...(scope === 'ticked' && { pick: pickOf(job.ticked) }) } }
      : { kind: 'set', sync: { ...options, setJobId: job.set.jobId, jobIds } }
  const plans = planFor(held, request)?.plans ?? null

  /** Runs with the buttons off and errors shown here. */
  const guarded = async <T,>(fn: () => Promise<T>): Promise<T | null> => {
    setBusy(true)
    setError(null)
    try {
      return await fn()
    } catch (e) {
      setError(errorText(e))
      return null
    } finally {
      setBusy(false)
    }
  }
  const getPlans = async (): Promise<HeldPlan<Request>> => {
    const h = { request, plans: request.kind === 'one' ? [await compareApi.compareSyncPlan(request.sync)] : await compareApi.compareSetPlan(request.sync) }
    setHeld(h)
    return h
  }

  const saveTask = async (): Promise<void> => {
    const compare =
      job.kind === 'one' ? job.summary.request : { ...job.set.request.base, source: { ...job.set.request.source, coll: '', filter: {} }, target: { ...job.set.request.target, coll: '', filter: {} } }
    const every = job.kind === 'set' && !job.set.request.pairs && job.set.rows.filter((r) => r.jobId).length === job.rows.length
    const set = job.kind === 'set' ? (every ? {} : { pairs: job.rows.map((r) => ({ source: r.source!, target: r.target! })) }) : undefined
    const name = (s: { db: string; coll: string }): string => (s.coll ? `${s.db}.${s.coll}` : s.db)
    if (await openSaveTaskDialog({ kind: 'compareSync', request: { compare, sync: { ...options, ...(options.deleteExtra && emptySource && { emptySource }) }, dryRun: false, ...(set && { set }) } }, `Sync ${name(from)} → ${name(into)}`)) close(null)
  }

  const run = async (): Promise<void> => {
    // From here on only the plan and the request it was made for count, not what the dialog shows.
    const h = planFor(held, request) ?? (await guarded(getPlans))
    if (!h) return
    const p = h.plans
    const o = h.request.sync
    const act = p.filter((x) => x.inserts || x.updates || x.deletes)
    if (!act.length) return setError('There is nothing to write with these choices')
    const deletes = total(p, 'deletes')
    const ok = await confirmWrite({
      title: 'Confirm sync',
      danger: deletes > 0,
      confirmLabel: deletes ? `Sync and delete ${fmt(deletes)}` : 'Sync now',
      message: <ConfirmText plans={act} overwrite={o.overwrite} bypass={!!o.bypassValidation} />
    })
    if (!ok) return
    const confirmed = p.map((x) => confirmedOf(o, x))
    const r = h.request
    const id = await guarded(() => (r.kind === 'one' ? compareApi.compareSyncStart({ ...r.sync, confirmed: confirmed[0] }) : compareApi.compareSetSyncStart({ ...r.sync, confirmed })))
    if (id) close(id)
  }

  const action = (o: { on: boolean; n: number; set: (v: boolean) => void; label: string; text: string; danger?: boolean; extra?: ReactElement }): ReactElement => (
    <div className={`cmp-sync-action ${o.n ? '' : 'disabled'} ${o.danger ? 'danger' : ''}`}>
      <label className="grow">
        <input type="checkbox" checked={o.on && o.n > 0} disabled={!o.n} onChange={(e) => change(() => o.set(e.target.checked))} />
        <span>
          <b>{o.label}</b> <span className="muted">{o.text}</span>
        </span>
      </label>
      {o.extra}
    </div>
  )

  const left = plans ? total(plans, 'leftAlone') : 0
  const sample = plans?.length === 1 ? plans[0].sample : []
  return (
    <Modal
      title={job.kind === 'one' ? 'Sync collections' : `Sync ${count(job.rows.length, 'pair')} of collections`}
      icon="compare"
      width={640}
      onClose={() => close(null)}
      footer={
        <>
          <button className="btn" onClick={() => void guarded(getPlans)} disabled={busy || nothing} title="Count what would be written, without writing">
            <Icon name="view" size={13} /> Dry run
          </button>
          <button className="btn" onClick={() => void saveTask()} disabled={busy || nothing || scope === 'ticked'} title={scope === 'ticked' ? 'A task syncs all differences, not ticked documents' : 'Compare and sync again later, or on a schedule'}>
            <Icon name="tasks" size={13} /> Save as task…
          </button>
          <span className="spacer" />
          <button className="btn" onClick={() => close(null)}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || nothing || readOnly} title={readOnly ? READ_ONLY_HINT : undefined} onClick={() => void run()}>
            Sync…
          </button>
        </>
      }
    >
      <fieldset className="cmp-sync" disabled={busy}>
        {job.kind === 'one' && job.dropped > 0 && (
          <div className="notice">
            {fmt(job.dropped)} document{job.dropped === 1 ? ' is' : 's are'} no longer ticked, because the filter of the list was changed. {scope === 'ticked' ? 'Only what is still ticked is synced.' : 'This sync is for all differences.'}
          </div>
        )}
        {ticked > 0 && (
          <Choice
            label="What to sync"
            value={scope}
            options={[
              { id: 'ticked', label: `Ticked documents (${fmt(ticked)})` },
              { id: 'all', label: 'All differences' }
            ]}
            onChange={(v) => change(() => setScope(v))}
          />
        )}
        <Choice
          label="Direction"
          value={direction}
          options={[
            { id: 'sourceToTarget', label: 'Source → Target' },
            { id: 'targetToSource', label: 'Target → Source' }
          ]}
          onChange={(v) => change(() => setDirection(v))}
        />
        <div className="cmp-sync-flow">
          <Ns side={from} />
          <Icon name="chevronRight" size={14} />
          <b className="cmp-sync-into">
            <Ns side={into} />
          </b>
        </div>
        {readOnly && <div className="notice error">{connName(into.connId)} is a read-only connection. {READ_ONLY_HINT}</div>}

        <div className="cmp-sync-actions">
          {action({ on: insert, n: missing, set: setInsert, label: 'Insert missing', text: `${count(missing, 'document')} only in the ${s2t ? 'source' : 'target'}` })}
          {action({
            on: overwriteOn,
            n: different,
            set: setOverwriteOn,
            label: 'Overwrite different',
            text: count(different, 'document'),
            extra: (
              <select className="select small" aria-label="How to overwrite" value={mode} disabled={!overwriteOn || !different} onChange={(e) => change(() => setMode(e.target.value as 'set' | 'replace'))}>
                <option value="set">Only the fields that differ</option>
                <option value="replace">The whole document</option>
              </select>
            )
          })}
          {action({ on: del, n: extra, set: setDel, danger: true, label: 'Delete extra', text: `${count(extra, 'document')} only in the ${s2t ? 'target' : 'source'}` })}
        </div>
        <label className="check" title="Without this, documents the validation rules refuse are not written and named in the result">
          <input type="checkbox" checked={bypass} onChange={(e) => change(() => setBypass(e.target.checked))} /> Also write documents that the validation rules refuse
        </label>

        {options.deleteExtra && scope === 'all' && (
          <label className="check" title="Without this, a run stops when there is nothing to compare with">
            <input type="checkbox" checked={emptySource} onChange={(e) => setEmptySource(e.target.checked)} /> Saved task: delete everything when the {s2t ? 'source' : 'target'} has no documents
          </label>
        )}

        {options.overwrite === 'set' && <div className="muted">Fields that are ignored or not chosen stay as they are, also inside objects and lists that are missing on the other side.</div>}
        {options.overwrite === 'replace' && <div className="muted">Ignored fields are overwritten too. Every document keeps its _id.</div>}
        {error && <div className="notice error">{shownError(error)}</div>}

        {plans && (
          <div className="cmp-plan" role="status">
            <b>Dry run, nothing was written</b>
            <div className="cmp-plan-counts">
              <span>{fmt(total(plans, 'inserts'))} inserts</span>
              <span>{fmt(total(plans, 'updates'))} overwrites</span>
              <span className={total(plans, 'deletes') ? 'error-text' : ''}>{fmt(total(plans, 'deletes'))} deletes</span>
              {left > 0 && (
                <span className="muted" title="They exist on the other side outside its filter, or only their _id differs">
                  {fmt(left)} left alone
                </span>
              )}
            </div>
            <SlowNote plans={plans} />
            {sample.length > 0 && (
              <SensitiveCover connId={connIds} scope={tabId}>
              <div className="cmp-plan-ops selectable" tabIndex={0} role="group" aria-label="First operations">
                {sample.map((o, i) => (
                  <div key={i} className={`cmp-op op-${o.op}`}>
                    <span className="cmp-op-kind">{o.op}</span>
                    <span className="mono ellipsis">{keyText(o.key)}</span>
                    {o.update && <span className="mono muted ellipsis cmp-op-upd">{valueText(o.update)}</span>}
                  </div>
                ))}
                {total(plans, 'inserts') + total(plans, 'updates') + total(plans, 'deletes') > sample.length && <div className="muted">The first {sample.length} operations</div>}
              </div>
              </SensitiveCover>
            )}
          </div>
        )}
      </fieldset>
    </Modal>
  )
}

/** Choose direction and actions, look at a dry run, confirm, start. Resolves with the sync job id. */
export const openSyncDialog = (summary: CompareSummary, scope: string, ticked: Selections = {}, dropped = 0): Promise<string | null> => openModal<string | null>((close) => <SyncBody job={{ kind: 'one', summary, ticked, dropped }} scope={scope} close={close} />)
export const openSetSyncDialog = (set: CompareSetSummary, scope: string, rows: ComparePairRow[]): Promise<string | null> => openModal<string | null>((close) => <SyncBody job={{ kind: 'set', set, rows }} scope={scope} close={close} />)
