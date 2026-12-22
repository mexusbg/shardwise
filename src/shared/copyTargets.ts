import { COPY_CONFLICT_LABELS, isDestructive } from './copyApi'
import type { CopyConflict, CopyEntryType, CopyTargetCheck, CopyTargetInfo } from './copyApi'

/** What a copy does to collections the target already has. No DOM here, so it can be tested. */

export interface PlannedCopy {
  target: string
  type: CopyEntryType
  /** Source documents (-1 = unknown). */
  count: number
  conflict: CopyConflict
}

export interface Impact {
  target: string
  conflict: CopyConflict
  info: CopyTargetInfo
  text: string
}

const fmt = (n: number): string => n.toLocaleString()
const docs = (n: number): string => (n < 0 ? 'an unknown number of documents' : `${fmt(n)} ${n === 1 ? 'document' : 'documents'}`)

/** What exists on the target, by collection name. */
export const targetInfos = (check: Pick<CopyTargetCheck, 'found'> | null | undefined): Map<string, CopyTargetInfo> => new Map(check?.found.map(({ name, ...info }) => [name, info]))

/** What "drop", "empty" and "replace" do to the target, collection by collection, with document counts. */
export function impactOf(rows: PlannedCopy[], found: ReadonlyMap<string, CopyTargetInfo>, documents = true): Impact[] {
  const out: Impact[] = []
  for (const { target, type, count, conflict } of rows) {
    const info = found.get(target)
    if (!info) continue
    const add = (text: string): void => void out.push({ target, conflict, info, text })
    if (conflict === 'drop') {
      const shard = info.shardKey ? (info.shardKey === '?' ? '; it is sharded, but its shard key cannot be read' : `; it is sharded again by ${info.shardKey}`) : ''
      add(info.type === 'view' ? 'the view is replaced' : `${docs(info.count)} deleted with the collection${shard}`)
    } else if (type === 'view') {
      if (conflict === 'replace' && info.type === 'view') add('the view is replaced')
    } else if (conflict === 'empty') add(`${docs(info.count)} deleted; indexes and options stay`)
    else if (conflict === 'replace' && documents) {
      if (info.type === 'timeseries') add('time series: every measurement is added again, nothing is overwritten')
      else if (info.count !== 0 && count !== 0) add(count < 0 || info.count < 0 ? `documents with the same _id overwritten, of ${docs(info.count)}` : `up to ${fmt(Math.min(count, info.count))} of ${docs(info.count)} overwritten`)
    }
  }
  return out
}

/** Target documents that are gone afterwards; null when a count is unknown. */
export function documentsLost(impact: Impact[]): number | null {
  const lost = impact.filter((i) => isDestructive(i.conflict))
  return lost.some((i) => i.info.count < 0) ? null : lost.reduce((n, i) => n + i.info.count, 0)
}

/** Why this policy cannot work for a target that exists; null when it can. */
export function conflictProblem(row: PlannedCopy, info: CopyTargetInfo | undefined, documents = true): string | null {
  if (!info) return null
  if (row.type !== 'view' && info.type === 'view' && row.conflict !== 'drop' && row.conflict !== 'abort') return `"${row.target}" is a view and cannot receive documents. Choose another target name.`
  if (row.type !== 'view' && row.conflict === 'empty' && !documents) return `"${COPY_CONFLICT_LABELS.empty}" would only delete documents. Turn on "Documents".`
  if (row.conflict === 'drop' && info.shardKey === '?') return `"${row.target}" is sharded, but its shard key cannot be read, so it could not be created again. Choose "${COPY_CONFLICT_LABELS.empty}".`
  return null
}

/** First free name among `base`, `base_copy`, `base_copy2`… */
export function freeName(base: string, taken: Set<string>, forceCopy: boolean, existing: Set<string> = taken): string {
  if (!forceCopy && !taken.has(base)) return base
  // GridFS collections keep their bucket pairing: fs.files → fs_copy.files.
  const gfs = /^(.+)\.(files|chunks)$/.exec(base)
  const name = (n: string): string => (gfs ? `${gfs[1]}_copy${n}.${gfs[2]}` : `${base}_copy${n}`)
  const free = (n: string): boolean => !taken.has(name(n)) && (!gfs || !existing.has(`${gfs[1]}_copy${n}.${gfs[2] === 'files' ? 'chunks' : 'files'}`))
  if (free('')) return name('')
  for (let i = 2; ; i++) if (free(String(i))) return name(String(i))
}

export function dbNameProblem(db: string): string | null {
  if (!db) return 'Enter a target database name.'
  return /[/\\. "$*<>:|?]/.test(db) ? 'The database name contains invalid characters.' : null
}

export function collNameProblem(name: string): string | null {
  if (!name) return 'Enter a target collection name.'
  return name.includes('$') || name.startsWith('system.') ? `"${name}" is not a valid collection name.` : null
}

/** A whole number within limits, from what was typed; null while it is not one. */
export function wholeNumber(text: string, max: number): number | null {
  const n = Number(text)
  return text.trim() && Number.isInteger(n) && n >= 1 && n <= max ? n : null
}
