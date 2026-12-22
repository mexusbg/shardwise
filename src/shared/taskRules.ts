import { syncDeletesData } from './compareApi'
import { deletesTargetData } from './copyApi'
import type { TaskJob, TaskJobInput } from './tasksApi'
import { importDeletesTargetData } from './transferForm'

/** What a saved job does to its targets: which databases change, whether it can be repeated, and what it deletes. */

export interface TaskTarget {
  configId: string
  /** null: not known before the run (a script, a whole-server restore). */
  db: string | null
}

/** Databases a finished run may have changed; the tree reads them again. */
export function taskTargets(j: TaskJob): TaskTarget[] {
  switch (j.kind) {
    case 'export':
    case 'sqlExport':
      return []
    case 'import':
    case 'sqlImport':
      return [{ configId: j.request.configId, db: j.request.db || null }]
    case 'reschema':
      return [{ configId: j.request.configId, db: j.request.db }]
    case 'script':
      return [{ configId: j.request.configId, db: null }]
    case 'copy':
      return [{ configId: j.request.target.configId, db: j.request.target.db }]
    case 'mask': {
      const { source, target: t } = j.request
      if (t.kind === 'file') return []
      return [t.kind === 'collection' ? { configId: t.configId, db: t.db } : { configId: source.configId, db: source.db }]
    }
    case 'compareSync': {
      const { compare, sync, dryRun } = j.request
      if (dryRun) return []
      const to = sync.direction === 'targetToSource' ? compare.source : compare.target
      return [{ configId: to.configId, db: to.db }]
    }
  }
}

/**
 * Running the job again after it broke off halfway gives the same result as one full run. False where a second try
 * could add documents or rows twice, or change a value that was changed already.
 */
export function repeatable(j: TaskJob): boolean {
  switch (j.kind) {
    case 'export':
      return j.request.ifExists !== 'fail'
    case 'compareSync':
      return true
    case 'import':
      return importDeletesTargetData(j.request)
    case 'sqlExport':
      return j.request.mode === 'dropCreate' || j.request.mode === 'truncate'
    case 'sqlImport':
      return j.request.dropTarget || (j.request.mode === 'upsert' && j.request.sources.every((s) => !s.include || s.idMode === 'pk'))
    case 'mask':
      return j.request.target.kind === 'file' || (j.request.target.kind === 'collection' && j.request.target.dropFirst)
    case 'copy': {
      const again = (c: string): boolean => c !== 'abort' && c !== 'newIds'
      return again(j.request.options.conflict) && !!(j.request.items ?? []).every((i) => !i.conflict || again(i.conflict))
    }
    case 'script':
    case 'reschema':
      return false
  }
}

const CONNECTION_ERROR =
  /ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ESOCKETTIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|EHOSTDOWN|ENETUNREACH|ENETDOWN|EPIPE|socket hang up|server selection|MongoNetwork|MongoServerSelection|PoolCleared|connection (?:pool .*)?(?:was |is )?(?:closed|lost|reset|refused|timed out)|connection \d+ to .* (?:closed|timed out)|Topology is closed|not (?:primary|master)|no primary|node is recovering|interrupted (?:at shutdown|due to repl)|could not (?:reach|connect to)/i

/** The run failed because the server could not be reached, not because of what it was asked to do. */
export const isConnectionError = (message: string): boolean => CONNECTION_ERROR.test(message) && !/authentication failed|bad auth|not authorized|auth(?:entication)? error/i.test(message)

const inDb = (db: string): string => (db ? ` in ${db}` : '')

/**
 * What every run deletes or overwrites, in words; null when nothing is known to be. Such a job needs the user's agreement.
 * What a script does is not known; the dialogs say so.
 */
export function deletesText(j: TaskJob | TaskJobInput): string | null {
  switch (j.kind) {
    case 'import':
      return j.request.dropFirst ? `drops the target collections${inDb(j.request.db)} first` : j.request.clearFirst ? `deletes all documents of the target collections${inDb(j.request.db)} first` : null
    case 'sqlImport':
      return j.request.dropTarget ? `drops the target collections${inDb(j.request.db)} first` : null
    case 'sqlExport':
      return j.request.mode === 'dropCreate' ? 'drops the SQL tables first' : j.request.mode === 'truncate' ? 'empties the SQL tables first' : null
    case 'copy':
      if (!deletesTargetData(j.request)) return null
      return j.request.options.conflict === 'drop' || j.request.items?.some((i) => i.conflict === 'drop') ? `drops the target collections${inDb(j.request.target.db)} first` : `empties the target collections${inDb(j.request.target.db)} first`
    case 'mask': {
      const { source, target: t } = j.request
      if (t.kind === 'inPlace') return `overwrites the original values in ${source.db}.${source.coll}`
      return t.kind === 'collection' && t.dropFirst ? `drops ${t.db}.${t.coll} first` : null
    }
    case 'compareSync': {
      if (!syncDeletesData(j.request)) return null
      const { source, target } = j.request.compare
      const back = j.request.sync.direction === 'targetToSource'
      const [from, to] = back ? [target, source] : [source, target]
      const name = (s: { db: string; coll: string }): string => (s.coll ? `${s.db}.${s.coll}` : s.db)
      return `deletes documents in ${name(to)} that ${name(from)} does not have${j.request.sync.emptySource ? ', and all of them when it has none' : ''}`
    }
    case 'reschema':
      return `changes the fields of the documents in ${j.request.db}.${j.request.coll} in place`
    default:
      return null
  }
}

/** Would `after` make the task wait for itself, directly or through others? */
export function chainLoops(id: string, after: string, tasks: readonly { id: string; after?: string | null }[]): boolean {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const seen = new Set<string>()
  for (let cur: string | null | undefined = after; cur && !seen.has(cur); cur = byId.get(cur)?.after) {
    if (cur === id) return true
    seen.add(cur)
  }
  return false
}
