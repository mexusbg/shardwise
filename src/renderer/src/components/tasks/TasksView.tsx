import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import type { ExportMark, JobProgress } from '@shared/api'
import { HIDDEN_VALUE, withoutQuotedValues } from '@shared/sensitive'
import { deletesText } from '@shared/taskRules'
import { scheduleText } from '@shared/taskSchedule'
import { TASK_KIND_LABELS } from '@shared/tasksApi'
import type { TaskInfo, TaskRun, TaskRunStatus, TaskTrigger } from '@shared/tasksApi'
import { api, onEvent } from '../../lib/api'
import { errorText, toast, useStore } from '../../state/store'
import type { ToolTab } from '../../state/store'
import { Icon } from '../Icon'
import { confirmDialog, promptDialog } from '../Modal'
import { showMenu } from '../ContextMenu'
import { describe } from './describeTask'
import { exportTasks, importTasks } from './TaskImportDialog'
import { formatWhen, openEditTaskDialog, TASK_KIND_ICONS } from './SaveTaskDialog'
import { onTasksChanged, tasksApi } from './tasksClient'
import { isConnSensitive, SensitiveBar, useRevealed, useSensitive } from '../sensitive/Sensitive'
import './tasks.css'
import { fmtDateTime } from '../../lib/datetime'

const onceText = (d: Date): string => fmtDateTime(d, false)

const fmt = (n: number): string => n.toLocaleString()

const STATUS_LABEL: Record<TaskRunStatus, string> = { running: 'Running', success: 'Succeeded', problems: 'With problems', error: 'Failed', cancelled: 'Cancelled', skipped: 'Skipped' }
const STATUS_ICON: Record<TaskRunStatus, string> = { running: 'play', success: 'check', problems: 'warn', error: 'warn', cancelled: 'close', skipped: 'chevronRight' }
const TRIGGER_LABEL: Record<TaskTrigger, string> = { manual: 'Manual', schedule: 'Scheduled', catchUp: 'Catch-up', chain: 'After a task' }

function relTime(d: Date, now: number): string {
  const diff = d.getTime() - now
  const abs = Math.abs(diff)
  const m = Math.round(abs / 60_000)
  if (abs < 45_000) return diff >= 0 ? 'in a moment' : 'just now'
  const s = m < 60 ? `${m} min` : m < 60 * 24 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`
  return diff >= 0 ? `in ${s}` : `${s} ago`
}

/** For moments that are over: the clock of the list is up to half a minute behind and must not turn them into the future. */
const ago = (d: Date, now: number): string => relTime(d, Math.max(now, d.getTime() + 1))

function duration(r: TaskRun): string {
  if (!r.endedAt) return ''
  const ms = r.endedAt.getTime() - r.startedAt.getTime()
  if (ms < 1000) return `${ms} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`
}

function StatusBadge({ status, title }: { status: TaskRunStatus; title?: string }): ReactElement {
  return (
    <span className={`tk-badge tks-${status}`} title={title}>
      <Icon name={STATUS_ICON[status]} size={10} />
      {STATUS_LABEL[status]}
    </span>
  )
}

function Switch({ on, onChange, title }: { on: boolean; onChange: (v: boolean) => void; title: string }): ReactElement {
  return (
    <button
      className={`tk-switch ${on ? 'on' : ''}`}
      role="switch"
      aria-checked={on}
      title={title}
      onClick={(e) => {
        e.stopPropagation()
        onChange(!on)
      }}
    >
      <span />
    </button>
  )
}

function Progress({ job, step }: { job?: JobProgress; step: string }): ReactElement {
  const pct = job?.total ? Math.min(100, (job.done / job.total) * 100) : 0
  return (
    <div className="tk-progress">
      <div className={`progress ${job?.total ? '' : 'indeterminate'}`}>
        <div style={{ width: `${pct}%` }} />
      </div>
      <span className="ellipsis faint tk-small">
        {job?.message ?? step}
        {job?.total ? ` · ${fmt(job.done)} / ${fmt(job.total)}` : ''}
      </span>
    </div>
  )
}

/** Where an incremental export goes on, with a way to start again. */
function ExportPosition({ taskId, hidden, runs, busy }: { taskId: string; hidden: boolean; runs: number; busy: boolean }): ReactElement {
  const [marks, setMarks] = useState<ExportMark[] | null>(null)
  useEffect(() => {
    let live = true
    api.exportMarks(taskId).then(
      (m) => live && setMarks(m),
      () => live && setMarks([])
    )
    return () => {
      live = false
    }
  }, [taskId, runs, busy])
  const reset = async (): Promise<void> => {
    const ok = await confirmDialog({ title: 'Start again?', message: 'The next run exports every document again. Files of earlier runs are kept.', confirmLabel: 'Start again' })
    if (!ok) return
    try {
      await api.resetExportMarks(taskId)
      setMarks([])
    } catch (e) {
      toast(errorText(e), 'error')
    }
  }
  return (
    <>
      <dt>Exported up to</dt>
      <dd className="selectable">
        {!marks?.length ? 'Nothing yet: the next run exports everything' : marks.map((m) => <div key={m.ns}>{`${m.ns}: ${m.field} ${hidden ? HIDDEN_VALUE : m.value} (${fmtDateTime(m.at, false)})`}</div>)}
        {!!marks?.length && (
          <button className="btn ghost small" disabled={busy} onClick={() => void reset()}>
            Start again…
          </button>
        )}
      </dd>
    </>
  )
}

export function TasksView({ tab }: { tab: ToolTab }): ReactElement {
  const connections = useStore((s) => s.connections)
  const live = useStore((s) => s.live)
  const thisConfig = live[tab.connId]?.configId
  const [tasks, setTasks] = useState<TaskInfo[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [onlyThis, setOnlyThis] = useState(false)
  const [runs, setRuns] = useState<TaskRun[]>([])
  const [openRun, setOpenRun] = useState<string | null>(null)
  const [jobs, setJobs] = useState<Record<string, JobProgress>>({})
  const [now, setNow] = useState(() => Date.now())
  const [paused, setPaused] = useState(false)
  /** Ticked for "Run one after another" and the other actions on several tasks, in the order they were ticked. */
  const [picked, setPicked] = useState<string[]>([])
  const [stopOnError, setStopOnError] = useState(true)
  const [folded, setFolded] = useState<Set<string>>(new Set())
  const selectedRef = useRef<string | null>(null)
  selectedRef.current = selectedId

  const names = useMemo(() => new Map(connections.map((c) => [c.id, c])), [connections])

  const load = useCallback(async (): Promise<void> => {
    try {
      const [list, hold] = await Promise.all([tasksApi.tasksList(), tasksApi.tasksPaused()])
      setTasks(list)
      setPaused(hold)
      setPicked((p) => (p.every((id) => list.some((t) => t.id === id)) ? p : p.filter((id) => list.some((t) => t.id === id))))
      setError(null)
    } catch (e) {
      setError(errorText(e))
    }
  }, [])

  const loadRuns = useCallback(async (id: string | null): Promise<void> => {
    if (!id) return setRuns([])
    try {
      const list = await tasksApi.tasksRuns(id)
      if (selectedRef.current === id) setRuns(list)
    } catch {
      if (selectedRef.current === id) setRuns([])
    }
  }, [])

  useEffect(() => {
    void load()
    let timer: ReturnType<typeof setTimeout> | null = null
    // Events are coalesced; remember whether any of them touched the selected task's runs.
    let runsChanged = false
    const off = onTasksChanged((e) => {
      if (!e.taskId || e.taskId === selectedRef.current) runsChanged = true
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        void load()
        if (runsChanged) void loadRuns(selectedRef.current)
        runsChanged = false
      }, 120)
    })
    const offJob = onEvent('job:progress', (p) => setJobs((j) => ({ ...j, [p.jobId]: p })))
    const clock = setInterval(() => setNow(Date.now()), 30_000)
    return () => {
      off()
      offJob()
      clearInterval(clock)
      if (timer) clearTimeout(timer)
    }
  }, [load, loadRuns])

  const shown = useMemo(() => (tasks ?? []).filter((t) => !onlyThis || (thisConfig && t.configIds.includes(thisConfig))), [tasks, onlyThis, thisConfig])

  useEffect(() => {
    if (!tasks) return
    if (!selectedId || !shown.some((t) => t.id === selectedId)) setSelectedId(shown[0]?.id ?? null)
  }, [tasks, shown, selectedId])

  useEffect(() => {
    setOpenRun(null)
    void loadRuns(selectedId)
  }, [selectedId, loadRuns])

  /** Tasks without a folder first, then the folders by name. */
  const groups = useMemo(() => {
    const by = new Map<string, TaskInfo[]>()
    for (const t of shown) by.set(t.folder ?? '', [...(by.get(t.folder ?? '') ?? []), t])
    return [...by].sort(([a], [b]) => a.localeCompare(b))
  }, [shown])
  const nameOf = (id: string): string => tasks?.find((t) => t.id === id)?.name ?? 'a deleted task'
  const queued = (tasks ?? []).filter((t) => t.queued).length

  const selected = shown.find((t) => t.id === selectedId) ?? null
  const { hidden } = useSensitive(selected?.configIds ?? [], tab.id)
  const revealed = useRevealed((s) => !!s[tab.id])
  const shownText = (text: string): string => (hidden ? withoutQuotedValues(text) : text)

  const act = async (fn: () => Promise<unknown>, ok?: string): Promise<void> => {
    try {
      await fn()
      if (ok) toast(ok, 'success')
    } catch (e) {
      toast(errorText(e), 'error')
    }
  }

  const runNow = (t: TaskInfo): Promise<void> => act(() => tasksApi.tasksRunNow(t.id))
  const cancel = (t: TaskInfo): Promise<void> => act(() => tasksApi.tasksCancel(t.id))
  const toggle = async (t: TaskInfo, enabled: boolean): Promise<void> => {
    // Enabling a task that deletes needs the agreement: the dialog asks for it.
    if (enabled && t.agreement && t.agreement !== 'given') return void edit({ ...t, enabled: true })
    await act(() => tasksApi.tasksUpdate(t.id, { enabled }))
  }
  const pick = (id: string): void => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]))
  const runPicked = (): Promise<void> =>
    act(async () => {
      await tasksApi.tasksRunMany(picked, { stopOnError })
      setPicked([])
    })
  const movePicked = async (): Promise<void> => {
    const folder = await promptDialog({ title: 'Move to folder', label: 'Folder (leave empty for none)', initial: tasks?.find((t) => t.id === picked[0])?.folder ?? '', confirmLabel: 'Move' })
    if (folder === null) return
    await act(async () => {
      for (const id of picked) await tasksApi.tasksUpdate(id, { folder: folder.trim() })
      setPicked([])
    })
  }
  const hold = (on: boolean): Promise<void> => act(() => tasksApi.tasksSetPaused(on))
  const edit = async (t: TaskInfo): Promise<void> => {
    if (await openEditTaskDialog(t)) void load()
  }
  const duplicate = (t: TaskInfo): Promise<void> =>
    act(async () => {
      const copy = await tasksApi.tasksDuplicate(t.id)
      setSelectedId(copy.id)
    }, 'Task duplicated (disabled until you enable it)')
  const remove = async (t: TaskInfo): Promise<void> => {
    const ok = await confirmDialog({
      title: 'Delete task',
      danger: true,
      confirmLabel: 'Delete',
      message: (
        <>
          Delete <b>{t.name}</b> and its run history?{t.running ? ' The current run is cancelled.' : ''}
          {tasks?.some((x) => x.after === t.id) ? ` Tasks that run after it stay, but no longer start by themselves: ${tasks.filter((x) => x.after === t.id).map((x) => x.name).join(', ')}.` : ''} Files and data it produced are kept.
        </>
      )
    })
    if (ok) await act(() => tasksApi.tasksDelete(t.id))
  }

  const connLabel = (ids: string[]): ReactNode =>
    ids.map((id, i) => {
      const c = names.get(id)
      return (
        <span key={id} className={`tk-conn ${c ? '' : 'missing'}`} title={c ? c.name : 'This saved connection was deleted'}>
          {i > 0 && <span className="faint"> · </span>}
          {c?.color && <span className="tk-conn-dot" style={{ background: c.color }} />}
          {c ? c.name : 'Deleted connection'}
        </span>
      )
    })

  const header = (
    <div className="tk-head">
      <Icon name="tasks" size={16} className="tk-head-icon" />
      <span className="tk-title">Tasks</span>
      {tasks && <span className="badge">{shown.length}</span>}
      <span className="spacer" />
      {thisConfig && (tasks?.length ?? 0) > 0 && (
        <div className="segmented small">
          <button className={!onlyThis ? 'on' : ''} onClick={() => setOnlyThis(false)}>
            All
          </button>
          <button className={onlyThis ? 'on' : ''} onClick={() => setOnlyThis(true)}>
            This connection
          </button>
        </div>
      )}
      <button className="btn ghost icon small" title="Refresh" aria-label="Refresh" onClick={() => void load()}>
        <Icon name="refresh" size={14} />
      </button>
      <button
        className="btn ghost icon small"
        title="More"
        aria-label="More"
        aria-haspopup="menu"
        onClick={(e) =>
          showMenu(e, [
            { label: 'Import tasks…', icon: 'import', onClick: () => void importTasks() },
            { label: 'Export all tasks…', icon: 'export', disabled: !tasks?.length, onClick: () => void exportTasks([]) },
            { separator: true },
            { label: 'Hold all schedules', checked: paused, onClick: () => void hold(!paused) }
          ])
        }
      >
        <Icon name="more" size={14} />
      </button>
    </div>
  )

  if (error && !tasks)
    return (
      <div className="tk">
        {header}
        <div className="tk-empty">
          <div className="notice error">{error}</div>
        </div>
      </div>
    )

  if (tasks && !tasks.length)
    return (
      <div className="tk">
        {header}
        <div className="tk-empty">
          <div className="tk-empty-icon">
            <Icon name="tasks" size={30} />
          </div>
          <h3>No tasks yet</h3>
          <p className="muted">
            A task is a saved job you can run again with one click or on a schedule. Set a job up as usual, then click <b>Save as task…</b> instead of starting it:
          </p>
          <ul className="tk-empty-list">
            <li>
              <Icon name="export" size={13} />
              <span>
                <b>Export</b> and <b>Import</b> dialogs
              </span>
            </li>
            <li>
              <Icon name="compare" size={13} />
              <span>
                <b>Compare &amp; sync</b>, from the Sync dialog
              </span>
            </li>
            <li>
              <Icon name="sql" size={13} />
              <span>
                <b>Migrate to SQL</b> and <b>Import from SQL</b>
              </span>
            </li>
            <li>
              <Icon name="mask" size={13} />
              <span>
                <b>Data masking</b>, from the run dialog, and <b>Restructure Fields</b>
              </span>
            </li>
            <li>
              <Icon name="paste" size={13} />
              <span>
                <b>Paste</b> of collections and databases
              </span>
            </li>
            <li>
              <Icon name="terminal" size={13} />
              <span>
                <b>Playground</b> scripts
              </span>
            </li>
          </ul>
          <p className="faint tk-small">Scheduled tasks run while Shardwise is open; connections are opened for the run when needed.</p>
          <button className="btn small" onClick={() => void importTasks()}>
            <Icon name="import" size={13} /> Import tasks…
          </button>
        </div>
      </div>
    )

  return (
    <div className="tk">
      {header}
      {paused && (
        <div className="notice tk-bar">
          <span className="grow">All schedules are on hold. Tasks start only by hand.</span>
          <button className="btn small" onClick={() => void hold(false)}>
            Go on
          </button>
        </div>
      )}
      {queued > 0 && (
        <div className="tk-bar" role="status">
          <span className="grow">
            {queued} {queued === 1 ? 'task waits' : 'tasks wait'} for {queued === 1 ? 'its' : 'their'} turn
          </span>
          <button className="btn small" onClick={() => void act(() => tasksApi.tasksCancelQueue())}>
            Do not run them
          </button>
        </div>
      )}
      {picked.length > 0 && (
        <div className="tk-bar" role="toolbar" aria-label="Ticked tasks">
          <span>{picked.length} ticked</span>
          <button className="btn small primary" disabled={queued > 0} onClick={() => void runPicked()} title={`In this order: ${picked.map(nameOf).join(', ')}`}>
            <Icon name="play" size={11} /> Run one after another
          </button>
          <label className="check tk-small">
            <input type="checkbox" checked={stopOnError} onChange={(e) => setStopOnError(e.target.checked)} /> Stop when one fails
          </label>
          <span className="spacer" />
          <button className="btn small" onClick={() => void movePicked()}>
            <Icon name="folder" size={12} /> Folder…
          </button>
          <button className="btn small" onClick={() => void exportTasks(picked)}>
            <Icon name="export" size={12} /> Export…
          </button>
          <button className="btn ghost small" onClick={() => setPicked([])}>
            Untick all
          </button>
        </div>
      )}
      <div className="tk-body">
        <div className="tk-list" role="group" aria-label="Tasks">
          {!tasks && <div className="tk-list-msg faint">Loading…</div>}
          {tasks && !shown.length && <div className="tk-list-msg faint">No task uses this connection.</div>}
          {groups.flatMap(([folder, list]) => [
            ...(folder
              ? [
                  <button key={`folder ${folder}`} className="tk-folder" aria-expanded={!folded.has(folder)} onClick={() => setFolded((f) => new Set(f.has(folder) ? [...f].filter((x) => x !== folder) : [...f, folder]))}>
                    <Icon name={folded.has(folder) ? 'chevronRight' : 'chevronDown'} size={12} />
                    <Icon name="folder" size={13} />
                    <span className="ellipsis">{folder}</span>
                    <span className="faint">{list.length}</span>
                  </button>
                ]
              : []),
            ...(folded.has(folder) ? [] : list).map((t) => {
            const job = t.running?.jobId ? jobs[t.running.jobId] : undefined
            return (
              <div
                key={t.id}
                role="group"
                aria-label={t.name}
                aria-current={t.id === selectedId}
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return
                  e.preventDefault()
                  if (e.key === ' ') pick(t.id)
                  else setSelectedId(t.id)
                }}
                className={`tk-row ${t.id === selectedId ? 'sel' : ''} ${t.enabled ? '' : 'off'}`}
                onClick={() => setSelectedId(t.id)}
                onDoubleClick={() => void edit(t)}
              >
                <input type="checkbox" aria-label={`Tick ${t.name}`} checked={picked.includes(t.id)} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()} onChange={() => pick(t.id)} />
                <span className={`tk-kind-ico k-${t.kind}`} title={TASK_KIND_LABELS[t.kind]}>
                  <Icon name={TASK_KIND_ICONS[t.kind]} size={15} />
                </span>
                <div className="tk-row-main">
                  <div className="tk-row-name ellipsis">{t.name}</div>
                  <div className="tk-row-sub ellipsis faint">{describe(t, !revealed && t.configIds.some(isConnSensitive))}</div>
                  <div className="tk-row-conns ellipsis">{connLabel(t.configIds)}</div>
                  {t.agreement && t.agreement !== 'given' && (
                    <div className="tk-warn-text tk-small ellipsis" title={`Every run ${deletesText(t) ?? 'deletes data'}. Edit the task to confirm that.`}>
                      <Icon name="warn" size={11} /> {t.agreement === 'before' ? 'Deletes data, not confirmed yet' : 'Does not run until you confirm what it deletes'}
                    </div>
                  )}
                </div>
                <div className="tk-row-sched">
                  <div className="ellipsis" title={scheduleText(t.schedule, onceText)}>
                    {t.after && t.schedule.kind === 'none' ? `After ${nameOf(t.after)}` : scheduleText(t.schedule, onceText)}
                  </div>
                  <div className="faint ellipsis tk-small">
                    {t.queued ? 'Waits for its turn' : t.schedule.kind === 'none' ? (t.after ? (t.enabled ? 'When it succeeded' : 'Paused') : 'On demand') : !t.enabled ? 'Paused' : paused ? 'On hold' : t.nextRunAt ? `Next ${relTime(t.nextRunAt, now)}` : 'No upcoming run'}
                  </div>
                </div>
                <div className="tk-row-status">
                  {t.running ? (
                    <Progress job={job} step={t.running.step} />
                  ) : t.lastRun ? (
                    <>
                      <StatusBadge status={t.lastRun.status} title={t.lastRun.summary} />
                      <span className="faint tk-small">{ago(t.lastRun.endedAt ?? t.lastRun.startedAt, now)}</span>
                    </>
                  ) : (
                    <span className="faint tk-small">Never run</span>
                  )}
                </div>
                {t.schedule.kind !== 'none' || t.after ? <Switch on={t.enabled} onChange={(v) => void toggle(t, v)} title={t.enabled ? 'Scheduled — click to pause' : 'Paused — click to enable'} /> : <span className="tk-switch-gap" />}
                {t.running ? (
                  <button
                    className="btn icon small"
                    title="Cancel the run"
                    onClick={(e) => {
                      e.stopPropagation()
                      void cancel(t)
                    }}
                  >
                    <Icon name="close" size={13} />
                  </button>
                ) : (
                  <button
                    className="btn icon small tk-run"
                    title="Run now"
                    onClick={(e) => {
                      e.stopPropagation()
                      void runNow(t)
                    }}
                  >
                    <Icon name="play" size={12} />
                  </button>
                )}
              </div>
            )
            })
          ])}
        </div>

        {selected && (
          <div className="tk-detail">
            <div className="tk-detail-head">
              <span className={`tk-kind-ico big k-${selected.kind}`}>
                <Icon name={TASK_KIND_ICONS[selected.kind]} size={18} />
              </span>
              <div className="grow">
                <div className="tk-detail-name ellipsis selectable">{selected.name}</div>
                <div className="faint tk-small">{TASK_KIND_LABELS[selected.kind]}</div>
              </div>
              {selected.running ? (
                <button className="btn small" onClick={() => void cancel(selected)}>
                  <Icon name="close" size={12} /> Cancel run
                </button>
              ) : (
                <button className="btn small primary" onClick={() => void runNow(selected)}>
                  <Icon name="play" size={11} /> Run now
                </button>
              )}
              <button className="btn small" onClick={() => void edit(selected)}>
                <Icon name="edit" size={12} /> Edit
              </button>
              <button className="btn ghost icon small" title="Duplicate" onClick={() => void duplicate(selected)}>
                <Icon name="duplicate" size={13} />
              </button>
              <button className="btn ghost icon small tk-danger" title="Delete" onClick={() => void remove(selected)}>
                <Icon name="trash" size={13} />
              </button>
            </div>

            {selected.running && (
              <div className="tk-live">
                <div className="row">
                  <StatusBadge status="running" />
                  <span className="faint tk-small">started {ago(selected.running.startedAt, now)}</span>
                </div>
                <Progress job={selected.running.jobId ? jobs[selected.running.jobId] : undefined} step={selected.running.step} />
              </div>
            )}

            <SensitiveBar connId={selected.configIds} scope={tab.id} />
            <dl className="tk-facts">
              <dt>Job</dt>
              <dd className="selectable">{describe(selected, hidden)}</dd>
              {selected.kind === 'export' && selected.request.incremental && <ExportPosition key={selected.id} taskId={selected.id} hidden={hidden} runs={runs.length} busy={!!selected.running} />}
              <dt>Connections</dt>
              <dd>{connLabel(selected.configIds)}</dd>
              {selected.agreement && selected.agreement !== 'given' && (
                <>
                  <dt>Confirmation</dt>
                  <dd>
                    <span className="tk-warn-text">Every run {deletesText(selected)}.</span> {selected.agreement === 'before' ? 'This task was saved before Shardwise asked about that; it goes on running.' : 'It does not run until you confirm that.'}{' '}
                    <button className="btn small" onClick={() => void edit(selected)}>
                      Confirm…
                    </button>
                  </dd>
                </>
              )}
              {selected.after && (
                <>
                  <dt>Runs after</dt>
                  <dd>
                    {nameOf(selected.after)}, when it succeeded{!selected.enabled && <span className="tk-paused">paused</span>}
                  </dd>
                </>
              )}
              {selected.retry && (
                <>
                  <dt>Tries again</dt>
                  <dd>
                    {selected.retry.times} more {selected.retry.times === 1 ? 'time' : 'times'}, every {selected.retry.pauseSeconds} s, when the server cannot be reached
                  </dd>
                </>
              )}
              <dt>Schedule</dt>
              <dd>
                {scheduleText(selected.schedule, onceText)}
                {selected.schedule.kind !== 'none' && !selected.enabled && <span className="tk-paused">paused</span>}
              </dd>
              {selected.schedule.kind !== 'none' && (
                <>
                  <dt>Next run</dt>
                  <dd>{selected.enabled && selected.nextRunAt ? `${formatWhen(selected.nextRunAt)} (${relTime(selected.nextRunAt, now)})` : '—'}</dd>
                  <dt>Missed runs</dt>
                  <dd>{selected.catchUp === 'runOnce' ? 'Run once at startup' : 'Skipped'}</dd>
                </>
              )}
              <dt>Notifications</dt>
              <dd>{[selected.notify.success && 'success', selected.notify.failure && 'failure or problems'].filter(Boolean).join(' and ') || 'off'}</dd>
            </dl>

            <div className="tk-runs-head">
              <span className="tk-section">Run history</span>
              <span className="faint tk-small">last {runs.filter((r) => r.status !== 'running').length} of up to 50</span>
              <span className="spacer" />
              {runs.length > 0 && (
                <button className="btn ghost small" onClick={() => void act(() => tasksApi.tasksClearRuns(selected.id))}>
                  Clear
                </button>
              )}
            </div>
            <div className="tk-runs">
              {!runs.length && <div className="tk-list-msg faint">No runs yet.</div>}
              {runs.map((r) => {
                const open = openRun === r.id
                return (
                  <div key={r.id} className={`tk-run-item ${open ? 'open' : ''}`}>
                    <button className="tk-run-line" onClick={() => setOpenRun(open ? null : r.id)} aria-expanded={open}>
                      <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} className="faint" />
                      <StatusBadge status={r.status} />
                      <span className="tk-run-when" title={fmtDateTime(r.startedAt)}>
                        {formatWhen(r.startedAt)}
                      </span>
                      <span className="faint tk-small tk-run-trig">{TRIGGER_LABEL[r.trigger]}</span>
                      <span className="faint tk-small tk-run-dur">{duration(r)}</span>
                      <span className="ellipsis tk-run-sum" title={shownText(r.summary ?? '')}>
                        {shownText(r.summary ?? '')}
                      </span>
                    </button>
                    {open && (
                      <div className="tk-log selectable">
                        {r.summary && <div className={`tk-log-sum tks-${r.status}`}>{shownText(r.summary)}</div>}
                        {r.log.length ? shownText(r.log.join('\n')) : <span className="faint">No log lines.</span>}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
