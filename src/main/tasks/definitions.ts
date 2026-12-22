import { randomBytes, randomUUID } from 'crypto'
import { decodeIpc, encodeIpc } from '@shared/ipcCodec'
import { secretInside } from '@shared/secretText'
import { deletesText } from '@shared/taskRules'
import { validateSchedule } from '@shared/taskSchedule'
import { TASK_KIND_LABELS } from '@shared/tasksApi'
import type { Task, TaskImportChoice, TaskImportConnection, TaskImportPreview, TaskJob, TaskRetry, TaskSettings } from '@shared/tasksApi'
import { jobConfigIds, jobSqlIds, remapJob } from './convert'

/**
 * Task definitions as a file for another computer or person. Connections are named, never described; hash secrets
 * and anything that looks like a password stay out. A file from elsewhere is data: checked field by field, shown before
 * it is saved, and its tasks are paused.
 */

const FORMAT = 'shardwise-tasks'
const VERSION = 1
const MAX_TASKS = 1000

export interface NamedConnection {
  id: string
  name: string
}

type FileTask = Omit<TaskSettings, 'after'> & TaskJob & { id: string; after?: string; newSalt?: true }

interface TaskFile {
  format: string
  version: number
  connections: NamedConnection[]
  sqlConnections: NamedConnection[]
  tasks: FileTask[]
}

const jobOf = (t: Task | FileTask): TaskJob => ({ kind: t.kind, request: t.request }) as TaskJob

/** The job without its hash secrets. */
function withoutSalt(j: TaskJob): { job: TaskJob; removed: boolean } {
  if (j.kind !== 'mask') return { job: j, removed: false }
  const rules = j.request.rules.map(({ salt: _salt, ...r }) => r)
  return { job: { kind: 'mask', request: { ...j.request, rules, salt: '' } }, removed: true }
}

export function writeDefinitions(tasks: readonly Task[], connections: readonly NamedConnection[], sqlConnections: readonly NamedConnection[]): string {
  const ids = new Set(tasks.map((t) => t.id))
  const used = { conn: new Set<string>(), sql: new Set<string>() }
  const out = tasks.map((t): FileTask => {
    const { job, removed } = withoutSalt(jobOf(t))
    const secret = secretInside(job.request) ?? secretInside(t.name)
    if (secret) throw new Error(`The task “${t.name}” holds ${secret}. Take it out of the task, then export again. Nothing was written.`)
    jobConfigIds(job).forEach((x) => used.conn.add(x))
    jobSqlIds(job).forEach((x) => used.sql.add(x))
    return {
      id: t.id,
      name: t.name,
      folder: t.folder || undefined,
      schedule: t.schedule,
      enabled: t.enabled,
      catchUp: t.catchUp,
      notify: t.notify,
      retry: t.retry ?? undefined,
      after: t.after && ids.has(t.after) ? t.after : undefined,
      newSalt: removed || undefined,
      ...job
    } as FileTask
  })
  const named = (list: readonly NamedConnection[], ids: Set<string>): NamedConnection[] => [...ids].map((id) => ({ id, name: list.find((c) => c.id === id)?.name ?? '' }))
  const file: TaskFile = { format: FORMAT, version: VERSION, connections: named(connections, used.conn), sqlConnections: named(sqlConnections, used.sql), tasks: out }
  return `${JSON.stringify(JSON.parse(encodeIpc(file)), null, 2)}\n`
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === 'string'

type Shape = Record<string, 'string' | 'object' | 'array' | 'boolean' | 'number'>
const has = (v: unknown, shape: Shape): boolean =>
  isObject(v) && Object.entries(shape).every(([k, t]) => (t === 'array' ? Array.isArray(v[k]) : t === 'object' ? isObject(v[k]) : typeof v[k] === t))
const PLACE: Shape = { configId: 'string', db: 'string' }
const NS: Shape = { ...PLACE, coll: 'string' }

/** The parts of a request the app relies on when it lists, shows and starts the job. */
function wellFormed(j: { kind: unknown; request: unknown }): j is TaskJob {
  const r = j.request as Record<string, never>
  switch (j.kind) {
    case 'export':
      return has(r, { ...PLACE, collections: 'array', format: 'string', target: 'string' })
    case 'import':
      return has(r, { ...PLACE, collection: 'string', format: 'string', source: 'string', mode: 'string', dropFirst: 'boolean' })
    case 'sqlExport':
      return has(r, { ...PLACE, collections: 'array', target: 'object', mode: 'string' }) && isText((r.target as { kind?: unknown }).kind)
    case 'sqlImport':
      return has(r, { ...PLACE, sqlConnId: 'string', sources: 'array', mode: 'string', dropTarget: 'boolean' })
    case 'mask':
      return has(r, { source: 'object', rules: 'array', target: 'object' }) && has(r.source, NS) && ((r.target as { kind?: unknown }).kind === 'collection' ? has(r.target, { ...NS, dropFirst: 'boolean' }) : ((r.target as { kind?: unknown }).kind === 'file' && has(r.target, { path: 'string' })) || (r.target as { kind?: unknown }).kind === 'inPlace')
    case 'copy':
      return has(r, { source: 'object', target: 'object', options: 'object' }) && has(r.source, PLACE) && has(r.target, PLACE) && has(r.options, { conflict: 'string' })
    case 'script':
      return has(r, { ...PLACE, code: 'string', language: 'string', timeoutMS: 'number' })
    case 'reschema':
      return has(r, { ...NS, filter: 'object', ops: 'array', batchSize: 'number' })
    case 'compareSync':
      return has(r, { compare: 'object', sync: 'object', dryRun: 'boolean' }) && has((r.compare as { source?: unknown }).source, PLACE) && has((r.compare as { target?: unknown }).target, PLACE)
    default:
      return false
  }
}

const cleanRetry = (r: unknown): TaskRetry | undefined => {
  const x = r as Partial<TaskRetry> | null
  return x && Number.isInteger(x.times) && x.times! > 0 && Number.isFinite(x.pauseSeconds) ? { times: Math.min(10, x.times!), pauseSeconds: Math.min(3600, Math.max(1, x.pauseSeconds!)) } : undefined
}

interface Parsed {
  tasks: FileTask[]
  connections: NamedConnection[]
  sqlConnections: NamedConnection[]
  problems: string[]
}

function parse(text: string): Parsed {
  let f: unknown
  try {
    f = decodeIpc(text)
  } catch {
    throw new Error('This file cannot be read: it is not valid JSON')
  }
  if (!isObject(f) || f.format !== FORMAT || !Array.isArray(f.tasks)) throw new Error('This is not a file with Shardwise tasks')
  if (typeof f.version !== 'number' || f.version > VERSION) throw new Error('This file was written by a newer version of Shardwise. Update Shardwise to read it.')
  if (f.tasks.length > MAX_TASKS) throw new Error(`This file holds more than ${MAX_TASKS} tasks`)
  const problems: string[] = []
  const tasks: FileTask[] = []
  f.tasks.forEach((t: unknown, i: number) => {
    const label = isObject(t) && isText(t.name) && t.name.trim() ? `“${t.name.trim().slice(0, 80)}”` : `Task ${i + 1}`
    if (!isObject(t) || !isText(t.name) || !t.name.trim() || !isText(t.id)) return problems.push(`${label} has no name`)
    if (!isText(t.kind) || !Object.hasOwn(TASK_KIND_LABELS, t.kind) || !wellFormed(t as never)) return problems.push(`${label} is not complete or of an unknown kind`)
    let bad: string | null
    try {
      bad = isObject(t.schedule) ? validateSchedule(t.schedule as never) : 'no schedule'
    } catch {
      bad = 'cannot be read'
    }
    if (bad) return problems.push(`${label}: the schedule is not valid (${bad})`)
    let job = jobOf(t as never)
    // An agreement given elsewhere does not count here.
    if (job.kind === 'copy') {
      const { destructiveConsent: _d, ...r } = job.request
      job = { kind: 'copy', request: r }
    }
    const notify = isObject(t.notify) ? t.notify : {}
    return tasks.push({
      id: t.id,
      name: t.name.trim().slice(0, 200),
      folder: isText(t.folder) ? t.folder.trim().slice(0, 100) || undefined : undefined,
      schedule: t.schedule as unknown as Task['schedule'],
      enabled: t.enabled === true,
      catchUp: t.catchUp === 'runOnce' ? 'runOnce' : 'skip',
      notify: { success: notify.success === true, failure: notify.failure !== false },
      retry: cleanRetry(t.retry),
      after: isText(t.after) ? t.after : undefined,
      newSalt: job.kind === 'mask' && !job.request.salt ? true : undefined,
      ...job
    } as FileTask)
  })
  const named = (v: unknown): NamedConnection[] => (Array.isArray(v) ? v.filter((c): c is Record<string, string> => isObject(c) && isText(c.id)).map((c) => ({ id: c.id, name: isText(c.name) ? c.name : '' })) : [])
  return { tasks, connections: named(f.connections), sqlConnections: named(f.sqlConnections), problems }
}

function matches(ids: Iterable<string>, inFile: NamedConnection[], own: readonly NamedConnection[]): TaskImportConnection[] {
  return [...new Set(ids)].map((id) => {
    const name = inFile.find((c) => c.id === id)?.name ?? ''
    const same = name ? own.filter((c) => c.name === name) : []
    // Two saved connections with the same name: the user has to say which.
    return { id, name, match: own.find((c) => c.id === id)?.id ?? (same.length === 1 ? same[0].id : null) }
  })
}

export function previewDefinitions(text: string, connections: readonly NamedConnection[], sqlConnections: readonly NamedConnection[]): TaskImportPreview {
  const p = parse(text)
  const jobs = p.tasks.map(jobOf)
  return {
    tasks: p.tasks.map((t, i) => ({
      name: t.name,
      job: jobs[i],
      folder: t.folder,
      schedule: t.schedule,
      deletes: deletesText(jobs[i]),
      connections: jobConfigIds(jobs[i]),
      sqlConnections: jobSqlIds(jobs[i]),
      newSalt: t.newSalt
    })),
    connections: matches(jobs.flatMap(jobConfigIds), p.connections, connections),
    sqlConnections: matches(jobs.flatMap(jobSqlIds), p.sqlConnections, sqlConnections),
    problems: p.problems
  }
}

/** New tasks from the chosen definitions: own ids, own connections, paused. */
export function readDefinitions(text: string, choice: TaskImportChoice, connections: readonly NamedConnection[], sqlConnections: readonly NamedConnection[]): Task[] {
  const all = parse(text).tasks
  const chosen = [...new Set(choice.tasks)].map((i) => all[i]).filter((t) => t)
  const own = chosen.map(() => randomUUID() as string)
  // Two tasks with one id in a damaged file stay two tasks; the ones that run after it follow the first.
  const ids = new Map([...chosen.entries()].reverse().map(([i, t]) => [t.id, own[i]]))
  const pick = (map: Record<string, string>, own: readonly NamedConnection[], task: string) => (id: string): string => {
    const to = Object.hasOwn(map, id) ? map[id] : undefined
    if (!to || !own.some((c) => c.id === to)) throw new Error(`Choose a connection for the task “${task}”`)
    return to
  }
  const now = new Date()
  return chosen.map((t, i) => {
    let job = remapJob(jobOf(t), pick(choice.connections, connections, t.name), pick(choice.sqlConnections, sqlConnections, t.name))
    if (job.kind === 'mask' && !job.request.salt) job = { kind: 'mask', request: { ...job.request, salt: randomBytes(16).toString('hex') } }
    const { newSalt: _n, after, kind: _k, request: _r, ...settings } = t
    return { ...settings, ...job, id: own[i], after: after ? ids.get(after) : undefined, enabled: false, nextRunAt: null, createdAt: now, updatedAt: now, agreement: deletesText(job) ? (choice.agreeToDelete ? 'given' : 'missing') : undefined } as Task
  })
}
