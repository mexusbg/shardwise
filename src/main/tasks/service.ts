import { randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import { dirname, join } from 'path'
import type { ConnectResult, JobProgress } from '@shared/api'
import type { ConnectionConfig } from '@shared/connection'
import { decodeIpc, encodeIpc } from '@shared/ipcCodec'
import { advanceSchedule, followsClock, nextRunAfter, validateSchedule } from '@shared/taskSchedule'
import { chainLoops, deletesText, isConnectionError, repeatable, taskTargets } from '@shared/taskRules'
import { MAX_RETRIES, MAX_RETRY_PAUSE_S } from '@shared/tasksApi'
import type { ScriptRequest, Task, TaskCreate, TaskImportChoice, TaskImportPreview, TaskInfo, TaskJob, TaskJobInput, TaskPatch, TaskRun, TaskRunStatus, TaskSettings, TasksApi, TaskTrigger } from '@shared/tasksApi'
import type { Transfers } from '../transfer/jobs'
import type { Comparisons } from '../compare/compare'
import type { Migrations } from '../sql/migrations'
import type { Masking } from '../masking/masking'
import type { Copies } from '../copy/copy'
import type { Playground } from '../playground/runner'
import { jobConfigIds, toLiveJob, toSavedJob } from './convert'
import { previewDefinitions, readDefinitions, writeDefinitions } from './definitions'
import type { NamedConnection } from './definitions'
import type { TaskTarget } from '@shared/taskRules'
import type { JobWatcher } from './jobWatcher'
import { assertJobWritable } from '../mongo/readOnly'
import { assertDataStays } from '../sensitive'
import { withoutKeyValues } from '@shared/sensitive'

export const TICK_MS = 30_000
/** A due run handled later than this (computer asleep, app busy) counts as missed. */
export const MISSED_GRACE_MS = 3 * 60_000
export const MAX_RUNS_PER_TASK = 50
const MAX_LOG_LINES = 200

/** What the service needs from the connection manager (ConnectionManager satisfies it). */
export interface TaskConnections {
  connect(cfg: ConnectionConfig, o?: { unattended?: boolean }): Promise<ConnectResult>
  disconnect(connId: string): Promise<void>
  liveConnections(): { connId: string; configId: string }[]
  config(connId: string): ConnectionConfig
}

export interface TaskRunners {
  transfers: Pick<Transfers, 'startExport' | 'startImport' | 'cancel'>
  comparisons: Pick<Comparisons, 'start' | 'summary' | 'plan' | 'startSync' | 'startSet' | 'setSummary' | 'setPlan' | 'startSetSync' | 'cancel' | 'dispose'>
  migrations: Pick<Migrations, 'startToSql' | 'startFromSql' | 'cancel'>
  masking: Pick<Masking, 'start' | 'reschemaStart' | 'cancel'>
  copies: Pick<Copies, 'start' | 'cancel'>
  playground: Pick<Playground, 'run' | 'cancel'>
}

export interface TaskNotification {
  taskId: string
  title: string
  body: string
  ok: boolean
}

export interface TaskServiceOptions {
  userData: string
  connections: TaskConnections
  /** Saved connection (with secrets) by config id. */
  getConnection(configId: string): Promise<ConnectionConfig>
  runners: TaskRunners
  watcher: JobWatcher
  notify?: (n: TaskNotification) => void
  /** A task, its run state or its history changed (null: the list). */
  emit?: (taskId: string | null, wrote?: TaskTarget[]) => void
  /** Saved connections by name, for the export and import of definitions. */
  names?: { connections(): Promise<NamedConnection[]>; sqlConnections(): Promise<NamedConnection[]> }
  tickMs?: number
}

interface Active {
  run: TaskRun
  jobId: string | null
  step: string
  cancelled: boolean
  cancelJob: (() => void) | null
  log: string[]
  /** A connection in sensitive-data mode takes part: no values in the log. */
  sensitive?: boolean
  /** A job was started: the target may have been written to. */
  began: boolean
  /** Runs of other tasks this one set off. */
  followers: Active[]
  promise: Promise<TaskRunStatus>
}

/** The job ended, but part of it failed. */
class Problems extends Error {}

/** A failure described in our own words: no values, so it is kept for connections in sensitive-data mode, too. */
class Plain extends Error {}

const NOT_KEPT = 'Its message is not kept, because the connection keeps its data private'

class Cancelled extends Error {
  constructor() {
    super('Cancelled')
  }
}

const fmt = (n: number): string => n.toLocaleString('en-US')
const jobOf = (t: Task): TaskJob => ({ kind: t.kind, request: t.request }) as TaskJob

export class TaskService {
  private tasks: Task[] = []
  private runs: Record<string, TaskRun[]> = {}
  private loading: Promise<void> | null = null
  private active = new Map<string, Active>()
  private timer: NodeJS.Timeout | null = null
  private ticking = false
  private firstTick = true
  private writing: Promise<void> = Promise.resolve()
  private paused = false
  /** Tasks of "Run one after another": the ones that wait, and all of them (their chains are not followed twice). */
  private queue: { waiting: string[]; all: Set<string> } | null = null
  /** Connections opened for runs, by saved connection. Runs share them; the last one closes them. */
  private opened = new Map<string, { connId: Promise<string>; users: number }>()

  constructor(private o: TaskServiceOptions) {}

  static paths(userData: string): { tasks: string; runs: string } {
    return { tasks: join(userData, 'tasks.json'), runs: join(userData, 'task-runs.json') }
  }

  // -------------------------------------------------------------------------
  // Persistence
  // -------------------------------------------------------------------------

  private load(): Promise<void> {
    if (!this.loading) {
      this.loading = (async () => {
        const p = TaskService.paths(this.o.userData)
        const tasks = await readFile<{ tasks?: Task[]; paused?: boolean }>(p.tasks)
        const runs = await readFile<{ runs?: Record<string, TaskRun[]> }>(p.runs)
        this.tasks = Array.isArray(tasks?.tasks) ? tasks.tasks : []
        this.paused = tasks?.paused === true
        this.runs = runs?.runs && typeof runs.runs === 'object' ? runs.runs : {}
        if (this.markAgreements()) void this.saveQuietly('tasks')
      })()
      // A failed read (e.g. a locked file) is retried by the next call instead of failing forever.
      this.loading.catch(() => (this.loading = null))
    }
    return this.loading
  }

  /** Tasks from before the question about deletions: the ones their schedule already ran go on, the others wait for an answer. */
  private markAgreements(): boolean {
    let marked = false
    for (const t of this.tasks) {
      if (t.agreement || !deletes(jobOf(t))) continue
      const ran = this.runs[t.id]?.some((r) => (r.trigger === 'schedule' || r.trigger === 'catchUp') && r.status !== 'skipped')
      t.agreement = t.kind === 'copy' && t.request.destructiveConsent ? 'given' : ran && t.kind !== 'copy' ? 'before' : 'missing'
      marked = true
    }
    return marked
  }

  private save(which: 'tasks' | 'runs'): Promise<void> {
    const file = TaskService.paths(this.o.userData)[which]
    const text = encodeIpc(which === 'tasks' ? { version: 1, tasks: this.tasks, paused: this.paused || undefined } : { version: 1, runs: this.runs })
    // The queue survives a failed write; the caller still sees the failure (a task the user saved must not vanish silently).
    const p = this.writing.then(() => writeAtomic(file, text))
    this.writing = p.catch(() => {})
    return p
  }

  /** For writes nobody waits on (scheduler bookkeeping). */
  private saveQuietly(which: 'tasks' | 'runs'): Promise<void> {
    return this.save(which).catch((e) => console.warn(`Could not save ${which === 'tasks' ? 'the tasks' : 'the task runs'}:`, (e as Error)?.message ?? e))
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /** Loads the tasks, handles runs missed while the app was closed, then checks every 30 s. */
  async start(): Promise<void> {
    // tick() loads the tasks and never throws, so the timer is always installed.
    await this.tick()
    if (this.timer) return
    this.timer = setInterval(() => void this.tick(), this.o.tickMs ?? TICK_MS)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.queue = null
    for (const id of this.active.keys()) this.cancel(id)
  }

  /** Resolves once no run is in progress and every write has landed. */
  async idle(): Promise<void> {
    while (this.active.size) await Promise.all([...this.active.values()].map((a) => a.promise))
    await this.writing
  }

  private changed(taskId: string | null, wrote?: TaskTarget[]): void {
    this.o.emit?.(taskId, wrote?.length ? wrote : undefined)
  }

  // -------------------------------------------------------------------------
  // CRUD
  // -------------------------------------------------------------------------

  private find(id: string): Task {
    const t = this.tasks.find((x) => x.id === id)
    if (!t) throw new Error('This task no longer exists')
    return t
  }

  private info(t: Task): TaskInfo {
    const a = this.active.get(t.id)
    return {
      ...t,
      configIds: jobConfigIds(jobOf(t)),
      lastRun: this.runs[t.id]?.[0] ?? null,
      running: a ? { runId: a.run.id, startedAt: a.run.startedAt, jobId: a.jobId, step: a.step } : null,
      queued: this.queue?.waiting.includes(t.id) || undefined
    }
  }

  async list(): Promise<TaskInfo[]> {
    await this.load()
    return this.tasks.map((t) => this.info(t))
  }

  private checkSettings(s: TaskSettings, id: string | null): void {
    if (!s.name.trim()) throw new Error('Enter a task name')
    const err = validateSchedule(s.schedule)
    if (err) throw new Error(err)
    if (s.after) {
      if (!this.tasks.some((t) => t.id === s.after)) throw new Error('The task to run after no longer exists')
      if (id && chainLoops(id, s.after, this.tasks)) throw new Error('These tasks would start each other without end. Choose another task to run after.')
    }
    const r = s.retry
    if (r && !(Number.isInteger(r.times) && r.times >= 1 && r.times <= MAX_RETRIES)) throw new Error(`Try again: enter a number from 1 to ${MAX_RETRIES}`)
    if (r && !(r.pauseSeconds >= 1 && r.pauseSeconds <= MAX_RETRY_PAUSE_S)) throw new Error(`Pause: enter 1 to ${MAX_RETRY_PAUSE_S} seconds`)
  }

  async create(input: TaskCreate): Promise<TaskInfo> {
    await this.load()
    const { job, agreeToDelete, ...settings } = input
    this.checkSettings(settings, null)
    const what = deletesText(job)
    if (what && !agreeToDelete) throw new Error(askFirst(what))
    const saved = toSavedJob(job, (connId) => this.o.connections.config(connId).id)
    const now = new Date()
    const t = {
      ...settings,
      ...saved,
      name: settings.name.trim(),
      folder: settings.folder?.trim() || undefined,
      id: randomUUID(),
      createdAt: now,
      updatedAt: now,
      agreement: what ? 'given' : undefined,
      nextRunAt: settings.enabled ? nextRunAfter(settings.schedule, now) : null
    } as Task
    this.tasks.push(t)
    await this.save('tasks')
    this.changed(null)
    return this.info(t)
  }

  async update(id: string, patch: TaskPatch): Promise<TaskInfo> {
    await this.load()
    const t = this.find(id)
    const what = deletes(jobOf(t))
    // Pausing a task or moving it to a folder is always possible.
    const harmless = Object.entries(patch).every(([k, v]) => k === 'folder' || (k === 'enabled' && v === false))
    if (what && t.agreement !== 'given' && !patch.agreeToDelete && !harmless) throw new Error(askFirst(what))
    if (what && patch.agreeToDelete) t.agreement = 'given'
    const next: TaskSettings = {
      name: patch.name ?? t.name,
      schedule: patch.schedule ?? t.schedule,
      enabled: patch.enabled ?? t.enabled,
      catchUp: patch.catchUp ?? t.catchUp,
      notify: patch.notify ?? t.notify,
      folder: (patch.folder ?? t.folder)?.trim() || undefined,
      after: patch.after === undefined ? t.after : patch.after,
      retry: patch.retry === undefined ? t.retry : patch.retry
    }
    this.checkSettings(next, id)
    const reschedule = patch.schedule !== undefined || (patch.enabled !== undefined && patch.enabled !== t.enabled)
    Object.assign(t, next, { name: next.name.trim(), updatedAt: new Date() })
    if (reschedule) t.nextRunAt = t.enabled ? nextRunAfter(t.schedule, new Date()) : null
    await this.save('tasks')
    this.changed(id)
    return this.info(t)
  }

  async duplicate(id: string): Promise<TaskInfo> {
    await this.load()
    const src = this.find(id)
    const now = new Date()
    // The copy starts disabled so a scheduled task does not suddenly run twice; the codec round trip keeps BSON values.
    const t = { ...(decodeIpc(encodeIpc(src)) as Task), id: randomUUID(), name: `${src.name} (copy)`, enabled: false, nextRunAt: null, createdAt: now, updatedAt: now, agreement: src.agreement === 'before' ? 'missing' : src.agreement } as Task
    this.tasks.splice(this.tasks.indexOf(src) + 1, 0, t)
    await this.save('tasks')
    this.changed(null)
    return this.info(t)
  }

  async remove(id: string): Promise<void> {
    await this.load()
    this.cancel(id)
    this.unqueue(id)
    this.tasks = this.tasks.filter((t) => t.id !== id)
    for (const t of this.tasks) if (t.after === id) t.after = null
    delete this.runs[id]
    await Promise.all([this.save('tasks'), this.save('runs')])
    this.changed(null)
  }

  async runsOf(id: string): Promise<TaskRun[]> {
    await this.load()
    const a = this.active.get(id)
    const done = this.runs[id] ?? []
    return a ? [{ ...a.run, log: a.log.slice(-MAX_LOG_LINES) }, ...done] : done
  }

  async clearRuns(id: string): Promise<void> {
    await this.load()
    delete this.runs[id]
    await this.save('runs')
    this.changed(id)
  }

  // -------------------------------------------------------------------------
  // Scheduling
  // -------------------------------------------------------------------------

  /** Starts every due task. The first tick treats overdue runs as missed and applies the catch-up policy. */
  async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    const startup = this.firstTick
    try {
      await this.load()
      const now = new Date()
      let dirty = startup && this.followClock(now)
      // On hold nothing moves on: what became due meanwhile is a missed run once the schedules go on.
      if (this.paused) return
      for (const t of this.tasks) {
        if (!t.enabled || !t.nextRunAt || t.nextRunAt.getTime() > now.getTime()) continue
        const due = t.nextRunAt
        const missed = startup || now.getTime() - due.getTime() > MISSED_GRACE_MS
        dirty = true
        try {
          t.nextRunAt = advanceSchedule(t.schedule, due, now)
          if (this.active.has(t.id)) {
            this.skip(t, 'schedule', 'Skipped: the previous run was still in progress')
          } else if (missed && t.catchUp === 'skip') {
            this.skip(t, 'catchUp', `Skipped the run missed at ${due.toLocaleString()}`)
          } else {
            this.begin(t, missed ? 'catchUp' : 'schedule')
          }
        } catch (e) {
          // One broken task (e.g. a damaged schedule in tasks.json) must not block the others or retry every tick.
          t.nextRunAt = null
          console.warn(`Task "${t.name}" could not be scheduled:`, (e as Error)?.message ?? e)
        }
      }
      // Writes are queued, not awaited: a slow disk must not delay or overlap the next tick.
      if (dirty) {
        void this.saveQuietly('tasks')
        this.changed(null)
      }
    } catch (e) {
      // Runs from setInterval: an exception here would be an unhandled rejection in the main process.
      console.warn('Task scheduler tick failed:', (e as Error)?.message ?? e)
    } finally {
      this.firstTick = false
      this.ticking = false
    }
  }

  /**
   * "Daily at 09:00" means the time on this computer's clock. Its next run is stored as an instant, so it is worked out
   * again on start: the computer may be in another time zone by now.
   */
  private followClock(now: Date): boolean {
    let moved = false
    for (const t of this.tasks) {
      if (!t.enabled || !t.nextRunAt || t.nextRunAt.getTime() <= now.getTime() || !t.schedule || !followsClock(t.schedule)) continue
      const next = nextRunAfter(t.schedule, now)
      if (next?.getTime() === t.nextRunAt.getTime()) continue
      t.nextRunAt = next
      moved = true
    }
    return moved
  }

  async isPaused(): Promise<boolean> {
    await this.load()
    return this.paused
  }

  /** Puts every schedule and chain on hold; runs in progress go on, "Run now" still works. */
  async setPaused(paused: boolean): Promise<void> {
    await this.load()
    if (this.paused === paused) return
    this.paused = paused
    await this.save('tasks')
    this.changed(null)
    if (!paused) void this.tick()
  }

  private skip(t: Task, trigger: TaskTrigger, summary: string): void {
    const now = new Date()
    void this.record({ id: randomUUID(), taskId: t.id, trigger, status: 'skipped', startedAt: now, endedAt: now, summary, log: [] })
  }

  private async record(run: TaskRun): Promise<void> {
    if (!this.tasks.some((t) => t.id === run.taskId)) return
    this.runs[run.taskId] = [run, ...(this.runs[run.taskId] ?? [])].slice(0, MAX_RUNS_PER_TASK)
    await this.saveQuietly('runs')
  }

  // -------------------------------------------------------------------------
  // Running
  // -------------------------------------------------------------------------

  async runNow(id: string): Promise<string> {
    await this.load()
    return this.begin(this.find(id), 'manual').run.id
  }

  /** One after another, each with the tasks it sets off. Resolves once the first one runs. */
  async runMany(ids: string[], o: { stopOnError: boolean }): Promise<void> {
    await this.load()
    if (this.queue) throw new Error('Other tasks are already running one after another. Wait for them or cancel them.')
    const list = [...new Set(ids)]
    list.forEach((id) => this.find(id))
    if (!list.length) return
    const q = { waiting: list, all: new Set(list) }
    this.queue = q
    void this.drain(q, o.stopOnError)
      .catch((e) => console.warn('Running tasks one after another failed:', (e as Error)?.message ?? e))
      .finally(() => {
        if (this.queue === q) this.queue = null
        this.changed(null)
      })
    this.changed(null)
  }

  private async drain(q: { waiting: string[]; all: Set<string> }, stopOnError: boolean): Promise<void> {
    while (this.queue === q && q.waiting.length) {
      const id = q.waiting[0]
      // Started by its schedule meanwhile: its turn comes after that run.
      const busy = this.active.get(id)
      if (busy) {
        await busy.promise
        continue
      }
      q.waiting.shift()
      const t = this.tasks.find((x) => x.id === id)
      if (!t) continue
      const a = this.begin(t, 'manual')
      const status = await a.promise
      await settled(a)
      if (status === 'success' || !stopOnError || this.queue !== q) continue
      for (const rest of q.waiting.splice(0)) {
        const w = this.tasks.find((x) => x.id === rest)
        if (w) this.skip(w, 'manual', `Skipped: “${t.name}” ${status === 'cancelled' ? 'was cancelled' : status === 'problems' ? 'had problems' : 'failed'} before it`)
      }
    }
  }

  private unqueue(id: string): void {
    if (this.queue) this.queue.waiting = this.queue.waiting.filter((x) => x !== id)
  }

  cancelQueue(): void {
    if (!this.queue) return
    this.queue.waiting = []
    this.changed(null)
  }

  /** Runs in progress, for the tray. */
  runningTasks(): { id: string; name: string }[] {
    return this.tasks.filter((t) => this.active.has(t.id)).map((t) => ({ id: t.id, name: t.name }))
  }

  /** Runs that no background job stands for at the moment (a script, a connection being opened, a pause) and waiting ones. */
  unlistedWork(): string[] {
    const name = (id: string): string | undefined => this.tasks.find((t) => t.id === id)?.name
    const running = [...this.active].filter(([, a]) => !a.jobId).map(([id]) => `Task “${name(id) ?? ''}”: ${this.active.get(id)!.step}`)
    return [...running, ...(this.queue?.waiting ?? []).map((id) => `Task “${name(id) ?? ''}” (waiting for its turn)`)]
  }

  cancel(id: string): void {
    if (this.queue?.waiting.includes(id)) {
      this.unqueue(id)
      this.changed(id)
    }
    const a = this.active.get(id)
    if (!a) return
    a.cancelled = true
    a.cancelJob?.()
  }

  private begin(t: Task, trigger: TaskTrigger): Active {
    if (this.active.has(t.id)) throw new Error('This task is already running')
    const run: TaskRun = { id: randomUUID(), taskId: t.id, trigger, status: 'running', startedAt: new Date(), summary: '', log: [] }
    const a: Active = { run, jobId: null, step: 'Starting…', cancelled: false, cancelJob: null, log: [], began: false, followers: [], promise: Promise.resolve('running') }
    this.active.set(t.id, a)
    a.promise = (async () => {
      let status: TaskRunStatus = 'success'
      let summary: string
      try {
        summary = await this.attempts(t, a)
      } catch (e) {
        status = a.cancelled || e instanceof Cancelled ? 'cancelled' : e instanceof Problems ? 'problems' : 'error'
        summary = status === 'cancelled' ? 'Cancelled' : (e as Error)?.message || String(e)
        // Server and import messages quote values; before the job began, the text is about the connection or the settings.
        if (status === 'error' && a.sensitive && a.began && !(e instanceof Plain)) summary = `The job failed. ${NOT_KEPT}; run it by hand to see it`
        a.log.push(status === 'cancelled' ? 'Cancelled' : status === 'problems' ? `Finished with problems: ${summary}` : `Error: ${summary}`)
      }
      const log = a.log.slice(-MAX_LOG_LINES)
      const done: TaskRun = { ...run, status, summary: a.sensitive ? withoutKeyValues(summary) : summary, endedAt: new Date(), log: a.sensitive ? log.map(withoutKeyValues) : log }
      this.active.delete(t.id)
      await this.record(done)
      this.notifyDone(t, done)
      this.changed(t.id, a.began ? taskTargets(jobOf(t)) : undefined)
      if (status === 'success') this.follow(t, a)
      return status
    })()
    this.changed(t.id)
    return a
  }

  /** Starts the tasks that run after this one. */
  private follow(done: Task, a: Active): void {
    for (const t of this.tasks) {
      if (t.after !== done.id || !t.enabled || this.queue?.all.has(t.id)) continue
      if (this.paused) this.skip(t, 'chain', 'Skipped: all tasks are on hold')
      else if (this.active.has(t.id)) this.skip(t, 'chain', 'Skipped: the previous run was still in progress')
      else a.followers.push(this.begin(t, 'chain'))
    }
  }

  /** The run with its further tries after connection errors. */
  private async attempts(t: Task, a: Active): Promise<string> {
    const times = t.retry?.times ?? 0
    for (let n = 1; ; n++) {
      try {
        const text = await this.execute(t, a)
        return n > 1 ? `${text} (try ${n})` : text
      } catch (e) {
        const message = (e as Error)?.message || String(e)
        if (a.cancelled || e instanceof Cancelled || e instanceof Problems || n > times || !isConnectionError(message)) throw e
        if (a.began && !repeatable(jobOf(t))) throw new Error(`${message}. Not tried again: the job had begun, and a second try could write twice`)
        a.log.push(a.sensitive && a.began ? 'Connection problem' : `Connection problem: ${message}`)
        this.step(a, `Try ${n + 1} of ${times + 1} in ${t.retry!.pauseSeconds} s…`)
        await this.pause(a, t.retry!.pauseSeconds * 1000)
      }
    }
  }

  private pause(a: Active, ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        a.cancelJob = null
        resolve()
      }, ms)
      a.cancelJob = () => {
        clearTimeout(timer)
        reject(new Cancelled())
      }
    })
  }

  private notifyDone(t: Task, run: TaskRun): void {
    const ok = run.status === 'success'
    if (run.status !== 'success' && run.status !== 'problems' && run.status !== 'error') return
    if (ok ? !t.notify.success : !t.notify.failure) return
    try {
      this.o.notify?.({ taskId: t.id, ok, title: `Task “${t.name}” ${ok ? 'finished' : run.status === 'problems' ? 'finished with problems' : 'failed'}`, body: run.summary })
    } catch {
      // A failing notifier must not break the run bookkeeping.
    }
  }

  private step(a: Active, text: string): void {
    a.step = text
    a.log.push(text)
    this.changed(a.run.taskId)
  }

  private async execute(t: Task, a: Active): Promise<string> {
    // Nobody is there to ask: what the user did not agree to is not done.
    const what = deletes(jobOf(t))
    if (what && (t.agreement ?? 'missing') === 'missing') throw new Error(`Not run. ${askFirst(what)}`)
    const used: string[] = []
    const conns = new Map<string, string>()
    try {
      for (const configId of jobConfigIds(jobOf(t))) {
        const shared = this.opened.get(configId)
        const live = shared ? undefined : this.o.connections.liveConnections().find((l) => l.configId === configId)
        if (live) {
          conns.set(configId, live.connId)
          continue
        }
        if (shared) {
          shared.users++
          used.push(configId)
          conns.set(configId, await shared.connId)
          if (a.cancelled) throw new Cancelled()
          continue
        }
        const cfg = await this.o.getConnection(configId).catch(() => {
          throw new Error('A saved connection used by this task no longer exists')
        })
        this.step(a, `Connecting to ${cfg.name || 'MongoDB'}…`)
        conns.set(configId, await this.open(configId, cfg, used))
        if (a.cancelled) throw new Cancelled()
      }
      a.sensitive = [...conns.values()].some((id) => this.o.connections.config(id).sensitive)
      return await this.dispatch(toLiveJob(jobOf(t), (id) => conns.get(id)!), a)
    } finally {
      let closed = 0
      for (const id of used) if (await this.release(id)) closed++
      if (closed) a.log.push(`Closed ${closed === 1 ? 'the connection' : `${closed} connections`} opened for this run`)
    }
  }

  private async open(configId: string, cfg: ConnectionConfig, used: string[]): Promise<string> {
    // Another run may have opened it while the settings were read.
    let c = this.opened.get(configId)
    if (c) c.users++
    else {
      c = { connId: this.o.connections.connect(cfg, { unattended: true }).then((r) => r.connId), users: 1 }
      this.opened.set(configId, c)
    }
    used.push(configId)
    return c.connId
  }

  /** True when this was the last run on the connection and it was closed. */
  private async release(configId: string): Promise<boolean> {
    const c = this.opened.get(configId)
    if (!c || --c.users) return false
    this.opened.delete(configId)
    const connId = await c.connId.catch(() => null)
    if (connId === null) return false
    await this.o.connections.disconnect(connId).catch(() => {})
    return true
  }

  private async job(a: Active, title: string, start: () => string | Promise<string>, cancel: (jobId: string) => void): Promise<JobProgress> {
    if (a.cancelled) throw new Cancelled()
    this.step(a, title)
    a.began = true
    const jobId = await start()
    a.jobId = jobId
    a.cancelJob = () => cancel(jobId)
    // Cancelled while the job was being prepared.
    if (a.cancelled) cancel(jobId)
    this.changed(a.run.taskId)
    const p = await this.o.watcher.wait(jobId)
    a.jobId = null
    a.cancelJob = null
    if (p.log?.length) {
      if (a.sensitive) a.log.push(`${fmt(p.log.length)} ${p.log.length === 1 ? 'line' : 'lines'} of the job's log not kept: the connection keeps its data private`)
      else a.log.push(...p.log)
    }
    if (p.state === 'cancelled') throw new Cancelled()
    if (p.state === 'error') throw new Error(p.error || p.message || 'The job failed')
    return p
  }

  private async script(r: ScriptRequest, a: Active): Promise<string> {
    if (a.cancelled) throw new Cancelled()
    this.step(a, 'Running the script…')
    a.began = true
    const { playground } = this.o.runners
    a.cancelJob = () => playground.cancel(a.run.id)
    try {
      const p = await playground.run({ runId: a.run.id, ...r })
      // Whatever a script prints or fails with may hold values.
      if (a.sensitive) a.log.push(`${fmt(p.logs.length)} ${p.logs.length === 1 ? 'line' : 'lines'} of output not kept: the connection keeps its data private`)
      else a.log.push(...p.logs.map((l) => (l.level === 'warn' || l.level === 'error' ? `${l.level}: ${l.text}` : l.text)))
      if (a.cancelled) throw new Cancelled()
      if (!p.ok) throw a.sensitive ? new Plain(`The script failed. ${NOT_KEPT}; run it in a playground to see it`) : new Error(p.error || 'The script failed')
      const n = p.valueKind === 'documents' ? (p.value as unknown[]).length : null
      return n === null ? 'Script finished' : `Script finished: ${fmt(n)} ${n === 1 ? 'document' : 'documents'} returned`
    } finally {
      a.cancelJob = null
    }
  }

  // -------------------------------------------------------------------------
  // Definitions as a file
  // -------------------------------------------------------------------------

  private async names(): Promise<[NamedConnection[], NamedConnection[]]> {
    const n = this.o.names
    return n ? Promise.all([n.connections(), n.sqlConnections()]) : [[], []]
  }

  async exportTo(ids: string[], path: string): Promise<number> {
    await this.load()
    const chosen = ids.length ? this.tasks.filter((t) => ids.includes(t.id)) : this.tasks
    await writeAtomic(path, writeDefinitions(chosen, ...(await this.names())))
    return chosen.length
  }

  async previewImport(path: string): Promise<TaskImportPreview> {
    return previewDefinitions(await readDefinitionFile(path), ...(await this.names()))
  }

  async importFrom(path: string, choice: TaskImportChoice): Promise<string[]> {
    await this.load()
    const added = readDefinitions(await readDefinitionFile(path), choice, ...(await this.names()))
    this.tasks.push(...added)
    await this.save('tasks')
    this.changed(null)
    return added.map((t) => t.id)
  }

  private async dispatch(j: TaskJobInput, a: Active): Promise<string> {
    const { transfers, comparisons, migrations, masking, copies } = this.o.runners
    if (j.kind === 'import' || j.kind === 'sqlImport' || j.kind === 'mask' || j.kind === 'copy' || j.kind === 'reschema') assertJobWritable(j, (connId) => this.o.connections.config(connId))
    if (j.kind === 'export' || j.kind === 'sqlExport' || j.kind === 'mask' || j.kind === 'copy') assertDataStays(j, (connId) => this.o.connections.config(connId))
    // Comparing alone moves nothing; syncing does.
    if (j.kind === 'compareSync' && !j.request.dryRun && (j.request.sync.insertMissing || j.request.sync.overwrite !== 'none')) assertDataStays(j, (connId) => this.o.connections.config(connId))
    const tCancel = (id: string): void => transfers.cancel(id)
    switch (j.kind) {
      case 'export':
        return outcome(await this.job(a, 'Exporting…', () => transfers.startExport(j.request, a.run.taskId), tCancel), 'Export finished', a.sensitive)
      case 'import':
        return outcome(await this.job(a, 'Importing…', () => transfers.startImport(j.request), tCancel), 'Import finished', a.sensitive)
      case 'sqlExport':
        return outcome(await this.job(a, 'Migrating to SQL…', () => migrations.startToSql(j.request), (id) => migrations.cancel(id)), 'Migration finished', a.sensitive)
      case 'sqlImport':
        return outcome(await this.job(a, 'Importing from SQL…', () => migrations.startFromSql(j.request), (id) => migrations.cancel(id)), 'Import finished', a.sensitive)
      case 'mask':
        return outcome(await this.job(a, 'Masking…', () => masking.start(j.request), (id) => masking.cancel(id)), 'Masking finished', a.sensitive)
      case 'reschema':
        return outcome(await this.job(a, 'Restructuring…', () => masking.reschemaStart(j.request, { batchSize: j.request.batchSize }), (id) => masking.cancel(id)), 'Restructuring finished', a.sensitive)
      case 'script':
        return this.script(j.request, a)
      case 'copy':
        return outcome(await this.job(a, 'Copying…', () => copies.start(j.request), (id) => copies.cancel(id)), 'Copy finished', a.sensitive)
      case 'compareSync': {
        const r = j.request
        const { source, target } = r.compare
        const cCancel = (id: string): void => comparisons.cancel(id)
        const { source: _s, target: _t, ...base } = r.compare
        const cmp = await this.job(
          a,
          'Comparing…',
          () => (r.set ? comparisons.startSet({ source: { connId: source.connId, db: source.db }, target: { connId: target.connId, db: target.db }, pairs: r.set.pairs, base }) : comparisons.start(r.compare)),
          cCancel
        )
        try {
          const rows = r.set ? comparisons.setSummary(cmp.jobId).rows : []
          const done = r.set ? rows.filter((x) => x.state === 'done') : [{ jobId: cmp.jobId, counts: comparisons.summary(cmp.jobId) }]
          const jobIds = done.map((x) => x.jobId!)
          const s = { different: 0, onlySource: 0, onlyTarget: 0, identical: 0, unpaired: 0 }
          for (const x of done) for (const k of Object.keys(s) as (keyof typeof s)[]) s[k] += x.counts![k]
          const counts = `${fmt(s.different)} different, ${fmt(s.onlySource)} only in source, ${fmt(s.onlyTarget)} only in target, ${fmt(s.identical)} identical${s.unpaired ? `, ${fmt(s.unpaired)} groups not paired` : ''}`
          a.log.push(`Compared: ${counts}`)
          for (const x of rows) if (x.state === 'source' || x.state === 'target') a.log.push(`Only in the ${x.state}: ${x.source ?? x.target} (not synced; use Copy for whole collections)`)
          // A chosen pair with one side missing is a failure; without a choice, such collections are left out.
          const failed = rows.filter((x) => x.state === 'error' || (r.set?.pairs && (x.state === 'source' || x.state === 'target')))
          if (r.set && !done.length && !failed.length) throw new Plain(`No collection exists in both ${source.db} and ${target.db}`)
          // The pairs that could be compared are still synced; the run ends with problems.
          // Chosen fields that no document has: without them, equal keys say nothing about the documents.
          const blind = done.filter((x) => x.counts!.notCompared)
          const absent = [...new Set(done.flatMap((x) => x.counts!.notFound ?? []))]
          if (absent.length) a.log.push(`Not found in any document: ${absent.join(', ')}`)
          const finish = (text: string, problems?: number): string => {
            const why = a.sensitive ? '' : ` (${failed[0]?.source ?? failed[0]?.target}: ${failed[0]?.error ?? failed[0]?.note})`
            if (failed.length) throw new (done.length ? Problems : Plain)(`${failed.length} of ${rows.length} pairs could not be compared${why}. ${text}`)
            if (blind.length) throw new Problems(`${r.set ? `Nothing was compared in ${blind.length} of ${rows.length} pairs` : 'Nothing was compared'}: no document has the chosen fields (${absent.join(', ')}). ${text}`)
            if (problems) throw new Problems(text)
            return absent.length ? `${text}. Not found in any document: ${absent.join(', ')}` : text
          }
          if (!r.sync.insertMissing && !r.sync.deleteExtra && r.sync.overwrite === 'none') return finish(`Compared: ${counts}`)
          const plans = r.set ? await comparisons.setPlan({ ...r.sync, setJobId: cmp.jobId, jobIds }) : [await comparisons.plan({ ...r.sync, compareJobId: cmp.jobId })]
          const sum = (k: 'inserts' | 'updates' | 'deletes'): number => plans.reduce((n, p) => n + p[k], 0)
          const planText = `${fmt(sum('inserts'))} inserts, ${fmt(sum('updates'))} overwrites, ${fmt(sum('deletes'))} deletes`
          a.log.push(`Sync plan: ${planText}`)
          if (r.dryRun) return finish(`Dry run: ${planText}; nothing written (${counts})`)
          const todo = plans.flatMap((p, i) => (p.inserts || p.updates || p.deletes ? [jobIds[i]] : []))
          if (!todo.length) return finish(blind.length ? counts : `Already in sync (${counts})`)
          const sync = await this.job(a, 'Syncing…', () => (r.set ? comparisons.startSetSync({ ...r.sync, setJobId: cmp.jobId, jobIds: todo }) : comparisons.startSync({ ...r.sync, compareJobId: cmp.jobId })), cCancel)
          // Documents were refused or changed in between: the run must not look like a success.
          return finish(sync.message ?? `Synced: ${planText}`, sync.problems)
        } finally {
          comparisons.dispose(cmp.jobId)
        }
      }
    }
  }
}

/** Resolves once a run and every run it set off are over. */
async function settled(a: Active): Promise<void> {
  await a.promise
  await Promise.all(a.followers.map(settled))
}

/** The result line of a job, thrown when part of the job failed. */
function outcome(p: JobProgress, fallback: string, sensitive = false): string {
  const text = p.message ?? fallback
  if (!p.problems) return text
  if (sensitive) throw new Problems(text)
  // Jobs that do not name their first problem have it in the log.
  const first = p.problem ?? p.log?.find((l) => /fail|error|refused|duplicate|invalid|left out|not in the file|still holds|stored as null/i.test(l) && l !== text)
  throw new Problems(first && !text.includes(first) ? `${text} (${first})` : text)
}

/** `deletesText` for a job read from disk, which may be damaged. */
function deletes(j: TaskJob): string | null {
  try {
    return deletesText(j)
  } catch {
    return null
  }
}

const askFirst = (what: string): string => `Every run ${what}. Edit the task and confirm that first.`

const MAX_DEFINITIONS_BYTES = 20 * 1024 * 1024

async function readDefinitionFile(path: string): Promise<string> {
  if ((await fs.stat(path)).size > MAX_DEFINITIONS_BYTES) throw new Error('This file is too large for task definitions')
  return (await fs.readFile(path, 'utf8')).replace(/^\uFEFF/, '')
}

async function readFile<T>(path: string): Promise<T | null> {
  let text: string
  try {
    text = await fs.readFile(path, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
  try {
    return decodeIpc(text) as T
  } catch {
    // Keep the unreadable file for inspection instead of overwriting it.
    await fs.rename(path, `${path}.bad-${Date.now()}`).catch(() => {})
    return null
  }
}

async function writeAtomic(path: string, text: string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  await fs.writeFile(tmp, text, 'utf8')
  await fs.rename(tmp, path)
}

type Handlers = { [K in keyof TasksApi]: (...args: Parameters<TasksApi[K]>) => Promise<ReturnType<TasksApi[K]>> | ReturnType<TasksApi[K]> }

/** IPC handlers for the tasks methods; spread into createApi()'s result. */
export function tasksHandlers(s: TaskService): Handlers {
  return {
    tasksList: () => s.list(),
    tasksCreate: (t) => s.create(t),
    tasksUpdate: (id, patch) => s.update(id, patch),
    tasksDuplicate: (id) => s.duplicate(id),
    tasksDelete: (id) => s.remove(id),
    tasksRunNow: (id) => s.runNow(id),
    tasksCancel: (id) => s.cancel(id),
    tasksRuns: (id) => s.runsOf(id),
    tasksClearRuns: (id) => s.clearRuns(id),
    tasksRunMany: (ids, o) => s.runMany(ids, o),
    tasksCancelQueue: () => s.cancelQueue(),
    tasksPaused: () => s.isPaused(),
    tasksSetPaused: (paused) => s.setPaused(paused),
    tasksExportToFile: (ids, path) => s.exportTo(ids, path),
    tasksPreviewImport: (path) => s.previewImport(path),
    tasksImport: (path, choice) => s.importFrom(path, choice)
  }
}
