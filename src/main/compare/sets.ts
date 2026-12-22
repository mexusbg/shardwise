import { randomUUID } from 'crypto'
import type { ComparePairRow, CompareRequest, CompareSetRequest, CompareSetSummary, CompareSummary, SyncOptions, SyncRequest, SyncResult } from '@shared/compareApi'
import { deploymentRelation } from '../copy/sameDeployment'
import type { Relation } from '../copy/sameDeployment'
import { Job, plural } from '../sql/job'
import type { CompareConnections, CompareState, Side } from './state'
import { compareStructure } from './structure'
import { checkCounts, emptyResult, resultText } from './sync'

/** Several pairs of collections, or a database against another: one comparison after the other in one job. */

interface CompareSet {
  title: string
  req: CompareSetRequest
  rows: ComparePairRow[]
  state: CompareSetSummary['state']
  error?: string
  disposed?: boolean
}

interface Hooks {
  open(req: CompareRequest, setId: string): CompareState
  compare(job: Job, st: CompareState, relation: Relation): Promise<string>
  dispose(jobId: string): void
  sync(job: Job, st: CompareState, req: SyncRequest, result: SyncResult): Promise<string>
}

interface Found {
  type: string
}

/** Finished sets kept. */
const MAX_SETS = 5

/** Part of a job with its own progress; log lines and cancelling go through the whole job. */
async function part<R>(job: Job, name: string, run: (child: Job) => Promise<R>): Promise<R> {
  const child = new Job(randomUUID(), name, (p) => p.message && job.update({ message: `${name}: ${p.message}` }))
  child.addLog = (line) => job.addLog(`${name}: ${line}`)
  const abort = (): void => child.ctrl.abort()
  job.signal.addEventListener('abort', abort, { once: true })
  try {
    job.check()
    return await run(child)
  } finally {
    job.signal.removeEventListener('abort', abort)
    child.finish('done')
  }
}

const pairName = (p: { source: string | null; target: string | null }): string => (p.source === p.target ? String(p.source) : `${p.source} ⇄ ${p.target}`)

export class SetRunner {
  private sets = new Map<string, CompareSet>()

  constructor(
    private mgr: CompareConnections,
    private hooks: Hooks
  ) {}

  open(req: CompareSetRequest): CompareSet {
    this.mgr.get(req.source.connId)
    this.mgr.get(req.target.connId)
    if (!req.source.db || !req.target.db) throw new Error('Choose a source and a target database')
    if (!req.pairs && req.source.connId === req.target.connId && req.source.db === req.target.db) throw new Error('Source and target are the same database')
    if (req.pairs) {
      if (!req.pairs.length) throw new Error('Choose at least one pair of collections')
      for (const side of ['source', 'target'] as const) {
        const names = req.pairs.map((p) => p[side])
        if (names.some((n) => !n)) throw new Error('Choose a source and a target collection for every pair')
        const twice = names.find((n, i) => names.indexOf(n) !== i)
        if (twice) throw new Error(`The ${side} collection "${twice}" is in more than one pair`)
      }
    }
    const rows: ComparePairRow[] = (req.pairs ?? []).map((p) => ({ ...p, state: 'waiting' }))
    return { title: `Compare ${req.source.db} ⇄ ${req.target.db}`, req, rows, state: 'running' }
  }

  keep(id: string, set: CompareSet): void {
    this.sets.set(id, set)
    for (const [old, s] of [...this.sets].slice(0, Math.max(0, this.sets.size - MAX_SETS))) if (s.state !== 'running') this.dispose(old)
  }

  dispose(id: string): boolean {
    const set = this.sets.get(id)
    if (!set) return false
    set.disposed = true
    this.sets.delete(id)
    for (const r of set.rows) if (r.jobId) this.hooks.dispose(r.jobId)
    return true
  }

  private get(id: string): CompareSet {
    const s = this.sets.get(id)
    if (!s) throw new Error('This comparison is no longer available; run it again')
    return s
  }

  summary(id: string, of: (jobId: string) => CompareSummary): CompareSetSummary {
    const s = this.get(id)
    return { jobId: id, state: s.state, request: s.req, rows: s.rows.map((r) => (r.jobId ? { ...r, counts: of(r.jobId) } : { ...r })), ...(s.error !== undefined && { error: s.error }) }
  }

  private async collections(side: { connId: string; db: string }): Promise<Map<string, Found>> {
    const list = await this.mgr.get(side.connId).db(side.db).listCollections({}, { nameOnly: true, authorizedCollections: true }).toArray()
    return new Map(list.filter((c) => !c.name.startsWith('system.')).map((c) => [c.name, { type: c.type ?? 'collection' }]))
  }

  private async plan(set: CompareSet): Promise<void> {
    const { req } = set
    const [a, b] = await Promise.all([this.collections(req.source), this.collections(req.target)])
    if (!req.pairs && !a.size) throw new Error(`The source database ${req.source.db} has no collections`)
    if (!req.pairs && !b.size) throw new Error(`The target database ${req.target.db} has no collections`)
    const pairs: { source: string | null; target: string | null }[] =
      req.pairs ?? [...new Set([...a.keys(), ...b.keys()])].sort((x, y) => x.localeCompare(y, 'en')).map((n) => ({ source: a.has(n) ? n : null, target: b.has(n) ? n : null }))
    set.rows = await Promise.all(
      pairs.map(async (p): Promise<ComparePairRow> => {
        const [x, y] = [p.source === null ? undefined : a.get(p.source), p.target === null ? undefined : b.get(p.target)]
        const kinds = [x, y].flatMap((f) => (f && f.type !== 'collection' ? f.type : []))
        if (!x && !y) return { ...p, state: 'error', error: 'Neither side has this collection' }
        if (kinds.length) return { ...p, state: 'skipped', note: kinds[0] === 'view' ? 'Views are not compared here; compare them one by one' : 'Time series collections are not compared' }
        if (x && y) return { ...p, state: 'waiting' }
        const which: Side = x ? 'source' : 'target'
        const documents = await this.mgr
          .get(req[which].connId)
          .db(req[which].db)
          .collection(p[which]!)
          .estimatedDocumentCount()
          .catch(() => undefined)
        return { source: x ? p.source : null, target: y ? p.target : null, state: which, documents, ...(req.pairs && { note: `${which === 'source' ? p.target : p.source} does not exist in the ${which === 'source' ? 'target' : 'source'}` }) }
      })
    )
  }

  async run(job: Job, set: CompareSet): Promise<string> {
    try {
      const text = await this.compareAll(job, set)
      set.state = 'done'
      return text
    } catch (e) {
      set.state = job.signal.aborted ? 'cancelled' : 'error'
      if (set.state === 'error') set.error = (e as Error)?.message || String(e)
      for (const r of set.rows) if (r.state === 'waiting' || r.state === 'running') r.state = 'cancelled'
      throw e
    }
  }

  private async compareAll(job: Job, set: CompareSet): Promise<string> {
    const { req } = set
    job.update({ message: 'Reading the lists of collections…' })
    const [, relation] = await Promise.all([this.plan(set), req.source.connId === req.target.connId ? 'same' : deploymentRelation(this.mgr.get(req.source.connId), this.mgr.get(req.target.connId))])
    job.check()
    const todo = set.rows.filter((r) => r.state === 'waiting')
    let done = 0
    let failed = 0
    let differ = 0
    let lost = 0
    for (const row of todo) {
      job.check()
      job.update({ total: todo.length, done })
      const name = pairName(row)
      row.state = 'running'
      try {
        const st = this.hooks.open({ ...req.base, source: { ...req.source, coll: row.source!, filter: {} }, target: { ...req.target, coll: row.target!, filter: {} } }, job.id)
        row.jobId = st.summary.jobId
        if (set.disposed) this.hooks.dispose(row.jobId)
        await part(job, name, (child) => this.hooks.compare(child, st, relation as Relation))
        const s = st.summary
        if (s.different || s.onlySource || s.onlyTarget || s.unpaired) differ++
        if (s.notFound) lost++
        const structure = await compareStructure(st)
        row.indexes = structure.indexes.length
        row.options = structure.options.length
        if (structure.notes.length) row.note = structure.notes.join('. ')
        row.state = 'done'
      } catch (e) {
        job.check()
        row.state = 'error'
        row.error = (e as Error)?.message || String(e)
        failed++
        job.addLog(`${name}: ${row.error}`)
      }
      done++
    }
    job.update({ total: todo.length, done })
    job.problems = set.rows.filter((r) => r.state === 'error').length
    const alone = set.rows.filter((r) => r.state === 'source' || r.state === 'target').length
    const skipped = set.rows.filter((r) => r.state === 'skipped').length
    const text = [
      `${plural(todo.length - failed, 'pair')} compared, ${differ} with differences`,
      ...(alone ? [`${plural(alone, 'collection')} on one side only`] : []),
      ...(lost ? [`${lost} where a field to compare was not found`] : []),
      ...(skipped ? [`${skipped} skipped`] : []),
      ...(job.problems ? [`${job.problems} failed`] : [])
    ].join(', ')
    job.addLog(text)
    return text
  }

  syncTitle(id: string, direction: SyncOptions['direction'], pairs: number): string {
    const { source, target } = this.get(id).req
    const [from, into] = direction === 'sourceToTarget' ? [source, target] : [target, source]
    return `Sync ${from.db} → ${into.db} (${plural(pairs, 'collection')})`
  }

  async sync(job: Job, parts: { st: CompareState; req: SyncRequest }[], o: SyncOptions, total: SyncResult): Promise<string> {
    // Everything must be as confirmed before the first pair is written.
    for (const p of parts) {
      job.check()
      await checkCounts(p.st, p.req)
    }
    const failed: string[] = []
    let done = 0
    for (const { st, req } of parts) {
      job.check()
      job.update({ total: parts.length, done })
      const name = pairName({ source: st.request.source.coll, target: st.request.target.coll })
      const result = emptyResult()
      try {
        await part(job, name, (child) => this.hooks.sync(child, st, req, result))
      } catch (e) {
        job.check()
        const message = (e as Error)?.message || String(e)
        failed.push(`${name}: ${message}`)
        job.addLog(`${name}: ${message}`)
      } finally {
        for (const k of ['inserted', 'deleted', 'overwritten', 'changed', 'refused'] as const) total[k] += result[k]
        total.problems.push(...result.problems.slice(0, Math.max(0, 1000 - total.problems.length)))
        job.problems = total.changed + total.refused
      }
      done++
    }
    job.update({ total: parts.length, done })
    const text = resultText(o, total)
    if (failed.length) throw new Error(`${failed.length} of ${plural(parts.length, 'collection')} failed. ${failed[0]}${failed.length > 1 ? ' (see the log for the others)' : ''} — in total ${text}`)
    return `Synced ${plural(parts.length, 'collection')}: ${text}`
  }
}
