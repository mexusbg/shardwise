import type { Doc, IndexDetail } from './api'

/** Use of the indexes as one server counted it. */
export interface MemberUsage {
  host: string
  /** The member the connection itself uses. */
  connected?: boolean
  state?: 'primary' | 'secondary'
  shard?: string
  /** Why this member could not be read. */
  error?: string
  /** By index name; `since`: when this server began to count (its start, or the index build). */
  usage: Record<string, { ops: number; since?: Date }>
}

export interface IndexUsageReport {
  topology: 'standalone' | 'replicaSet' | 'sharded'
  members: MemberUsage[]
  /** Shard key of the collection; its index must stay. */
  shardKey?: Doc
}

/** Statistics younger than this say nothing about a weekly or a monthly job. */
export const YOUNG_DAYS = 7
const DAY = 86_400_000

export type UsageVerdict =
  /** Used, or used by the server itself. */
  | { kind: 'used'; ops: number; since?: Date }
  /** No use counted, but the index does something else than speeding up queries. */
  | { kind: 'needed'; ops: 0; since?: Date; why: string }
  /** No use counted, and not enough is known to say more. */
  | { kind: 'unsure'; ops: 0; since?: Date; why: string }
  /** No use counted anywhere for at least YOUNG_DAYS. */
  | { kind: 'unused'; ops: 0; since: Date }
  | { kind: 'unknown' }

/** An index that starts with the shard key serves the cluster itself. */
export function servesShardKey(key: Doc, shardKey: Doc | undefined): boolean {
  if (!shardKey) return false
  const want = Object.keys(shardKey)
  const have = Object.keys(key)
  return want.length > 0 && want.every((f, i) => have[i] === f)
}

/** The numbers of all members read; `since` is the latest start, because from then on every member counted. */
export function totalUsage(name: string, report: IndexUsageReport): { ops: number; since?: Date; members: number } | null {
  const read = report.members.filter((m) => !m.error && m.usage[name])
  if (!read.length) return null
  let since: Date | undefined
  for (const m of read) {
    const s = m.usage[name].since
    if (s && (!since || s > since)) since = s
  }
  return { ops: read.reduce((n, m) => n + m.usage[name].ops, 0), since, members: read.length }
}

export function usageVerdict(ix: Pick<IndexDetail, 'name' | 'key' | 'unique' | 'expireAfterSeconds' | 'ops' | 'since' | 'hidden'>, report: IndexUsageReport | null, now = Date.now()): UsageVerdict {
  const all = report && totalUsage(ix.name, report)
  const ops = all?.ops ?? ix.ops
  const since = all?.since ?? ix.since
  if (ops == null) return { kind: 'unknown' }
  if (ops > 0) return { kind: 'used', ops, since }
  const needed = (why: string): UsageVerdict => ({ kind: 'needed', ops: 0, since, why })
  const unsure = (why: string): UsageVerdict => ({ kind: 'unsure', ops: 0, since, why })
  if (ix.name === '_id_') return needed('Every collection needs the _id index.')
  if (ix.unique) return needed('It keeps values unique, which does not count as use.')
  if (ix.expireAfterSeconds != null) return needed('It deletes expired documents, which does not count as use.')
  if (servesShardKey(ix.key, report?.shardKey)) return needed('It serves the shard key.')
  if (!since) return unsure('The server does not say since when it counts.')
  if (now - new Date(since).getTime() < YOUNG_DAYS * DAY) return unsure(`The count is younger than ${YOUNG_DAYS} days. It starts again when the server restarts or the index is built.`)
  if (ix.hidden) return unsure('The index is hidden, so no query can use it.')
  if (!report) return unsure('The other members of the server were not read.')
  const missing = report.members.filter((m) => m.error)
  if (missing.length) return unsure(`Not read: ${missing.map((m) => m.host).join(', ')}. Queries may use the index there.`)
  if (report.topology === 'sharded') return unsure('Only one member of each shard was read. Queries may use the index on the others.')
  return { kind: 'unused', ops: 0, since }
}

/** Where the numbers come from, for the line under the table. */
export function usageSource(report: IndexUsageReport): string {
  const read = report.members.filter((m) => !m.error)
  if (report.topology === 'standalone') return ''
  if (report.topology === 'sharded') return `Use is counted by each server on its own: these are the numbers of one member of each shard (${read.map((m) => m.host).join(', ')}).`
  const hosts = read.map((m) => (m.state ? `${m.host} (${m.state})` : m.host)).join(', ')
  if (report.members.length === 1) return `Use is counted by each member on its own: these are the numbers of ${hosts}.`
  if (read.length === report.members.length) return `Use is the sum of all ${read.length} members: ${hosts}.`
  return `Use is the sum of ${read.length} of ${report.members.length} members: ${hosts || 'none'}.`
}
