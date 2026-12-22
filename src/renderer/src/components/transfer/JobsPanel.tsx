import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import type { JobProgress } from '@shared/api'
import { api } from '../../lib/api'
import { announcement, elapsedMs, jobOutcome, jobPercent, jobText, remainingMs, remainingText, summary, timeText, trackJob } from '@shared/jobProgress'
import type { JobOutcome, JobTrack } from '@shared/jobProgress'
import { dismissJob, errorText, refreshCollections, refreshDatabases, toast, useStore } from '../../state/store'
import { Icon } from '../Icon'
import { jobMeta, Spinner } from './TransferDialogs'
import { useJobText } from '../sensitive/Sensitive'
import './transfer.css'

const refreshed = new Set<string>()
const fmt = (n: number): string => n.toLocaleString()

/** Failures shrink to one line after this long, so that the panel does not cover the tree for good. */
const COLLAPSE_AFTER_MS = 20_000
/** Once nothing runs any more, the panel closes by itself; the jobs stay one click away in the status bar. */
const CLOSE_AFTER_MS = { done: 5_000, failed: COLLAPSE_AFTER_MS + 5_000 }

const OUTCOME_ICON: Record<Exclude<JobOutcome, 'running'>, string> = { done: 'check', problems: 'warn', error: 'warn', cancelled: 'close' }
const OUTCOME_LABEL: Record<JobOutcome, string> = { running: 'Running', done: 'Finished', problems: 'Finished with problems', error: 'Failed', cancelled: 'Cancelled' }

function OutcomeIcon({ outcome }: { outcome: JobOutcome }): ReactElement {
  return (
    <span className="tr-state" role="img" aria-label={OUTCOME_LABEL[outcome]} title={OUTCOME_LABEL[outcome]}>
      {outcome === 'running' ? <Spinner size={14} /> : <Icon name={OUTCOME_ICON[outcome]} size={14} className={`tr-state-${outcome}`} />}
    </span>
  )
}

function Dismiss({ j }: { j: JobProgress }): ReactElement {
  return (
    <button className="btn ghost icon small" title="Dismiss" aria-label={`Dismiss ${j.title}`} onClick={() => dismissJob(j.jobId)}>
      <Icon name="close" size={13} />
    </button>
  )
}

function Job({ j, track, now }: { j: JobProgress; track: JobTrack; now: number }): ReactElement {
  const outcome = jobOutcome(j)
  const running = outcome === 'running'
  const failed = outcome === 'error' || outcome === 'problems'
  const [open, setOpen] = useState(false)
  /** The user's choice; without one, successes are one line at once and failures after a while. */
  const [expanded, setExpanded] = useState<boolean | null>(null)
  const [aged, setAged] = useState(false)
  const [busy, setBusy] = useState(false)
  const logRef = useRef<HTMLDivElement>(null)
  const m = jobMeta.get(j.jobId)
  const pct = jobPercent(j)
  const logCount = j.log?.length ?? 0
  const canReveal = !!m?.target && m.kind === 'export' && j.state === 'done'
  const full = running || (expanded ?? (canReveal || (failed && (!aged || open))))

  useEffect(() => {
    if (open && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [open, logCount])

  // Not while the pointer or the keyboard is in the card: someone is reading it.
  useEffect(() => {
    if (!failed || aged || busy) return
    const t = setTimeout(() => setAged(true), COLLAPSE_AFTER_MS)
    return () => clearTimeout(t)
  }, [failed, aged, busy])

  const cancel = (): void => {
    api.cancelJob(j.jobId).catch((e) => toast(`Could not cancel: ${errorText(e)}`, 'error'))
  }
  const shownText = useJobText()
  const text = shownText(m?.connId, jobText(j))

  if (!full)
    return (
      <div className="job tr-job tr-job-line">
        <button className="tr-job-expand" aria-expanded={false} title={`${j.title}\n${text}`} onClick={() => setExpanded(true)}>
          <OutcomeIcon outcome={outcome} />
          <b className="ellipsis">{j.title}</b>
          <span className={`ellipsis tr-line-text ${outcome === 'error' ? 'error-text' : 'muted'}`}>{text}</span>
        </button>
        <Dismiss j={j} />
      </div>
    )

  const left = remainingMs(j, track, now)
  const times = [timeText(elapsedMs(j, track, now)), left !== null && remainingText(left)].filter(Boolean).join(' · ')
  return (
    <div
      className="job tr-job"
      onPointerEnter={() => setBusy(true)}
      onPointerLeave={() => setBusy(false)}
      onFocus={() => setBusy(true)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setBusy(false)}
    >
      <div className="row">
        <OutcomeIcon outcome={outcome} />
        <b className="grow ellipsis" title={j.title}>
          {j.title}
        </b>
        {running ? (
          <button className="btn small" aria-label={`Cancel ${j.title}`} onClick={cancel}>
            Cancel
          </button>
        ) : (
          <>
            <button className="btn ghost icon small" title="Show as one line" aria-label={`Show ${j.title} as one line`} aria-expanded onClick={() => setExpanded(false)}>
              <Icon name="chevronDown" size={13} />
            </button>
            <Dismiss j={j} />
          </>
        )}
      </div>
      <div
        className={`progress tr-${outcome} ${running && pct === null ? 'indeterminate' : ''}`}
        role="progressbar"
        aria-label={j.title}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(pct === null ? {} : { 'aria-valuenow': pct })}
        aria-valuetext={running ? `${pct === null ? '' : `${pct} percent, `}${text}` : OUTCOME_LABEL[outcome]}
      >
        <div style={{ width: `${pct ?? (running ? 0 : 100)}%` }} />
      </div>
      {failed ? (
        <>
          <div className={`selectable tr-small tr-job-errmsg ${outcome === 'error' ? 'error-text' : ''}`}>{text}</div>
          {outcome === 'problems' && j.message && j.problem && <div className="muted selectable tr-small tr-job-result">{shownText(m?.connId, j.message)}</div>}
        </>
      ) : (
        <div className={`muted tr-small ${running ? 'ellipsis' : 'selectable tr-job-result'}`} title={text}>
          {text}
        </div>
      )}
      <div className="row tr-nums">
        <span className="grow">{times}</span>
        <span className="mono">{j.total ? `${fmt(j.done)} / ${fmt(j.total)}${running ? ` · ${pct}%` : ''}` : j.done ? fmt(j.done) : ''}</span>
      </div>
      {(logCount > 0 || canReveal) && (
        <div className="row tr-job-actions">
          {logCount > 0 && (
            <button className="btn ghost small" aria-expanded={open} onClick={() => setOpen(!open)}>
              <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
              Log ({logCount})
            </button>
          )}
          {logCount > 0 && (
            <button
              className="btn ghost small"
              title="Copy the title, result and every log line"
              onClick={() => {
                const head = [j.title, text, ...(outcome === 'problems' && j.message ? [j.message] : [])]
                const connIds = m ? [m.connId] : Object.keys(useStore.getState().live)
                void api.copyText([...head, '', ...(j.log ?? [])].join('\n'), { connIds }).then(() => toast('Log copied', 'success'), (e) => toast(errorText(e), 'error'))
              }}
            >
              <Icon name="copy" size={12} />
              Copy log
            </button>
          )}
          <span className="spacer" />
          {canReveal && (
            <button className="btn small" onClick={() => void api.revealPath(m.target!).catch((e) => toast(errorText(e), 'error'))}>
              <Icon name="folder" size={13} />
              Show in folder
            </button>
          )}
        </div>
      )}
      {open && logCount > 0 && (
        <div className="job-log" ref={logRef} tabIndex={0} role="log" aria-live="off" aria-label={`Log of ${j.title}`}>
          {shownText(m?.connId, j.log!.join('\n'))}
        </div>
      )}
    </div>
  )
}

/** Says to screen readers what the panel shows: start, quarters and end of each job. */
function useAnnouncements(jobs: Record<string, JobProgress>): { polite: string; urgent: string } {
  const shownText = useJobText()
  const seen = useRef<Record<string, JobProgress>>({})
  const [said, setSaid] = useState({ polite: '', urgent: '' })
  useEffect(() => {
    const polite: string[] = []
    const urgent: string[] = []
    for (const j of Object.values(jobs)) {
      const said = announcement(seen.current[j.jobId], j)
      const text = said && shownText(jobMeta.get(j.jobId)?.connId, said)
      if (text) (['error', 'problems'].includes(jobOutcome(j)) ? urgent : polite).push(text)
    }
    seen.current = jobs
    if (polite.length || urgent.length) setSaid((s) => ({ polite: polite.join('. ') || s.polite, urgent: urgent.join('. ') || s.urgent }))
  }, [jobs])
  return said
}

/** The background jobs: a button in the status bar, and above it the cards while something runs or was just finished. */
export function JobsPanel(): ReactElement {
  const jobs = useStore((s) => s.jobs)
  const list = Object.values(jobs)
  const running = list.some((j) => j.state === 'running')
  const said = useAnnouncements(jobs)
  const [open, setOpen] = useState(true)
  /** Opened by the user, or in use: it does not close by itself. */
  const [kept, setKept] = useState(false)
  const [inUse, setInUse] = useState(false)
  const known = useRef(new Set<string>())
  const tracks = useRef(new Map<string, JobTrack>())
  const [now, setNow] = useState(() => Date.now())
  for (const j of list) tracks.current.set(j.jobId, trackJob(tracks.current.get(j.jobId), j, Date.now()))

  useEffect(() => {
    if (!running) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [running])

  useEffect(() => {
    for (const id of tracks.current.keys()) if (!jobs[id]) tracks.current.delete(id)
    for (const j of Object.values(jobs)) {
      const m = jobMeta.get(j.jobId)
      if (m?.kind !== 'import' || j.state === 'running' || refreshed.has(j.jobId)) continue
      refreshed.add(j.jobId)
      if (!useStore.getState().live[m.connId]) continue
      void refreshDatabases(m.connId)
      void refreshCollections(m.connId, m.db)
    }
  }, [jobs])

  // A new job shows itself, also when the panel was closed before.
  useEffect(() => {
    const fresh = Object.keys(jobs).filter((id) => !known.current.has(id))
    known.current = new Set(Object.keys(jobs))
    if (!known.current.size) setKept(false)
    if (fresh.length) setOpen(true)
  }, [jobs])

  const finished = list.filter((j) => j.state !== 'running')
  const sum = summary(list)
  const closeAfter = running || kept || inUse || !open || !list.length ? null : sum.outcome === 'done' ? CLOSE_AFTER_MS.done : CLOSE_AFTER_MS.failed
  useEffect(() => {
    if (closeAfter === null) return
    const t = setTimeout(() => setOpen(false), closeAfter)
    return () => clearTimeout(t)
  }, [closeAfter, list.length])
  const toggle = (): void => {
    setKept(!open)
    setInUse(false)
    setOpen(!open)
  }
  return (
    <>
      <div className="tr-sr" role="status">
        {said.polite}
      </div>
      <div className="tr-sr" role="alert">
        {said.urgent}
      </div>
      {list.length > 0 && (
        <button className="tr-jobs-button" aria-expanded={open} title={open ? 'Hide the jobs' : 'Show the jobs'} onClick={toggle}>
          <OutcomeIcon outcome={sum.outcome} />
          {sum.text}
          <Icon name={open ? 'chevronDown' : 'chevronUp'} size={12} />
        </button>
      )}
      {list.length > 0 && open && (
        <section
          className="jobs tr-jobs"
          aria-label="Background jobs"
          onPointerEnter={() => setInUse(true)}
          onPointerLeave={() => setInUse(false)}
          onFocus={() => setInUse(true)}
          onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setInUse(false)}
        >
          {finished.length > 1 && (
            <div className="tr-jobs-head">
              <button className="btn small" onClick={() => finished.forEach((j) => dismissJob(j.jobId))}>
                Clear finished
              </button>
            </div>
          )}
          {list.map((j) => (
            <Job key={j.jobId} j={j} track={tracks.current.get(j.jobId)!} now={Math.max(now, j.endedAt ?? 0)} />
          ))}
        </section>
      )}
    </>
  )
}
