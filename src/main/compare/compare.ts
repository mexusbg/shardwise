import { randomUUID } from 'crypto'
import { setImmediate as macrotask } from 'timers/promises'
import type { Document } from 'mongodb'
import type { JobProgress } from '@shared/api'
import type {
  ApplyRequest,
  CompareApi,
  CompareCategory,
  CompareCounts,
  CompareDetails,
  CompareEntry,
  CompareExportRequest,
  CompareListFilter,
  CompareRequest,
  CompareResultPage,
  CompareSetRequest,
  CompareSetSummary,
  CompareStructure,
  CompareSummary,
  SetSyncRequest,
  SyncPlan,
  SyncRequest,
  SyncResult
} from '@shared/compareApi'
import type { ChangeRecorders } from '../changes/recorder'
import { JobRunner } from '../copy/jobRunner'
import { deploymentRelation } from '../copy/sameDeployment'
import type { Relation } from '../copy/sameDeployment'
import { AbortError, fmt, Job, plural } from '../sql/job'
import { applyFields, details, refresh } from './details'
import { exportDifferences } from './export'
import { hasText, OwnOrder } from './ownOrder'
import { findBoth, stillThere } from './present'
import { compareKeys, compareVal, keysText, NULL } from './raw'
import type { Val } from './raw'
import { fromCursor, SortedSide, WAIT } from './reader'
import type { Group, Source } from './reader'
import { existingKeys, hash, idOf, rawFind, valKey } from './server'
import { SetRunner } from './sets'
import { assertDataStays } from '../sensitive'
import type { ConnectionConfig } from '@shared/connection'
import { CompareState, IDENTICAL_CAP, keyFields } from './state'
import type { CompareConnections, Side } from './state'
import { SpillPool } from './store'
import type { Rec } from './store'
import { compareStructure } from './structure'
import { assertConfirmed, emptyResult, planSync, resultText, runSync } from './sync'
import { documentKey } from './walk'

export { IDENTICAL_CAP } from './state'
export type { CompareConnections } from './state'

/** Finished comparisons kept (pairs of a set count as one). */
const MAX_RESULTS = 20
/** Work without giving other tasks of the process a turn. */
const SLICE_MS = 20
const LOOKUPS = 500

export const progressText = (s: CompareCounts): string =>
  `${plural(s.sourceCount + s.targetCount, 'document')} compared — ${fmt(s.different)} different, ${fmt(s.onlySource)} only in source, ${fmt(s.onlyTarget)} only in target, ${fmt(s.identical)} identical${s.unpaired ? `, ${plural(s.unpaired, 'group')} not paired` : ''}`

const isEmpty = (f: object): boolean => Object.keys(f).length === 0

/** Paths of the match fields and of everything they lie in: a list at any of them gives a document several key values. */
const listPaths = (fields: string[]): string[] => [...new Set(fields.flatMap((f) => f.split('.').map((_, i, a) => a.slice(0, i + 1).join('.'))))]

export class Comparisons {
  private results = new Map<string, CompareState>()
  private runner: JobRunner
  private sets: SetRunner
  private syncResults = new Map<string, SyncResult>()
  private pool: SpillPool

  constructor(
    private mgr: CompareConnections,
    emit: (p: JobProgress) => void,
    private recorders?: ChangeRecorders,
    memoryLimit?: number
  ) {
    this.pool = new SpillPool(memoryLimit)
    this.runner = new JobRunner(emit)
    this.sets = new SetRunner(mgr, {
      open: (r, setId) => this.open(r, setId),
      compare: (job, st, relation) => st.using(() => this.finishCompare(st, this.runCompare(job, st, relation), job)),
      dispose: (id) => this.drop(id),
      sync: (job, st, r, result) => this.runSyncOf(job, st, r, result)
    })
  }

  /** Cancels a comparison, a sync or an export; ids of other jobs are ignored. */
  cancel(jobId: string): void {
    this.runner.cancel(jobId)
  }

  /** At the end of the process: stops everything and removes the temporary files. */
  cancelAll(): void {
    this.runner.cancelAll()
    this.pool.removeAll()
  }

  /** Stops the comparison if it still runs. A sync or an export that uses it has its own job and goes on. */
  dispose(jobId: string): void {
    this.cancel(jobId)
    if (!this.sets.dispose(jobId)) this.drop(jobId)
  }

  private drop(jobId: string): void {
    const st = this.results.get(jobId)
    this.results.delete(jobId)
    st?.dispose()
  }

  private state(jobId: string): CompareState {
    const s = this.results.get(jobId)
    if (!s) throw new Error('This comparison is no longer available; run it again')
    return s
  }

  private evict(): void {
    const own = [...this.results].filter(([, s]) => !s.setId)
    for (const [id, s] of own.slice(0, Math.max(0, own.length - MAX_RESULTS))) if (s.summary.state !== 'running' && !s.busy) this.drop(id)
  }

  // -------------------------------------------------------------------------
  // Compare
  // -------------------------------------------------------------------------

  private open(req: CompareRequest, setId?: string): CompareState {
    const r: CompareRequest = { ...req, key: keyFields(req)[0], sample: Math.max(0, Math.floor(req.sample || 0)) }
    this.mgr.get(r.source.connId)
    this.mgr.get(r.target.connId)
    if (!r.source.coll || !r.target.coll) throw new Error('Choose a source and a target collection')
    const same = r.source.connId === r.target.connId && r.source.db === r.target.db && r.source.coll === r.target.coll
    if (same && JSON.stringify(r.source.filter) === JSON.stringify(r.target.filter)) throw new Error('Source and target are the same collection')
    const st = new CompareState(
      {
        jobId: '',
        state: 'running',
        request: r,
        startedAt: new Date(),
        ms: 0,
        sourceCount: 0,
        targetCount: 0,
        onlySource: 0,
        onlyTarget: 0,
        different: 0,
        identical: 0,
        unpaired: 0,
        identicalCap: IDENTICAL_CAP,
        sampled: false,
        stale: false,
        settled: { onlySource: 0, onlyTarget: 0, different: 0 },
        outsideFilter: { onlySource: 0, onlyTarget: 0 },
        idOnly: 0,
        orderOnly: 0,
        changedFields: [],
        sameCollection: same
      },
      this.mgr,
      this.pool
    )
    if (setId) {
      st.setId = setId
      st.summary.jobId = randomUUID()
      this.results.set(st.summary.jobId, st)
    }
    return st
  }

  start(req: CompareRequest): string {
    const st = this.open(req)
    const r = st.request
    const id = this.runner.run(`Compare ${r.source.db}.${r.source.coll} ⇄ ${r.target.db}.${r.target.coll}`, (job) => st.using(() => this.finishCompare(st, this.runCompare(job, st), job)))
    st.summary.jobId = id
    this.results.set(id, st)
    this.evict()
    return id
  }

  private async finishCompare(st: CompareState, run: Promise<string>, job?: Job): Promise<string> {
    const s = st.summary
    try {
      const text = await run
      s.state = 'done'
      return text
    } catch (e) {
      s.state = job?.signal.aborted || (e as Error)?.name === 'AbortError' ? 'cancelled' : 'error'
      if (s.state === 'error') s.error = (e as Error)?.message || String(e)
      throw e
    } finally {
      s.ms = Date.now() - st.started
      s.changedFields = st.changedFields()
    }
  }

  private async count(st: CompareState, which: Side): Promise<number> {
    const c = st.collection(which)
    const f = st.side(which).filter
    return isEmpty(f) ? c.estimatedDocumentCount() : c.countDocuments(f as Document)
  }

  /** Is this one collection, reached through two connections? */
  private async isSame(st: CompareState, known?: Relation): Promise<boolean> {
    const { source: s, target: t } = st.request
    if (s.db !== t.db || s.coll !== t.coll) return false
    if (s.connId === t.connId) return true
    const relation = known ?? (await deploymentRelation(this.mgr.get(s.connId), this.mgr.get(t.connId)))
    if (relation !== 'unknown') return relation === 'same'
    const [a, b] = [st.present?.source, st.present?.target]
    return !!a && !!b && a !== 'unknown' && b !== 'unknown' && !!a.uuid && a.uuid === b.uuid
  }

  private async runCompare(job: Job, st: CompareState, relation?: Relation): Promise<string> {
    const sum = st.summary
    const { sample } = st.request
    await findBoth(st)
    job.check()
    const [sc, tc, same] = await Promise.all([this.count(st, 'source').catch(() => 0), this.count(st, 'target').catch(() => 0), this.isSame(st, relation)])
    job.check()
    sum.sameCollection = same
    sum.total = sample ? Math.min(sample, sc) * 2 : sc + tc
    job.update({ total: sum.total, done: 0, message: 'Comparing…' })
    const how: Attempt = { noLists: false, disk: true }
    for (;;) {
      try {
        await this.join(job, st, how)
        break
      } catch (e) {
        const why = String((e as Error)?.message)
        // One document with lists in two match fields makes the server refuse to sort the collection.
        if (!how.noLists && /parallel arrays/i.test(why)) how.noLists = true
        // Servers before 4.4 do not know the option.
        else if (how.disk && /allowDiskUse/.test(why)) how.disk = false
        else throw e
      }
    }
    // Dropped before the first document was read, a collection looks empty.
    await stillThere(st)
    const scanned = sum.sourceCount + sum.targetCount
    sum.total = scanned
    job.update({ done: scanned, total: scanned })
    const missing = scanned ? st.unseen.map((f) => f.path) : []
    const none = missing.length > 0 && missing.length === st.chosenFields
    if (missing.length) sum.notFound = missing
    if (none) {
      sum.notCompared = sum.identical
      sum.identical = 0
    }
    const names = missing.join(', ')
    const lost = none ? `. Nothing was compared: no document has the ${missing.length > 1 ? 'fields' : 'field'} ${names}` : missing.length ? `. Not found in any document: ${names}` : ''
    const text = `${progressText(sum)}${sum.sampled ? ` (sample of the first ${plural(sample, 'source document')})` : ''}${lost}`
    job.addLog(text)
    if (same) job.addLog('Source and target are the same collection')
    if (sum.unpaired) job.addLog(`${plural(sum.unpaired, 'group')} not paired: the match fields do not tell their documents apart, or hold a list`)
    return text
  }

  private sorted(st: CompareState, which: Side, { noLists, disk }: Attempt, limit: number, onOdd: ConstructorParameters<typeof SortedSide>[5]): SortedSide {
    const fields = st.fields[which]
    const of = (source: Source): SortedSide => new SortedSide(source, which, fields, st.segs(which), Math.max(0, limit - 1), onOdd)
    let filter: Document = st.side(which).filter
    // (A view accepts no other collation than its own.)
    const own = st.collated(which) && (hasText(filter) || (st.present![which] as { type: string }).type === 'view')
    if (noLists) filter = { $and: [filter, { $nor: listPaths(fields).map((p) => ({ [p]: { $type: 'array' } })) }] }
    if (own) return of(new OwnOrder(st.collection(which), filter, fields, st.segs(which), limit))
    const cursor = rawFind(st.collection(which), filter, {
      sort: Object.fromEntries(fields.map((f) => [f, 1])),
      collation: { locale: 'simple' },
      allowDiskUse: disk || undefined,
      limit: limit || undefined
    })
    return of(fromCursor(cursor))
  }

  private async join(job: Job, st: CompareState, how: Attempt): Promise<void> {
    const sum = st.summary
    const { sample } = st.request
    const counted = { source: 0, target: 0 }
    const unpaired = (key: Val[], source: number, target: number, reason: Rec['reason'], docs?: { which: Side; doc: Buffer }): void => {
      const base = st.oneSided(docs?.which ?? 'source', docs?.doc ?? EMPTY_DOC, key, true)
      st.add('unpaired', { ...base, key, sourceHash: docs ? base.sourceHash : null, sourceSize: source, targetSize: target, reason })
    }
    const odd =
      (which: Side) =>
      (doc: Buffer, _key: Val[], reason: Rec['reason']): void => {
        counted[which]++
        // Named by its _id: the match values are what is wrong with it.
        let id: Val | null = null
        try {
          id = idOf(doc)
        } catch {
          // Too damaged even for that.
        }
        unpaired([id ?? NULL], which === 'source' ? 1 : 0, which === 'target' ? 1 : 0, reason, id ? { which, doc } : undefined)
      }
    const src = this.sorted(st, 'source', how, sample ? sample + 1 : 0, odd('source'))
    const tgt = this.sorted(st, 'target', how, 0, odd('target'))
    let stop = (): void => {}
    // A sort without an index can take long before the first document: cancelling does not wait for it.
    const stopped = new Promise<never>((_, reject) => {
      stop = () => {
        void src.close()
        void tgt.close()
        reject(new AbortError())
      }
    })
    stopped.catch(() => {})
    job.signal.addEventListener('abort', stop, { once: true })
    const waiting: { cat: 'onlySource' | 'onlyTarget'; rec: Rec }[] = []
    /** One-sided documents: with a filter on the other side, does that side have them all the same? */
    const settleWaiting = async (): Promise<void> => {
      for (const cat of ['onlySource', 'onlyTarget'] as const) {
        const list = waiting.filter((w) => w.cat === cat)
        if (!list.length) continue
        const other: Side = cat === 'onlySource' ? 'target' : 'source'
        const known = await existingKeys(st.collection(other), st.fields[other], list.map((w) => st.key(w.rec)))
        for (const w of list) {
          const there = known.get(keysText(st.key(w.rec)))
          // The rest of a group: the others of the group are there of course.
          w.rec.outsideFilter = w.rec.group ? (there ?? 0) > w.rec.group[other === 'source' ? 0 : 1] : there !== undefined
          st.add(cat, w.rec)
        }
      }
      waiting.length = 0
    }
    const alone = (cat: 'onlySource' | 'onlyTarget', doc: Buffer, key: Val[], group?: [number, number]): void => {
      const which: Side = cat === 'onlySource' ? 'source' : 'target'
      const rec = st.oneSided(which, doc, key, !!group)
      if (group) rec.group = group
      if (isEmpty(st.side(which === 'source' ? 'target' : 'source').filter)) st.add(cat, rec)
      else waiting.push({ cat, rec })
    }
    const pair = (a: Buffer, stored: Buffer, key: Val[], grouped = false): void => {
      if (!st.names.any && a.equals(stored)) return same(a, key)
      const b = st.names.toSource(stored)
      const rec = st.diffRecord(a, b, EMPTY_HASH, stored.length, key)
      if (!rec) return same(a, key)
      rec.targetHash = hash(stored)
      rec.grouped = grouped
      st.add('different', rec)
    }
    const same = (a: Buffer, key: Val[]): void => {
      if (st.lists.identical.count >= IDENTICAL_CAP) sum.identical++
      else st.add('identical', st.oneSided('source', a, key, false))
    }
    const alignGroups = (s: Group | null, t: Group | null): void => {
      const key = (s ?? t)!.key
      const held = (g: Group | null): boolean => !g || (g.docs.length === g.count && !g.cut)
      if (!held(s) || !held(t)) return unpaired(key, s?.count ?? 0, t?.count ?? 0, 'duplicates')
      let a = s?.docs ?? []
      let b = t?.docs ?? []
      // Several documents on one side only: all of them are missing on the other.
      if (!a.length || !b.length) {
        for (const d of a) alone('onlySource', d, key)
        for (const d of b) alone('onlyTarget', d, key)
        return
      }
      // Equal ones first, then those with the same _id; what is left cannot be told apart.
      const match = (idA: (d: Buffer) => string | null, idB: (d: Buffer) => string | null, take: (x: Buffer, y: Buffer) => void): void => {
        const spare = new Map<string, Buffer[]>()
        for (const d of b) {
          const k = idB(d)
          if (k !== null) spare.set(k, [...(spare.get(k) ?? []), d])
        }
        const used = new Set<Buffer>()
        a = a.filter((d) => {
          const k = idA(d)
          const partner = k === null ? undefined : spare.get(k)?.shift()
          if (!partner) return true
          used.add(partner)
          take(d, partner)
          return false
        })
        b = b.filter((d) => !used.has(d))
      }
      match(
        (d) => documentKey(d, st.rules),
        (d) => documentKey(st.names.toSource(d), st.rules),
        (d) => same(d, key)
      )
      const idText = (d: Buffer): string | null => {
        const id = idOf(d)
        return id && valKey(id)
      }
      if (!st.byId) match(idText, idText, (x, y) => pair(x, y, key, true))
      if (!a.length && !b.length) return
      if (st.request.duplicates !== 'byId' || st.byId) return unpaired(key, a.length, b.length, 'duplicates')
      const byId = (p: Buffer, q: Buffer): number => {
        const x = idOf(p)
        const y = idOf(q)
        return x && y ? compareVal(x, y) : 0
      }
      a.sort(byId)
      b.sort(byId)
      const n = Math.min(a.length, b.length)
      for (let i = 0; i < n; i++) pair(a[i], b[i], key, true)
      for (const d of a.slice(n)) alone('onlySource', d, key, [s!.count, t!.count])
      for (const d of b.slice(n)) alone('onlyTarget', d, key, [s!.count, t!.count])
    }

    let slice = performance.now()
    const breathe = async (): Promise<void> => {
      job.check()
      sum.sourceCount = counted.source
      sum.targetCount = counted.target
      job.update({ done: counted.source + counted.target, message: progressText(sum) })
      if (waiting.length >= LOOKUPS) await settleWaiting()
      if (this.pool.crowded) await this.pool.relieve()
      await macrotask()
      slice = performance.now()
    }
    const next = async (side: SortedSide): Promise<Group | null> => {
      for (;;) {
        const g = side.take()
        if (g !== WAIT) return g
        await Promise.race([side.fill(), stopped])
        job.check()
      }
    }

    try {
      // Both sides must have answered before anything is recorded (see the second attempt in runCompare).
      await Promise.race([Promise.all([src.fill(), tgt.fill()]), stopped])
      let s = await next(src)
      let t = await next(tgt)
      for (let n = 0; s || t; n++) {
        if (!s && src.limited) break
        const c = s && t ? compareKeys(s.key, t.key) : s ? -1 : 1
        const left = c <= 0 ? s : null
        const right = c >= 0 ? t : null
        if (left) counted.source += left.count
        if (right) counted.target += right.count
        if (st.unseen.length) {
          for (const d of left?.docs ?? []) st.look('source', d)
          for (const d of right?.docs ?? []) st.look('target', d)
        }
        if (left?.count === 1 && right?.count === 1 && !left.cut) pair(left.docs[0], right.docs[0], left.key)
        else alignGroups(left, right)
        if (left) {
          const g = src.take()
          s = g === WAIT ? await next(src) : g
        }
        if (right) {
          const g = tgt.take()
          t = g === WAIT ? await next(tgt) : g
        }
        if (((n & 31) === 0 && performance.now() - slice > SLICE_MS) || waiting.length >= LOOKUPS) await breathe()
      }
      job.check()
      if (src.limited) sum.sampled = true
      if (how.noLists)
        for (const which of ['source', 'target'] as const) {
          const lists = { $or: listPaths(st.fields[which]).map((p) => ({ [p]: { $type: 'array' } })) }
          for await (const d of rawFind(st.collection(which), { $and: [st.side(which).filter, lists] })) {
            job.check()
            odd(which)(Buffer.from(d), [], 'list')
          }
        }
      await settleWaiting()
    } catch (e) {
      // Closing the cursors is how a running query is stopped; its error is not the reason.
      job.check()
      throw e
    } finally {
      job.signal.removeEventListener('abort', stop)
      await Promise.all([src.close(), tgt.close()])
      for (const l of Object.values(st.lists)) l.seal()
      if (this.pool.crowded) await this.pool.relieve()
      sum.sourceCount = counted.source
      sum.targetCount = counted.target
    }
  }

  summary(jobId: string): CompareSummary {
    const st = this.state(jobId)
    const s = st.summary
    const settled = { onlySource: st.settled.onlySource.size, onlyTarget: st.settled.onlyTarget.size, different: st.settled.different.size }
    return { ...s, settled, outsideFilter: { ...s.outsideFilter }, ms: s.state === 'running' ? Date.now() - st.started : s.ms }
  }

  result(jobId: string, category: CompareCategory, offset: number, limit: number, filter?: CompareListFilter): Promise<CompareResultPage> {
    const st = this.state(jobId)
    return st.using(() => this.page(st, category, offset, limit, filter))
  }

  private async page(st: CompareState, category: CompareCategory, offset: number, limit: number, filter?: CompareListFilter): Promise<CompareResultPage> {
    const list = st.list(category)
    const from = Math.max(0, Math.floor(offset))
    const n = Math.max(1, Math.min(1000, Math.floor(limit)))
    const entries: CompareEntry[] = []
    if (!list.count) return { category, entries, matched: 0, offset: from }
    const add = (portion: { index: number; rec: Rec }[]): void => {
      for (const { index, rec } of portion) if (entries.length < n) entries.push(st.entry(category, index, st.current(category, index, rec)))
    }
    if (!filter || !st.matcher(filter)) {
      if (from < list.count)
        for await (const portion of list.read(from)) {
          add(portion)
          if (entries.length >= n) break
        }
      return { category, entries, matched: list.count, offset: from }
    }
    const hits = await st.hits(category, filter)
    for await (const portion of list.pick(hits.subarray(from, from + n))) add(portion)
    return { category, entries, matched: hits.length, offset: from }
  }

  details(jobId: string, category: CompareCategory, index: number): Promise<CompareDetails> {
    const st = this.state(jobId)
    return st.using(() => details(st, category, index))
  }

  refresh(jobId: string, category: CompareCategory, index: number): Promise<CompareEntry> {
    const st = this.state(jobId)
    return st.using(() => refresh(st, category, index))
  }

  structure(jobId: string): Promise<CompareStructure> {
    return compareStructure(this.state(jobId))
  }

  /** The two collections of a comparison. */
  sides(jobId: string): Pick<CompareRequest, 'source' | 'target'> {
    return this.state(jobId).request
  }

  startExport(req: CompareExportRequest): string {
    const st = this.ready(req.jobId)
    const r = st.request
    return this.runner.run(`Export differences ${r.source.db}.${r.source.coll} ⇄ ${r.target.db}.${r.target.coll}`, (job) => st.using(() => exportDifferences(job, st, req)))
  }

  // -------------------------------------------------------------------------
  // Writing
  // -------------------------------------------------------------------------

  private ready(jobId: string): CompareState {
    const st = this.state(jobId)
    if (st.summary.state !== 'done') throw new Error('The comparison has not finished successfully')
    if (st.busy) throw new Error('A sync of this comparison is already running')
    return st
  }

  private writable(jobId: string, direction: SyncRequest['direction'], what: string): CompareState {
    const st = this.ready(jobId)
    const into = st.side(direction === 'sourceToTarget' ? 'target' : 'source')
    if (st.summary.sameCollection) throw new Error('Source and target are the same collection; there is nothing to sync')
    this.mgr.get(st.request.source.connId)
    this.mgr.get(st.request.target.connId)
    this.mgr.assertWritable?.(into.connId, `${what} ${into.db}.${into.coll}`)
    return st
  }

  async apply(req: ApplyRequest): Promise<CompareEntry> {
    const st = this.writable(req.jobId, req.direction, 'changing documents in')
    st.busy = true
    try {
      return await st.using(() => applyFields(st, req, this.recorders))
    } finally {
      st.busy = false
    }
  }

  /** Dry run: exactly what a sync would write. */
  async plan(req: SyncRequest): Promise<SyncPlan> {
    const st = this.ready(req.compareJobId)
    return st.using(() => planSync(st, req))
  }

  startSync(req: SyncRequest): string {
    if (!req.insertMissing && !req.deleteExtra && req.overwrite === 'none') throw new Error('Choose at least one sync action')
    const st = this.writable(req.compareJobId, req.direction, 'syncing into')
    assertConfirmed(st, req)
    const s2t = req.direction === 'sourceToTarget'
    const [from, into] = [st.side(s2t ? 'source' : 'target'), st.side(s2t ? 'target' : 'source')]
    const result = emptyResult()
    st.busy = true
    const id = this.runner.run(
      `Sync ${from.db}.${from.coll} → ${into.db}.${into.coll}`,
      (job) => st.using(() => this.runSyncOf(job, st, req, result)),
      () => (st.busy = false)
    )
    this.keepResult(id, result)
    return id
  }

  private async runSyncOf(job: Job, st: CompareState, req: SyncRequest, result: SyncResult): Promise<string> {
    const into = st.side(req.direction === 'sourceToTarget' ? 'target' : 'source')
    try {
      await runSync(job, st, req, result, this.recorders)
    } catch (e) {
      if (result.inserted + result.deleted + result.overwritten) job.addLog(`Written before that: ${resultText(req, result)}`)
      throw e
    } finally {
      job.problems = result.refused + result.changed
    }
    const text = `Synced ${into.db}.${into.coll}: ${resultText(req, result)}`
    job.addLog(text)
    return text
  }

  private keepResult(id: string, r: SyncResult): void {
    this.syncResults.set(id, r)
    if (this.syncResults.size > 50) this.syncResults.delete(this.syncResults.keys().next().value!)
  }

  syncResult(jobId: string): SyncResult {
    const r = this.syncResults.get(jobId)
    if (!r) throw new Error('This sync is no longer available')
    return r
  }

  // -------------------------------------------------------------------------
  // Several collections
  // -------------------------------------------------------------------------

  startSet(req: CompareSetRequest): string {
    const set = this.sets.open(req)
    const id = this.runner.run(set.title, (job) => this.sets.run(job, set))
    this.sets.keep(id, set)
    return id
  }

  setSummary(jobId: string): CompareSetSummary {
    return this.sets.summary(jobId, (id) => this.summary(id))
  }

  async setPlan(req: SetSyncRequest): Promise<SyncPlan[]> {
    const { setJobId: _, jobIds, confirmed: _c, ...o } = req
    const out: SyncPlan[] = []
    for (const id of jobIds) out.push(await this.plan({ ...o, compareJobId: id }))
    return out
  }

  startSetSync(req: SetSyncRequest): string {
    const { setJobId, jobIds, confirmed, ...o } = req
    if (!jobIds.length) throw new Error('Choose at least one pair of collections')
    if (!o.insertMissing && !o.deleteExtra && o.overwrite === 'none') throw new Error('Choose at least one sync action')
    if (new Set(jobIds).size < jobIds.length) throw new Error('A pair of collections is named twice')
    const parts = jobIds.map((id, i) => ({ st: this.writable(id, o.direction, 'syncing into'), req: { ...o, compareJobId: id, ...(confirmed && { confirmed: confirmed[i] }) } }))
    if (confirmed && confirmed.length !== jobIds.length) throw new Error('This is not what was confirmed. Nothing was written; look at the sync again')
    for (const p of parts) assertConfirmed(p.st, p.req)
    const states = parts.map((p) => p.st)
    const held = states.map((st) => st.hold())
    for (const st of states) st.busy = true
    const result = emptyResult()
    const id = this.runner.run(
      this.sets.syncTitle(setJobId, o.direction, states.length),
      (job) => this.sets.sync(job, parts, o, result),
      () => {
        states.forEach((st) => (st.busy = false))
        held.forEach((release) => release())
      }
    )
    this.keepResult(id, result)
    return id
  }
}

interface Attempt {
  /** Documents with a list in a match field are read on their own. */
  noLists: boolean
  /** The server may sort on disk. */
  disk: boolean
}

const EMPTY_DOC = Buffer.from([5, 0, 0, 0, 0])
const EMPTY_HASH = Buffer.alloc(20)

type Handlers = { [K in keyof CompareApi]: (...args: Parameters<CompareApi[K]>) => Promise<ReturnType<CompareApi[K]>> | ReturnType<CompareApi[K]> }

/** IPC handlers for the Diff & Sync methods; spread into createApi()'s result. */
export function compareHandlers(c: Comparisons, config: (connId: string) => Pick<ConnectionConfig, 'name' | 'sensitive'>): Handlers {
  /** Sensitive-data mode: documents stay on connections that have it. */
  const stays = (jobId: string, sync: Pick<SyncRequest, 'direction'>): void => assertDataStays({ kind: 'compareSync', request: { compare: c.sides(jobId), sync } }, config)
  return {
    compareStart: (req) => c.start(req),
    compareSummary: (jobId) => c.summary(jobId),
    compareResult: (jobId, category, offset, limit, filter) => c.result(jobId, category, offset, limit, filter),
    compareDetails: (jobId, category, index) => c.details(jobId, category, index),
    compareRefresh: (jobId, category, index) => c.refresh(jobId, category, index),
    compareApply: (req) => {
      stays(req.jobId, req)
      return c.apply(req)
    },
    compareStructure: (jobId) => c.structure(jobId),
    compareExport: (req) => {
      assertDataStays({ kind: 'compareExport', request: c.sides(req.jobId) }, config)
      return c.startExport(req)
    },
    compareSyncPlan: (req) => c.plan(req),
    compareSyncStart: (req) => {
      if (!req.confirmed) throw new Error('Confirm the sync first')
      stays(req.compareJobId, req)
      return c.startSync(req)
    },
    compareSyncResult: (jobId) => c.syncResult(jobId),
    compareSetStart: (req) => c.startSet(req),
    compareSetSummary: (jobId) => c.setSummary(jobId),
    compareSetPlan: (req) => c.setPlan(req),
    compareSetSyncStart: (req) => {
      if (!req.confirmed) throw new Error('Confirm the sync first')
      req.jobIds.forEach((id) => stays(id, req))
      return c.startSetSync(req)
    },
    compareCancel: (jobId) => c.cancel(jobId),
    compareDispose: (jobId) => c.dispose(jobId)
  }
}
