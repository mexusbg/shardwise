import type { ExportRequest, ImportRequest, PlaygroundLanguage } from './api'
import type { CollectionPair, CompareRequest, CompareSide, SyncOptions } from './compareApi'
import type { CopyRequest } from './copyApi'
import type { FromSqlRequest, ToSqlRequest } from './migrationApi'
import type { MaskRequest, MaskSource, MaskTarget, ReschemaRequest } from './maskingApi'

/**
 * Tasks & scheduler contract: saved import / export / compare-sync / SQL migration / masking / copy / script /
 * restructure jobs, run on demand
 * or on a schedule while the app runs. Implemented by `tasksHandlers()` in src/main/tasks/service.ts.
 *
 * Saved tasks reference saved connections by config id; live connection ids are mapped when saving and again
 * (connecting when needed) at run time.
 */

export type TaskKind = 'export' | 'import' | 'compareSync' | 'sqlExport' | 'sqlImport' | 'mask' | 'copy' | 'script' | 'reschema'

export const TASK_KIND_LABELS: Record<TaskKind, string> = {
  export: 'Export',
  import: 'Import',
  compareSync: 'Compare & sync',
  sqlExport: 'Migrate to SQL',
  sqlImport: 'Import from SQL',
  mask: 'Data masking',
  copy: 'Copy',
  script: 'Script',
  reschema: 'Restructure fields'
}

/** Days of the week as `Date.getDay()`: 0 = Sunday. Times are local `HH:MM`. */
export type TaskSchedule =
  | { kind: 'none' }
  | { kind: 'once'; at: Date }
  | ({ kind: 'interval'; every: number; unit: 'minutes' | 'hours' } & ScheduleRange)
  | ({ kind: 'daily'; time: string } & ScheduleRange)
  | ({ kind: 'weekly'; days: number[]; time: string } & ScheduleRange)
  | ({ kind: 'monthly'; on: MonthlyOn; time: string } & ScheduleRange)

/** First and last calendar day of a repeating schedule as local `YYYY-MM-DD`; both days count. */
export interface ScheduleRange {
  from?: string
  until?: string
}

/** Day of the month. `day` 29 to 31 is the last day in shorter months. `nth` -1 is the last one of the month. */
export type MonthlyOn = { type: 'day'; day: number } | { type: 'last' } | { type: 'weekday'; nth: 1 | 2 | 3 | 4 | -1; weekday: number }

/** Runs missed while the app was closed (or the computer asleep): skip them, or run once at startup. */
export type CatchUpPolicy = 'skip' | 'runOnce'

export interface TaskNotify {
  success: boolean
  failure: boolean
}

/** Tries again when the server cannot be reached. */
export interface TaskRetry {
  /** Further tries after the first one. */
  times: number
  pauseSeconds: number
}

export const MAX_RETRIES = 10
export const MAX_RETRY_PAUSE_S = 3600

/** Compare & sync of several collections: the sides name the databases only (`coll` is empty). */
export interface CompareSyncSet {
  /** Missing = every collection that both databases have when the task runs. */
  pairs?: CollectionPair[]
}

type WithConfig<T> = Omit<T, 'connId'> & { configId: string }

// Requests as the job starters take them (live connection ids).

export interface CompareSyncRequest {
  compare: CompareRequest
  sync: SyncOptions
  /** Compare and compute the sync plan without writing. */
  dryRun: boolean
  set?: CompareSyncSet
}

/** A playground script, run like the Run button does: own worker, read-only connections refuse writes. */
export interface ScriptRequest {
  connId: string
  db: string
  code: string
  language: PlaygroundLanguage
  /** 0 = no limit. */
  timeoutMS: number
}

export interface ReschemaTaskRequest extends ReschemaRequest {
  /** 0 = one updateMany. */
  batchSize: number
}

export type TaskJobInput =
  | { kind: 'export'; request: ExportRequest }
  | { kind: 'import'; request: ImportRequest }
  | { kind: 'compareSync'; request: CompareSyncRequest }
  | { kind: 'sqlExport'; request: ToSqlRequest }
  | { kind: 'sqlImport'; request: FromSqlRequest }
  | { kind: 'mask'; request: MaskRequest }
  | { kind: 'copy'; request: CopyRequest }
  | { kind: 'script'; request: ScriptRequest }
  | { kind: 'reschema'; request: ReschemaTaskRequest }

// Saved requests (connection config ids).

export type SavedCompareSide = WithConfig<CompareSide>

export interface SavedCompareSync {
  compare: Omit<CompareRequest, 'source' | 'target'> & { source: SavedCompareSide; target: SavedCompareSide }
  sync: SyncOptions
  dryRun: boolean
  set?: CompareSyncSet
}

export type SavedMaskTarget = Exclude<MaskTarget, { kind: 'collection' }> | WithConfig<Extract<MaskTarget, { kind: 'collection' }>>

export interface SavedMask {
  source: WithConfig<MaskSource>
  rules: MaskRequest['rules']
  salt: string
  target: SavedMaskTarget
}

export type SavedCopy = Omit<CopyRequest, 'source' | 'target'> & { source: WithConfig<CopyRequest['source']>; target: WithConfig<CopyRequest['target']> }

export type TaskJob =
  | { kind: 'export'; request: WithConfig<ExportRequest> }
  | { kind: 'import'; request: WithConfig<ImportRequest> }
  | { kind: 'compareSync'; request: SavedCompareSync }
  | { kind: 'sqlExport'; request: WithConfig<ToSqlRequest> }
  | { kind: 'sqlImport'; request: WithConfig<FromSqlRequest> }
  | { kind: 'mask'; request: SavedMask }
  | { kind: 'copy'; request: SavedCopy }
  | { kind: 'script'; request: WithConfig<ScriptRequest> }
  | { kind: 'reschema'; request: WithConfig<ReschemaTaskRequest> }

export interface TaskSettings {
  name: string
  schedule: TaskSchedule
  enabled: boolean
  catchUp: CatchUpPolicy
  notify: TaskNotify
  /** Folder in the task list; unset or empty: none. */
  folder?: string
  /** Id of a task: run when that one succeeded, whatever started it. */
  after?: string | null
  retry?: TaskRetry | null
}

export type Task = TaskSettings &
  TaskJob & {
    id: string
    createdAt: Date
    updatedAt: Date
    /** Only on jobs that delete (see `deletesText`). */
    agreement?: DeleteAgreement
    /** Next scheduled run; null when the task is disabled, manual or a past one-off. */
    nextRunAt: Date | null
  }

/** `problems`: the job ended, but documents, files or indexes failed on the way. */
export type TaskRunStatus = 'running' | 'success' | 'problems' | 'error' | 'cancelled' | 'skipped'

/**
 * What the user said to a job that deletes or overwrites on every run. `before`: saved by a version that did not ask and
 * already run by its schedule; it goes on, and the next edit asks. `missing`: does not run until the user agrees.
 */
export type DeleteAgreement = 'given' | 'before' | 'missing'
/** `chain`: another task succeeded. */
export type TaskTrigger = 'manual' | 'schedule' | 'catchUp' | 'chain'

export interface TaskRun {
  id: string
  taskId: string
  trigger: TaskTrigger
  status: TaskRunStatus
  startedAt: Date
  endedAt?: Date
  summary: string
  /** Last lines of the job logs. */
  log: string[]
}

export interface TaskRunning {
  runId: string
  startedAt: Date
  /** Job currently running (its progress arrives as `job:progress`). */
  jobId: string | null
  step: string
}

export type TaskInfo = Task & {
  /** Saved connections the task uses. */
  configIds: string[]
  lastRun: TaskRun | null
  running: TaskRunning | null
  /** Waits for its turn in "Run one after another". */
  queued?: boolean
}

export interface TaskCreate extends TaskSettings {
  job: TaskJobInput
  /** The user agreed to what every run deletes; needed for jobs that do. */
  agreeToDelete?: boolean
}

export type TaskPatch = Partial<TaskSettings> & { agreeToDelete?: boolean }

/** A file of task definitions read for an import; nothing is saved yet. */
export interface TaskImportPreview {
  tasks: {
    name: string
    /** Names connections by their id in the file. */
    job: TaskJob
    folder?: string
    schedule: TaskSchedule
    /** What every run deletes or can change; null: nothing. */
    deletes: string | null
    connections: string[]
    sqlConnections: string[]
    /** Values are hashed with a secret that is not in the file. */
    newSalt?: boolean
  }[]
  connections: TaskImportConnection[]
  sqlConnections: TaskImportConnection[]
  /** Entries left out because they could not be read. */
  problems: string[]
}

export interface TaskImportConnection {
  id: string
  name: string
  /** Own saved connection that fits (same id or name); null: the user has to choose. */
  match: string | null
}

export interface TaskImportChoice {
  /** Positions in `TaskImportPreview.tasks`. */
  tasks: number[]
  /** Connection id in the file → own saved connection. */
  connections: Record<string, string>
  sqlConnections: Record<string, string>
  /** The user agreed to what the chosen tasks delete; without it such tasks are added but do not run. */
  agreeToDelete?: boolean
}

/** Push events (spread into ApiEvents). */
export interface TasksEvents {
  /** `wrote`: a run ended that may have changed these databases of saved connections (`db` null: any of them). */
  'tasks:changed': { taskId: string | null; wrote?: { configId: string; db: string | null }[] }
}

/** Renderer-callable methods; implemented by `tasksHandlers()` in src/main/tasks/service.ts. */
export interface TasksApi {
  tasksList(): TaskInfo[]
  tasksCreate(t: TaskCreate): TaskInfo
  tasksUpdate(id: string, patch: TaskPatch): TaskInfo
  tasksDuplicate(id: string): TaskInfo
  tasksDelete(id: string): void
  /** Starts a run in the background; resolves with the run id. */
  tasksRunNow(id: string): string
  tasksCancel(id: string): void
  tasksRuns(id: string): TaskRun[]
  tasksClearRuns(id: string): void
  /** Runs the tasks one after another in this order; resolves when the first one started. */
  tasksRunMany(ids: string[], o: { stopOnError: boolean }): void
  /** Drops the tasks that still wait for their turn. */
  tasksCancelQueue(): void
  /** All schedules and chains are on hold. */
  tasksPaused(): boolean
  tasksSetPaused(paused: boolean): void
  /** Writes task definitions without secrets; resolves with their number. */
  tasksExportToFile(ids: string[], path: string): number
  tasksPreviewImport(path: string): TaskImportPreview
  /** Adds the chosen tasks, paused; resolves with their ids. */
  tasksImport(path: string, choice: TaskImportChoice): string[]
}
