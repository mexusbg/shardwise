import { useEffect, useId, useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import { shellText } from '@shared/bsonValue'
import { clockChangeNote, localZone, upcomingRuns, validateSchedule } from '@shared/taskSchedule'
import { chainLoops, deletesText, repeatable } from '@shared/taskRules'
import { MAX_RETRIES, MAX_RETRY_PAUSE_S, TASK_KIND_LABELS } from '@shared/tasksApi'
import type { CatchUpPolicy, MonthlyOn, TaskInfo, TaskJob, TaskJobInput, TaskKind, TaskNotify, TaskSchedule, TaskSettings } from '@shared/tasksApi'
import { errorText, toast } from '../../state/store'
import { CodeEditor } from '../CodeEditor'
import { Icon } from '../Icon'
import { Modal, openModal } from '../Modal'
import { SensitiveCover, useDialogScope } from '../sensitive/Sensitive'
import { tasksApi } from './tasksClient'
import './tasks.css'
import { fmtDateTime, getSystemDateFormat } from '../../lib/datetime'

export const TASK_KIND_ICONS: Record<TaskKind, string> = {
  export: 'export',
  import: 'import',
  compareSync: 'compare',
  sqlExport: 'sql',
  sqlImport: 'sql',
  mask: 'mask',
  copy: 'paste',
  script: 'terminal',
  reschema: 'reschema'
}

const pad = (n: number): string => String(n).padStart(2, '0')
const toLocalInput = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
function fromLocalInput(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(s)
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null
}

export function formatWhen(d: Date): string {
  return `${weekday(d)} ${fmtDateTime(d, false)}`
}

const weekday = (d: Date): string => d.toLocaleDateString(getSystemDateFormat().locale, { weekday: 'short' })

/** Monday first. */
const WEEK: { day: number; label: string }[] = [
  { day: 1, label: 'Mon' },
  { day: 2, label: 'Tue' },
  { day: 3, label: 'Wed' },
  { day: 4, label: 'Thu' },
  { day: 5, label: 'Fri' },
  { day: 6, label: 'Sat' },
  { day: 0, label: 'Sun' }
]

type ScheduleKind = TaskSchedule['kind']

const SCHEDULE_KINDS: { id: ScheduleKind; label: string }[] = [
  { id: 'none', label: 'Manual' },
  { id: 'once', label: 'Once' },
  { id: 'interval', label: 'Repeat' },
  { id: 'daily', label: 'Daily' },
  { id: 'weekly', label: 'Weekly' },
  { id: 'monthly', label: 'Monthly' }
]

const NTH: { id: number; label: string }[] = [
  { id: 1, label: 'first' },
  { id: 2, label: 'second' },
  { id: 3, label: 'third' },
  { id: 4, label: 'fourth' },
  { id: -1, label: 'last' }
]
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

interface Draft {
  kind: ScheduleKind
  at: string
  every: string
  unit: 'minutes' | 'hours'
  time: string
  days: number[]
  on: MonthlyOn['type']
  monthDay: string
  nth: number
  weekday: number
  from: string
  until: string
}

function draftOf(s: TaskSchedule): Draft {
  const tomorrow = new Date()
  tomorrow.setDate(tomorrow.getDate() + 1)
  tomorrow.setHours(9, 0, 0, 0)
  const d: Draft = { kind: s.kind, at: toLocalInput(tomorrow), every: '60', unit: 'minutes', time: '09:00', days: [1, 2, 3, 4, 5], on: 'day', monthDay: '1', nth: 1, weekday: 1, from: '', until: '' }
  if (s.kind === 'once') d.at = toLocalInput(s.at)
  if (s.kind === 'interval') Object.assign(d, { every: String(s.every), unit: s.unit })
  if (s.kind === 'daily') d.time = s.time
  if (s.kind === 'weekly') Object.assign(d, { time: s.time, days: s.days })
  if (s.kind === 'monthly') {
    Object.assign(d, { time: s.time, on: s.on.type })
    if (s.on.type === 'day') d.monthDay = String(s.on.day)
    if (s.on.type === 'weekday') Object.assign(d, { nth: s.on.nth, weekday: s.on.weekday })
  }
  if (s.kind !== 'none' && s.kind !== 'once') Object.assign(d, { from: s.from ?? '', until: s.until ?? '' })
  return d
}

function monthlyOf(d: Draft): MonthlyOn {
  if (d.on === 'last') return { type: 'last' }
  return d.on === 'day' ? { type: 'day', day: Number(d.monthDay) } : { type: 'weekday', nth: d.nth as 1, weekday: d.weekday }
}

function scheduleOf(d: Draft): TaskSchedule {
  const range = { ...(d.from ? { from: d.from } : {}), ...(d.until ? { until: d.until } : {}) }
  switch (d.kind) {
    case 'none':
      return { kind: 'none' }
    case 'once':
      return { kind: 'once', at: fromLocalInput(d.at) ?? new Date(NaN) }
    case 'interval':
      return { kind: 'interval', every: Number(d.every), unit: d.unit, ...range }
    case 'daily':
      return { kind: 'daily', time: d.time, ...range }
    case 'weekly':
      return { kind: 'weekly', days: d.days, time: d.time, ...range }
    case 'monthly':
      return { kind: 'monthly', on: monthlyOf(d), time: d.time, ...range }
  }
}

function ScheduleEditor({ draft, onChange }: { draft: Draft; onChange: (d: Draft) => void }): ReactElement {
  const set = (p: Partial<Draft>): void => onChange({ ...draft, ...p })
  const schedule = scheduleOf(draft)
  const error = validateSchedule(schedule)
  const next = useMemo(() => (error ? [] : upcomingRuns(schedule, new Date(), 3)), [JSON.stringify(draft), error]) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="tk-sched">
      <div className="segmented small tk-sched-kinds">
        {SCHEDULE_KINDS.map((k) => (
          <button key={k.id} className={draft.kind === k.id ? 'on' : ''} onClick={() => set({ kind: k.id })}>
            {k.label}
          </button>
        ))}
      </div>
      {draft.kind !== 'none' && (
        <div className="tk-sched-fields">
          {draft.kind === 'once' && (
            <label className="tk-inline">
              <span className="muted">At</span>
              <input className="input small" type="datetime-local" value={draft.at} onChange={(e) => set({ at: e.target.value })} />
            </label>
          )}
          {draft.kind === 'interval' && (
            <label className="tk-inline">
              <span className="muted">Every</span>
              <input className={`input small tk-num ${error ? 'invalid' : ''}`} type="number" min={1} step={1} value={draft.every} onChange={(e) => set({ every: e.target.value })} />
              <select className="select small" value={draft.unit} onChange={(e) => set({ unit: e.target.value as Draft['unit'] })}>
                <option value="minutes">minutes</option>
                <option value="hours">hours</option>
              </select>
            </label>
          )}
          {draft.kind === 'weekly' && (
            <div className="tk-days" role="group" aria-label="Days of the week">
              {WEEK.map((w) => {
                const on = draft.days.includes(w.day)
                return (
                  <button
                    key={w.day}
                    className={`tk-day ${on ? 'on' : ''}`}
                    aria-pressed={on}
                    onClick={() => set({ days: on ? draft.days.filter((d) => d !== w.day) : [...draft.days, w.day] })}
                  >
                    {w.label}
                  </button>
                )
              })}
            </div>
          )}
          {draft.kind === 'monthly' && (
            <div className="tk-inline">
              <span className="muted">On</span>
              <select className="select small" aria-label="Day of the month" value={draft.on} onChange={(e) => set({ on: e.target.value as Draft['on'] })}>
                <option value="day">day</option>
                <option value="last">the last day</option>
                <option value="weekday">the</option>
              </select>
              {draft.on === 'day' && <input className={`input small tk-num ${error ? 'invalid' : ''}`} aria-label="Day" type="number" min={1} max={31} step={1} value={draft.monthDay} onChange={(e) => set({ monthDay: e.target.value })} />}
              {draft.on === 'weekday' && (
                <>
                  <select className="select small" aria-label="Which one" value={draft.nth} onChange={(e) => set({ nth: Number(e.target.value) })}>
                    {NTH.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.label}
                      </option>
                    ))}
                  </select>
                  <select className="select small" aria-label="Weekday" value={draft.weekday} onChange={(e) => set({ weekday: Number(e.target.value) })}>
                    {WEEK.map((w) => (
                      <option key={w.day} value={w.day}>
                        {WEEKDAY_NAMES[w.day]}
                      </option>
                    ))}
                  </select>
                </>
              )}
            </div>
          )}
          {(draft.kind === 'daily' || draft.kind === 'weekly' || draft.kind === 'monthly') && (
            <label className="tk-inline">
              <span className="muted">at</span>
              <input className="input small" type="time" value={draft.time} onChange={(e) => set({ time: e.target.value })} />
            </label>
          )}
        </div>
      )}
      {draft.kind !== 'none' && draft.kind !== 'once' && (
        <div className="tk-sched-fields">
          <label className="tk-inline">
            <span className="muted">First day</span>
            <input className="input small" type="date" value={draft.from} onChange={(e) => set({ from: e.target.value })} />
          </label>
          <label className="tk-inline">
            <span className="muted">Last day</span>
            <input className="input small" type="date" value={draft.until} onChange={(e) => set({ until: e.target.value })} />
          </label>
          <span className="faint tk-small">Leave empty for no limit.</span>
        </div>
      )}
      <div className="tk-sched-next">
        {draft.kind === 'none' ? (
          <span className="faint">Runs only when you click Run now in the Tasks tab.</span>
        ) : error ? (
          <span className="error-text">{error}</span>
        ) : next.length ? (
          <>
            <Icon name="history" size={12} />
            <span className="faint">Next:</span>
            {next.map((d, i) => (
              <span key={i} className="tk-chip">
                {formatWhen(d)}
              </span>
            ))}
          </>
        ) : (
          <span className="error-text">{draft.kind === 'once' ? 'This time is in the past' : 'There is no run before the last day'}</span>
        )}
      </div>
      {draft.kind !== 'none' && !error && (
        <div className="faint tk-small">
          Times are those of this computer ({localZone()}). {clockChangeNote(schedule)}
          {draft.kind === 'monthly' && draft.on === 'day' && Number(draft.monthDay) > 28 ? ' In shorter months it runs on the last day.' : ''}
        </div>
      )}
    </div>
  )
}

interface FormProps {
  title: string
  kind: TaskKind
  initial: TaskSettings
  submitLabel: string
  /** Read-only job request shown in edit mode. */
  request?: unknown
  /** Saved connections of the task: the request can hold values of their documents (filters, constants). */
  configIds?: string[]
  /** What runs will do that the user should know before saving. */
  notes?: string[]
  /** The user has to agree to this before the task can be saved. */
  consent?: string
  /** Consent of a sync, which is not needed for a dry run. */
  consentUnlessDry?: string
  /** The saved task (edit mode). */
  taskId?: string
  /** A second try after a broken connection cannot write twice. */
  repeatable: boolean
  /** Compare & sync: dry-run toggle (create mode). */
  dryRun?: { value: boolean }
  onSubmit: (s: TaskSettings, dryRun: boolean, agreed: boolean) => Promise<void>
  onClose: () => void
}

function TaskForm(p: FormProps): ReactElement {
  const [name, setName] = useState(p.initial.name)
  const [draft, setDraft] = useState(() => draftOf(p.initial.schedule))
  const [enabled, setEnabled] = useState(p.initial.enabled)
  const [catchUp, setCatchUp] = useState<CatchUpPolicy>(p.initial.catchUp)
  const [notify, setNotify] = useState<TaskNotify>(p.initial.notify)
  const [dryRun, setDryRun] = useState(p.dryRun?.value ?? false)
  const [agreed, setAgreed] = useState(false)
  const [showRequest, setShowRequest] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [folder, setFolder] = useState(p.initial.folder ?? '')
  const [after, setAfter] = useState(p.initial.after ?? '')
  const [retry, setRetry] = useState({ on: !!p.initial.retry, times: String(p.initial.retry?.times ?? 3), pause: String(p.initial.retry?.pauseSeconds ?? 60) })
  const [others, setOthers] = useState<TaskInfo[]>([])
  const ids = useId()
  const scope = useDialogScope()
  useEffect(() => {
    tasksApi.tasksList().then(
      (l) => setOthers(l.filter((t) => t.id !== p.taskId)),
      () => {}
    )
  }, [p.taskId])
  const folders = [...new Set(others.flatMap((t) => (t.folder ? [t.folder] : [])))].sort((a, b) => a.localeCompare(b))
  const before = others.filter((t) => !p.taskId || !chainLoops(p.taskId, t.id, others))
  const consent = p.consent ?? (dryRun ? undefined : p.consentUnlessDry)
  const whole = (t: string, max: number): boolean => /^\d+$/.test(t.trim()) && Number(t) >= 1 && Number(t) <= max
  const retryError = !retry.on ? null : !whole(retry.times, MAX_RETRIES) ? `Try again: enter 1 to ${MAX_RETRIES}` : !whole(retry.pause, MAX_RETRY_PAUSE_S) ? `Pause: enter 1 to ${MAX_RETRY_PAUSE_S} seconds` : null
  const schedule = scheduleOf(draft)
  const problem = !name.trim() ? 'Enter a name' : (validateSchedule(schedule) ?? retryError ?? (consent && !agreed ? 'Confirm what every run deletes' : null))
  const requestText = useMemo(() => (p.request === undefined ? '' : shellText(p.request, 2)), [p.request])

  const submit = async (): Promise<void> => {
    if (problem || busy) return
    setBusy(true)
    setError(null)
    try {
      await p.onSubmit(
        { name: name.trim(), schedule, enabled, catchUp, notify, folder: folder.trim(), after: after || null, retry: retry.on ? { times: Number(retry.times), pauseSeconds: Number(retry.pause) } : null },
        dryRun,
        !!consent && agreed
      )
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
    }
  }

  return (
    <Modal
      title={p.title}
      icon="tasks"
      width={600}
      onClose={p.onClose}
      footer={
        <>
          {(error || problem) && <span className={`grow ellipsis tk-foot-msg ${error ? 'error-text' : 'faint'}`}>{error ?? problem}</span>}
          {!error && !problem && <span className="grow" />}
          <button className="btn" onClick={p.onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!!problem || busy} onClick={() => void submit()}>
            <Icon name="check" size={13} /> {p.submitLabel}
          </button>
        </>
      }
    >
      <div className="tk-form">
        <div className="tk-form-kind">
          <span className={`tk-kind-ico k-${p.kind}`}>
            <Icon name={TASK_KIND_ICONS[p.kind]} size={15} />
          </span>
          <span className="muted">{TASK_KIND_LABELS[p.kind]} task</span>
        </div>

        <label className="tk-label" htmlFor="tk-name">
          Name
        </label>
        <input id="tk-name" className="input" value={name} autoFocus onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void submit()} />

        <label className="tk-label" htmlFor={`${ids}-folder`}>
          Folder
        </label>
        <input id={`${ids}-folder`} className="input small tk-wide" list={`${ids}-folders`} value={folder} placeholder="None" onChange={(e) => setFolder(e.target.value)} />
        <datalist id={`${ids}-folders`}>
          {folders.map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>

        <div className="tk-label">Schedule</div>
        <ScheduleEditor draft={draft} onChange={setDraft} />

        <label className="tk-label" htmlFor={`${ids}-after`}>
          Run after
        </label>
        <div>
          <select id={`${ids}-after`} className="select small tk-wide" value={after} onChange={(e) => setAfter(e.target.value)}>
            <option value="">No other task</option>
            {before.map((t) => (
              <option key={t.id} value={t.id}>
                {t.folder ? `${t.folder} / ${t.name}` : t.name}
              </option>
            ))}
          </select>
          {after && <div className="faint tk-small">Starts each time that task succeeds, also when it was started by hand. Not after a failure or a run with problems.</div>}
        </div>

        {draft.kind !== 'none' && (
          <>
            <label className="tk-label" htmlFor={`${ids}-missed`}>
              Missed runs
            </label>
            <select id={`${ids}-missed`} className="select small tk-wide" value={catchUp} onChange={(e) => setCatchUp(e.target.value as CatchUpPolicy)}>
              <option value="skip">Skip runs missed while Shardwise was closed</option>
              <option value="runOnce">Run once when Shardwise starts</option>
            </select>
          </>
        )}
        {(draft.kind !== 'none' || after) && (
          <>
            <div className="tk-label">Status</div>
            <label className="check">
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Enabled <span className="faint">— uncheck to pause the schedule</span>
            </label>
          </>
        )}

        <div className="tk-label">Try again</div>
        <div>
          <div className="row tk-gap6">
            <label className="check">
              <input type="checkbox" checked={retry.on} onChange={(e) => setRetry({ ...retry, on: e.target.checked })} /> If the server cannot be reached
            </label>
            {retry.on && (
              <>
                <input className="input small tk-num" type="number" min={1} max={MAX_RETRIES} aria-label="Further tries" value={retry.times} onChange={(e) => setRetry({ ...retry, times: e.target.value })} />
                <span className="muted">more times, every</span>
                <input className="input small tk-num" type="number" min={1} max={MAX_RETRY_PAUSE_S} aria-label="Pause in seconds" value={retry.pause} onChange={(e) => setRetry({ ...retry, pause: e.target.value })} />
                <span className="muted">seconds</span>
              </>
            )}
          </div>
          {retry.on && !p.repeatable && <div className="faint tk-small">Only until the job begins. If the connection breaks halfway, a second try could write twice, so the run fails.</div>}
        </div>

        <div className="tk-label">Notify me</div>
        <div className="row tk-gap12">
          <label className="check">
            <input type="checkbox" checked={notify.success} onChange={(e) => setNotify({ ...notify, success: e.target.checked })} /> On success
          </label>
          <label className="check">
            <input type="checkbox" checked={notify.failure} onChange={(e) => setNotify({ ...notify, failure: e.target.checked })} /> On failure or problems
          </label>
        </div>

        {p.dryRun && (
          <>
            <div className="tk-label">Sync</div>
            <label className="check">
              <input type="checkbox" checked={dryRun} onChange={(e) => setDryRun(e.target.checked)} /> Dry run only — compare and plan, never write
            </label>
          </>
        )}
      </div>

      {p.notes?.map((n) => (
        <div key={n} className="notice tk-form-notice">
          {n}
        </div>
      ))}
      {consent && (
        <label className="check notice error tk-form-notice">
          <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
          <span>{consent}</span>
        </label>
      )}

      <div className="tk-form-note faint">
        Scheduled tasks run while Shardwise is open, or in the tray if you turned that on in Settings. Connections that are not open are connected for the run and closed afterwards.
      </div>

      {p.request !== undefined && (
        <div className="tk-request">
          <button className="btn ghost small" onClick={() => setShowRequest((v) => !v)}>
            <Icon name={showRequest ? 'chevronDown' : 'chevronRight'} size={12} /> Job request (read-only)
          </button>
          {showRequest && (
            <SensitiveCover connId={p.configIds ?? []} scope={scope}>
              <CodeEditor value={requestText} readOnly full maxHeight={260} />
            </SensitiveCover>
          )}
        </div>
      )}
    </Modal>
  )
}

const DEFAULT_SETTINGS: Omit<TaskSettings, 'name'> = {
  schedule: { kind: 'none' },
  enabled: true,
  catchUp: 'skip',
  notify: { success: false, failure: true }
}

const agreeTo = (what: string | null): string | undefined => (what ? `Every run ${what}, without asking again. I want that.` : undefined)

const SCRIPT_NOTES = [
  'The script runs without asking, with everything this connection may do. On a read-only connection writing is refused.',
  'Change History does not record what a script changes.'
]

/** The saved form of a request, for the rules that only look at what the job does. */
const asSaved = (j: TaskJobInput): TaskJob => j as unknown as TaskJob

/** "Save as task…" from a job dialog: name, schedule and notifications for the request, then saved. */
export function openSaveTaskDialog(job: TaskJobInput, defaultName: string, more: Pick<FormProps, 'notes' | 'consent'> = {}): Promise<TaskInfo | null> {
  return openModal<TaskInfo | null>((close) => (
    <TaskForm
      title="Save as task"
      kind={job.kind}
      initial={{ ...DEFAULT_SETTINGS, name: defaultName }}
      submitLabel="Save task"
      notes={job.kind === 'script' ? SCRIPT_NOTES : undefined}
      consent={job.kind === 'compareSync' ? undefined : agreeTo(deletesText(job))}
      consentUnlessDry={job.kind === 'compareSync' ? agreeTo(deletesText({ ...job, request: { ...job.request, dryRun: false } })) : undefined}
      repeatable={repeatable(asSaved(job))}
      {...more}
      dryRun={job.kind === 'compareSync' ? { value: job.request.dryRun } : undefined}
      onClose={() => close(null)}
      onSubmit={async (s, dryRun, agreeToDelete) => {
        const j: TaskJobInput = job.kind === 'compareSync' ? { ...job, request: { ...job.request, dryRun } } : job
        const t = await tasksApi.tasksCreate({ ...s, job: j, agreeToDelete })
        toast(`Task “${t.name}” saved${t.nextRunAt ? ` — next run ${formatWhen(t.nextRunAt)}` : ''}. Open it from the connection menu → Tasks.`, 'success')
        close(t)
      }}
    />
  ))
}

/** Edit name, schedule and notifications of a saved task; the job request is shown read-only. */
export function openEditTaskDialog(task: TaskInfo): Promise<TaskInfo | null> {
  return openModal<TaskInfo | null>((close) => (
    <TaskForm
      title={`Edit task — ${task.name}`}
      kind={task.kind}
      initial={task}
      submitLabel="Save"
      request={task.request}
      configIds={task.configIds}
      taskId={task.id}
      notes={task.kind === 'script' ? SCRIPT_NOTES : undefined}
      consent={task.agreement === 'given' ? undefined : agreeTo(deletesText(task))}
      repeatable={repeatable(task)}
      onClose={() => close(null)}
      onSubmit={async (s, _dry, agreed) => close(await tasksApi.tasksUpdate(task.id, { ...s, ...(agreed ? { agreeToDelete: true } : {}) }))}
    />
  ))
}
