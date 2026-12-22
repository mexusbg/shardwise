import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import type { SyncResult } from '@shared/compareApi'
import { useStore } from '../../state/store'
import { Icon } from '../Icon'
import { compareApi } from './compareClient'
import { fmt, keyText } from './parts'
import { SensitiveCover, useShownError } from '../sensitive/Sensitive'

const SHOWN = 200

/** State of a sync or an export, with the documents that were skipped or refused by name. */
export function JobNotice({ jobId, connIds, scope, sync, onEnd, onAgain, onClose }: { jobId: string; connIds: string[]; scope: string; sync: boolean; onEnd?: () => void; onAgain?: () => void; onClose: () => void }): ReactElement | null {
  const live = useStore((s) => s.jobs[jobId])
  const shownError = useShownError(connIds, scope)
  // The status bar forgets finished jobs after a while; the result stays here until it is closed.
  const last = useRef(live)
  if (live) last.current = live
  const job = live ?? last.current
  const [result, setResult] = useState<SyncResult | null>(null)
  const [open, setOpen] = useState(false)
  const state = job?.state
  useEffect(() => {
    if (!state || state === 'running') return
    onEnd?.()
    if (sync) void compareApi.compareSyncResult(jobId).then(setResult, () => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId, state])
  if (!job) return null
  const what = sync ? 'Sync' : 'Export'
  const written = result && `Until then: ${fmt(result.inserted)} inserted, ${fmt(result.overwritten)} overwritten, ${fmt(result.deleted)} deleted`
  const text = state === 'running' || state === 'done' ? job.message : `${what} ${state === 'cancelled' ? 'cancelled' : `failed: ${job.error}`}${written ? `. ${written}` : ''}`
  const problems = result?.problems ?? []
  return (
    <div className={`notice cmp-job ${state === 'error' ? 'error' : state === 'done' && !job.problems ? 'ok' : ''}`} role="status">
      <div className="cmp-job-line">
        {state === 'running' && <span className="cmp-spinner" />}
        {state === 'done' && <Icon name={job.problems ? 'warn' : 'check'} size={14} />}
        <span className="grow selectable">{text && shownError(text)}</span>
        {problems.length > 0 && (
          <button className="btn small" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {open ? 'Hide' : 'Show'} skipped and refused
          </button>
        )}
        {state === 'running' ? (
          <button className="btn small" onClick={() => void compareApi.compareCancel(jobId)}>
            Cancel
          </button>
        ) : (
          <>
            {onAgain && (
              <button className="btn small" onClick={onAgain}>
                Compare again
              </button>
            )}
            <button className="btn ghost icon small" aria-label="Close this message" title="Close" onClick={onClose}>
              <Icon name="close" size={13} />
            </button>
          </>
        )}
      </div>
      {open && (
        <SensitiveCover connId={connIds} scope={scope}>
        <ul className="cmp-problems selectable" tabIndex={0} aria-label="Skipped and refused documents">
          {problems.slice(0, SHOWN).map((p, i) => (
            <li key={i}>
              <b>{p.kind === 'changed' ? 'Skipped' : 'Refused'}</b> {p.op}
              {p.coll ? ` in ${p.coll}` : ''} <span className="mono">{keyText(p.key)}</span>: {p.reason}
            </li>
          ))}
          {result && result.changed + result.refused > Math.min(SHOWN, problems.length) && <li className="muted">The first {fmt(Math.min(SHOWN, problems.length))} of {fmt(result.changed + result.refused)}</li>}
        </ul>
        </SensitiveCover>
      )}
    </div>
  )
}
