import { useMemo, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from 'react'
import type { ComparePairRow, CompareSetSummary } from '@shared/compareApi'
import type { PairChoice } from '@shared/compareSetup'
import { Icon } from '../Icon'
import { JobNotice } from './JobNotice'
import { count, fmt } from './parts'
import { Results } from './Results'
import { openSetSyncDialog } from './SyncDialog'

/** Which collections are compared with which. */
export function PairPicker({ pairs, targets, onChange }: { pairs: PairChoice[]; targets: string[]; onChange: (p: PairChoice[]) => void }): ReactElement {
  const on = pairs.filter((p) => p.on).length
  const extra = targets.filter((t) => !pairs.some((p) => p.target === t)).length
  const set = (i: number, p: Partial<PairChoice>): void => onChange(pairs.map((x, k) => (k === i ? { ...x, ...p } : x)))
  return (
    <div className="cmp-pairs" role="group" aria-label="Pairs of collections" tabIndex={0}>
      <table>
        <thead>
          <tr>
            <th>
              <input type="checkbox" aria-label="Tick all pairs" checked={on > 0 && on === pairs.length} onChange={(e) => onChange(pairs.map((p) => ({ ...p, on: e.target.checked && !!p.target })))} />
            </th>
            <th>Source collection ({fmt(on)} ticked)</th>
            <th>Target collection{extra ? ` (${fmt(extra)} without a partner)` : ''}</th>
          </tr>
        </thead>
        <tbody>
          {pairs.map((p, i) => (
            <tr key={p.source}>
              <td>
                <input type="checkbox" aria-label={`Compare ${p.source}`} checked={p.on} onChange={(e) => set(i, { on: e.target.checked })} />
              </td>
              <td className="mono">{p.source}</td>
              <td>
                <select className="select small" aria-label={`Target for ${p.source}`} value={p.target} onChange={(e) => set(i, { target: e.target.value, on: !!e.target.value })}>
                  <option value="">None</option>
                  {targets.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!pairs.length && <div className="cmp-list-empty muted">No collections in the source database</div>}
    </div>
  )
}

const STATE: Record<ComparePairRow['state'], string> = { waiting: 'Waiting', running: 'Comparing…', done: '', error: 'Failed', cancelled: 'Cancelled', source: 'Only in source', target: 'Only in target', skipped: 'Not compared' }

const differs = (r: ComparePairRow): number => (r.counts ? r.counts.different + r.counts.onlySource + r.counts.onlyTarget + r.counts.unpaired : 0)

/** Overview of all pairs; one can be opened, ticked ones can be synced. */
export function SetView({ set, onChanged, onAgain }: { set: CompareSetSummary; onChanged: () => void; onAgain: () => void }): ReactElement {
  const [open, setOpen] = useState<string | null>(null)
  const [off, setOff] = useState<ReadonlySet<string>>(new Set())
  const [syncJob, setSyncJob] = useState<string | null>(null)
  const [onlyDiff, setOnlyDiff] = useState(false)
  const can = (r: ComparePairRow): boolean => r.state === 'done' && !!r.counts && !r.counts.sameCollection && r.counts.different + r.counts.onlySource + r.counts.onlyTarget > 0
  const chosen = set.rows.filter((r) => can(r) && !off.has(r.jobId!))
  const able = set.rows.filter(can)
  const rows = useMemo(() => (onlyDiff ? set.rows.filter((r) => r.state !== 'done' || differs(r) || r.indexes || r.options) : set.rows), [set.rows, onlyDiff])
  const row = open ? set.rows.find((r) => r.jobId === open) : undefined
  const tick = (id: string, on: boolean): void => {
    const next = new Set(off)
    if (on) next.delete(id)
    else next.add(id)
    setOff(next)
  }
  const sync = async (): Promise<void> => {
    const id = await openSetSyncDialog(set, chosen)
    if (id) setSyncJob(id)
  }
  // Up and Down move between the names, which are the buttons that open a pair.
  const onKey = (e: ReactKeyboardEvent<HTMLElement>): void => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    const all = [...e.currentTarget.querySelectorAll<HTMLElement>('.cmp-open')]
    const at = all.indexOf(document.activeElement as HTMLElement)
    const next = all[at + (e.key === 'ArrowDown' ? 1 : -1)]
    if (at < 0 || !next) return
    e.preventDefault()
    next.focus()
  }

  if (row?.counts && row.state !== 'running')
    return (
      <>
        <div className="cmp-back">
          <button className="btn small" autoFocus onClick={() => setOpen(null)}>
            <Icon name="chevronLeft" size={13} /> All pairs
          </button>
          <b className="mono ellipsis">{row.source === row.target ? row.source : `${row.source} ⇄ ${row.target}`}</b>
        </div>
        <Results key={row.jobId} summary={row.counts} onChanged={onChanged} />
      </>
    )

  const num = (r: ComparePairRow, n: number | undefined): ReactElement => <td className={`cmp-n ${n ? 'some' : ''}`}>{r.counts ? fmt(n ?? 0) : ''}</td>
  return (
    <>
      <div className="cmp-line-top">
        <span>
          {count(set.rows.filter((r) => r.jobId).length, 'pair')}, {fmt(set.rows.filter((r) => r.state === 'done' && differs(r) > 0).length)} with differences
        </span>
        <label className="check">
          <input type="checkbox" checked={onlyDiff} onChange={(e) => setOnlyDiff(e.target.checked)} /> Hide equal pairs
        </label>
        <span className="spacer" />
        <button className="btn small" disabled={!chosen.length || set.state === 'running'} title={chosen.length ? undefined : 'Tick pairs with differences first'} onClick={() => void sync()}>
          <Icon name="refresh" size={13} /> Sync {count(chosen.length, 'pair')}…
        </button>
      </div>
      <div className="cmp-notices">
        {set.state === 'error' && <div className="notice error">Comparison failed: {set.error}</div>}
        {set.state === 'cancelled' && <div className="notice">Cancelled. Pairs that were finished can be opened and synced.</div>}
        {syncJob && <JobNotice key={syncJob} jobId={syncJob} sync onEnd={onChanged} onAgain={onAgain} onClose={() => setSyncJob(null)} />}
      </div>
      <div className="cmp-set" onKeyDown={onKey}>
        <table>
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  aria-label="Tick all pairs with differences"
                  disabled={!able.length}
                  checked={able.length > 0 && chosen.length === able.length}
                  onChange={(e) => setOff(e.target.checked ? new Set() : new Set(able.map((r) => r.jobId!)))}
                />
              </th>
              <th>Collection</th>
              <th className="cmp-n">Different</th>
              <th className="cmp-n">Only in source</th>
              <th className="cmp-n">Only in target</th>
              <th className="cmp-n">Not paired</th>
              <th className="cmp-n">Identical</th>
              <th className="cmp-n" title="Differences of indexes and collection options">
                Indexes, options
              </th>
              <th>State</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const name = r.source === r.target || !r.target ? r.source : !r.source ? r.target : `${r.source} ⇄ ${r.target}`
              const c = r.counts
              return (
                <tr key={r.jobId ?? `${name}-${i}`}>
                  <td>{can(r) && <input type="checkbox" aria-label={`Tick ${name}`} checked={!off.has(r.jobId!)} onChange={(e) => tick(r.jobId!, e.target.checked)} />}</td>
                  <td className="mono">
                    {c && r.state !== 'running' && r.state !== 'waiting' ? (
                      <button className="cmp-open" title="Open this pair" onClick={() => setOpen(r.jobId!)}>
                        {name}
                      </button>
                    ) : (
                      name
                    )}
                  </td>
                  {num(r, c?.different)}
                  {num(r, c?.onlySource)}
                  {num(r, c?.onlyTarget)}
                  {num(r, c?.unpaired)}
                  <td className="cmp-n">{c ? fmt(c.identical) : ''}</td>
                  {r.state === 'done' ? num(r, (r.indexes ?? 0) + (r.options ?? 0)) : <td />}
                  <td className={r.state === 'error' ? 'error-text' : 'muted'}>
                    {r.state === 'done' ? (c?.stale ? 'Synced or edited since' : c && !differs(r) ? 'Equal' : '') : STATE[r.state]}
                    {r.documents !== undefined ? `, about ${count(r.documents, 'document')}. Use Copy to bring it over` : ''}
                    {r.error ? `: ${r.error}` : ''}
                    {r.note ? ` ${r.note}` : ''}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </>
  )
}
