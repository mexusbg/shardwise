import { setMaxListeners } from 'events'
import { MongoCursorExhaustedError } from 'mongodb'
import type { Document, Filter, MongoClient } from 'mongodb'
import type { Doc, JobProgress } from '@shared/api'
import type {
  CopyApi,
  CopyConflict,
  CopyIndexesRequest,
  CopyItem,
  CopyOptions,
  CopyPlan,
  CopyPlanEntry,
  CopyRequest,
  CopyResultRequest,
  CopySecurityPlan,
  CopyTargetCheck
} from '@shared/copyApi'
import { COPY_CONFLICT_LABELS, DEFAULT_COLLECTIONS_AT_ONCE, MAX_COLLECTIONS_AT_ONCE } from '@shared/copyApi'
import { connectionHostLabel } from '@shared/connection'
import type { ConnectionConfig } from '@shared/connection'
import { fmt, plural } from '../sql/job'
import type { Job } from '../sql/job'
import { collectionInfo, collectionInfos, creationOptions, isSame, mapReads, orderViews, tryCreate, validDbName, validName, viewPipeline, viewReads } from './collections'
import type { SourceInfo } from './collections'
import { ByteBudget, copyDocuments, newCounts, WRITES_PER_COLLECTION } from './documents'
import type { CopiedCounts, RawCursor } from './documents'
import { brief, isAccessError, reason } from './errors'
import { createIndexSpecs, indexSpecs } from './indexes'
import type { IndexCounts } from './indexes'
import { JobRunner } from './jobRunner'
import { canReadById, checkResultSource, describeResultSource, openResult } from './result'
import { readById, RETRY_PAUSES, SourceLost, SourceRetry, sourceTrouble, stopped } from './resume'
import { deploymentRelation, probeDeployment } from './sameDeployment'
import type { Relation } from './sameDeployment'
import { copySecurity, securityPlan } from './security'
import { isMongos, keyText, readSharding } from './sharding'
import { checkCount, checkIdentity, CollectionFailed, estimate, noteOptionsLeft, prepareTarget } from './target'
import type { PreparedTarget } from './target'

export { creationOptions } from './collections'
export { isAccessError, isDuplicateId } from './errors'

/** What Copies needs from the connection manager (ConnectionManager satisfies it). */
export interface CopyConnections {
  get(connId: string): MongoClient
  /** Refuses read-only targets up front (ConnectionManager); their guarded client refuses the writes anyway. */
  assertWritable?(connId: string, action?: string): void
  /** The connection's settings, for naming it in the log (ConnectionManager). */
  config?(connId: string): ConnectionConfig
}

type Side = CopyRequest['source']

const ns = (db: string, coll: string): string => `${db}.${coll}`
const indexesWord = (n: number): string => `${fmt(n)} ${n === 1 ? 'index' : 'indexes'}`

/** "850 ms", "12.3 s", "4 min 05 s". */
export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  const s = Math.round(ms / 1000)
  return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`
}

const isEmptyFilter = (f?: Doc): boolean => !f || Object.keys(f).length === 0
const handled = (c: CopiedCounts): number => c.inserted + c.replaced + c.skipped + c.failed

/** "1,000 inserted, 2 duplicates skipped". */
function countsText(r: CopiedCounts): string {
  const parts = [`${fmt(r.inserted)} inserted`]
  if (r.replaced) parts.push(`${fmt(r.replaced)} replaced`)
  if (r.skipped) parts.push(`${fmt(r.skipped)} duplicates skipped`)
  if (r.failed) parts.push(`${fmt(r.failed)} failed`)
  return parts.join(', ')
}

/** The counts with time and speed, for the log. */
function resultText(r: CopiedCounts, ms: number): string {
  const n = r.inserted + r.replaced
  return `${countsText(r)} in ${duration(ms)}${n && ms >= 1000 ? `, ${fmt(Math.round((n * 1000) / ms))}/s` : ''}`
}

/**
 * Runs `work` for each item, a few at a time. The first error stops the others (through `stop`) and is thrown once
 * all have come to rest.
 */
async function inParallel<T>(items: T[], atOnce: number, stop: AbortController, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items]
  let failed: { error: unknown } | null = null
  const worker = async (): Promise<void> => {
    while (queue.length && !stop.signal.aborted) {
      try {
        await work(queue.shift()!)
      } catch (error) {
        failed ??= { error }
        stop.abort(error)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, worker))
  if (failed) throw (failed as { error: unknown }).error
}

const IN_ORDER = 'A capped collection keeps its documents in the order they were written, so it cannot be read on from the middle'

/** Why a copy cannot go on with a second read of its source, or null when it can. `source`: a reason on that side. */
function noSecondRead(mode: 'insert' | 'upsert' | 'newIds', t: PreparedTarget, source: string | null): string | null {
  if (mode === 'newIds') return 'The copied documents have new _ids, so going on would add them again'
  if (t.type === 'timeseries') return 'A time series collection has no unique _id, so going on would add measurements again'
  return source ?? (t.capped ? IN_ORDER : null)
}

/** What was lost, what the target holds now and what to do about it. */
function lostText(e: SourceLost, label: string, t: PreparedTarget, conflict: CopyConflict, c: CopiedCounts, never: string | null): string {
  const n = c.inserted + c.replaced
  if (!handled(c)) return `${e.message}. Nothing was copied into ${label} yet. Copy again when the source can be reached`
  const added = c.replaced ? `${fmt(c.inserted)} documents were added to ${label} and ${fmt(c.replaced)} replaced` : `${plural(n, 'document')} ${n === 1 ? 'was' : 'were'} added to ${label}`
  const state = t.fresh || t.emptied ? `${label} is incomplete: it holds the ${plural(n, 'document')} copied so far` : n ? `The copy is incomplete: ${added}` : `Nothing was added to ${label}`
  const twice = !t.fresh && !t.emptied && (conflict === 'newIds' || t.type === 'timeseries')
  const next = !never
    ? `Copy again with "${COPY_CONFLICT_LABELS[conflict === 'replace' && !t.fresh ? 'replace' : 'merge']}" to add the rest`
    : t.fresh || t.emptied
      ? `Copy again with "${COPY_CONFLICT_LABELS[t.emptied ? 'empty' : 'drop']}"`
      : twice && n
        ? `Delete the added documents before you copy again, or they will be there twice`
        : 'Copy again to add the rest'
  return `${e.message}. ${state}. ${never ? `${never}. ` : ''}${next}`
}

export class Copies {
  private runner: JobRunner

  constructor(
    private mgr: CopyConnections,
    emit: (p: JobProgress) => void,
    /** Pauses before a lost source is read again (ms). */
    private pauses: readonly number[] = RETRY_PAUSES
  ) {
    this.runner = new JobRunner(emit)
  }

  cancel(jobId: string): void {
    this.runner.cancel(jobId)
  }

  cancelAll(): void {
    this.runner.cancelAll()
  }

  async plan(req: CopyRequest): Promise<CopyPlan> {
    const src = this.mgr.get(req.source.connId)
    const tgt = this.mgr.get(req.target.connId)
    const dbErr = validDbName(req.target.db)
    if (dbErr) throw new Error(dbErr)
    const [srcInfos, tgtInfos] = await Promise.all([collectionInfos(src.db(req.source.db)), collectionInfos(tgt.db(req.target.db), 'target')])
    const system = (n: string): boolean => n.startsWith('system.')
    const items: CopyItem[] = req.items ?? [...srcInfos.keys()].filter((n) => !system(n)).sort((a, b) => a.localeCompare(b)).map((n) => ({ source: n, target: n }))
    const missing: string[] = []
    const entries: CopyPlanEntry[] = []
    for (const it of items) {
      const info = srcInfos.get(it.source)
      if (!info) {
        missing.push(it.source)
        continue
      }
      let count = 0
      if (info.type !== 'view') {
        count = await src
          .db(req.source.db)
          .collection(it.source)
          .estimatedDocumentCount({ maxTimeMS: 5000 })
          .catch(() => -1)
      }
      entries.push({
        source: it.source,
        target: it.target,
        type: info.type,
        exists: tgtInfos.has(it.target),
        targetType: tgtInfos.get(it.target)?.type,
        count,
        viewOn: typeof info.options.viewOn === 'string' ? info.options.viewOn : undefined
      })
    }
    const colls = entries.filter((e) => e.type !== 'view')
    const views = orderViews(entries.filter((e) => e.type === 'view'), (name) => viewReads(srcInfos.get(name)!.options))
    // Views and time series collections bring their own system collections; the copy creates those anew.
    const systemCollections = [...srcInfos.keys()].filter((n) => system(n) && n !== 'system.views' && !n.startsWith('system.buckets.')).sort()
    return { entries: [...colls, ...views], targetDbExists: tgtInfos.size > 0, missing, systemCollections }
  }

  /** What the target database holds; the dialog waits for it before it lets anything start. */
  async checkTarget(source: Side, target: Side, names: string[]): Promise<CopyTargetCheck> {
    const dbErr = validDbName(target.db)
    if (dbErr) throw new Error(dbErr)
    const tgt = this.mgr.get(target.connId)
    const tdb = tgt.db(target.db)
    const [infos, sharded, sameServer] = await Promise.all([collectionInfos(tdb, 'target'), isMongos(tgt), this.relation(source, target)])
    const found: CopyTargetCheck['found'] = []
    for (const name of new Set(names)) {
      const info = infos.get(name)
      if (!info) continue
      const view = info.type === 'view'
      const count = view
        ? 0
        : await tdb
            .collection(name)
            .estimatedDocumentCount({ maxTimeMS: 5000 })
            .catch(() => -1)
      const s = sharded && !view ? await readSharding(tgt, target.db, name, info.options) : null
      found.push({ name, type: info.type, count, ...(s ? { shardKey: s === 'unreadable' ? '?' : keyText(s.key) } : {}) })
    }
    return { names: [...infos.keys()].filter((n) => !n.startsWith('system.')), found, sameServer }
  }

  /** "Production (db1:27017), database shop" for the log. */
  private where({ connId, db }: Side): string {
    const c = this.mgr.config?.(connId)
    return c ? `${c.name} (${connectionHostLabel(c)}), database ${db}` : `database ${db}`
  }

  /** "Production (db1:27017)". */
  private server(connId: string): string {
    const c = this.mgr.config?.(connId)
    return c ? `${c.name} (${connectionHostLabel(c)})` : 'connection'
  }

  /** Runs a job with a time-stamped log whose last line says how it ended. */
  private run(title: string, body: (job: Job, stop: AbortController) => Promise<string>): string {
    const started = Date.now()
    return this.runner.run(title, async (job) => {
      job.timestamps = true
      // Stops reading and writing everywhere: the job was cancelled, or one collection met an error that ends it.
      const stop = new AbortController()
      setMaxListeners(100, stop.signal)
      const onAbort = (): void => stop.abort()
      job.signal.addEventListener('abort', onAbort, { once: true })
      try {
        const text = await body(job, stop)
        job.check()
        job.addLog(`Done in ${duration(Date.now() - started)}: ${text}`)
        return text
      } catch (err) {
        // Reads that are not repeated, e.g. of the target.
        const cursorLost = sourceTrouble(err) === 'ended' || err instanceof MongoCursorExhaustedError
        const e = cursorLost && !job.signal.aborted ? new Error('A connection was lost while reading. Copy again') : err
        const after = duration(Date.now() - started)
        job.addLog(job.signal.aborted || (e as Error)?.name === 'AbortError' ? `Cancelled after ${after}` : `Stopped after ${after}: ${(e as Error)?.message ?? String(e)}`)
        throw e
      } finally {
        job.signal.removeEventListener('abort', onAbort)
      }
    })
  }

  async start(req: CopyRequest): Promise<string> {
    this.mgr.assertWritable?.(req.target.connId, `pasting into ${req.target.db}`)
    const o = normalizeOptions(req.options)
    const plan = await this.plan(req)
    if (plan.missing.length) throw new Error(`Not found in ${req.source.db}: ${plan.missing.join(', ')}`)
    const items = new Map((req.items ?? []).map((i) => [i.source, i]))
    const conflictOf = (e: CopyPlanEntry): CopyConflict => items.get(e.source)?.conflict ?? o.conflict
    const filterOf = (e: CopyPlanEntry): Doc | undefined => items.get(e.source)?.filter
    const entries = plan.entries.filter((e) => e.type !== 'view' || o.views)
    const security = req.security && (req.security.roles || req.security.users.length) ? req.security : null
    if (!entries.length && !security) throw new Error(plan.entries.length ? 'Nothing to copy: enable "Views" to copy views' : 'Nothing to copy')
    const seen = new Set<string>()
    const src = this.mgr.get(req.source.connId)
    const tgt = this.mgr.get(req.target.connId)
    for (const e of entries) {
      const err = validName(e.target)
      if (err) throw new Error(err)
      if (seen.has(e.target)) throw new Error(`Two collections would be copied to "${e.target}"`)
      seen.add(e.target)
      const conflict = conflictOf(e)
      if (e.targetType === 'view' && e.type !== 'view' && conflict !== 'drop' && conflict !== 'abort') throw new Error(`${ns(req.target.db, e.target)} is a view; it cannot receive documents. Choose another target name`)
      if (e.exists && conflict === 'empty' && !o.documents && e.type !== 'view') throw new Error(`"${COPY_CONFLICT_LABELS.empty}" would only delete documents: turn on "Documents"`)
    }
    const existing = entries.filter((e) => e.exists && conflictOf(e) === 'abort')
    await this.refuseOntoItself(req, src, tgt, entries, conflictOf, existing.length > 0)
    if (existing.length) throw new Error(`Already in ${req.target.db}: ${existing.map((e) => e.target).join(', ')}. Choose another conflict policy or target name`)

    const one = entries.length === 1 ? entries[0] : null
    const title = one
      ? `Copy ${ns(req.source.db, one.source)} → ${ns(req.target.db, one.target)}`
      : `Copy ${req.items ? plural(entries.length, 'collection') : `database ${req.source.db}`} → ${req.target.db}`
    const rename = new Map(entries.map((e) => [e.source, e.target]))

    return this.run(title, async (job, stop) => {
      const sdb = src.db(req.source.db)
      const tdb = tgt.db(req.target.db)
      const tgtInfos = await collectionInfos(tdb, 'target')
      const srcInfos = await collectionInfos(sdb)
      const colls = entries.filter((e) => e.type !== 'view')
      const views = entries.filter((e) => e.type === 'view')
      const atOnce = o.collectionsAtOnce!
      job.addLog(`From ${this.where(req.source)}`)
      job.addLog(`To ${this.where(req.target)}`)
      const what = [o.documents && 'documents', o.indexes && 'indexes', o.collectionOptions && 'collection options'].filter(Boolean).join(', ') || 'collections only'
      job.addLog(
        `${plural(colls.length, 'collection')}${views.length ? ` and ${plural(views.length, 'view')}` : ''} · copying ${what} · existing collections: ${COPY_CONFLICT_LABELS[o.conflict]}${o.documents ? ` · batches of ${fmt(o.batchSize)}` : ''}${colls.length > 1 && atOnce > 1 ? ` · ${atOnce} collections at once` : ''}`
      )
      if (!req.items && plan.systemCollections.length) job.addLog(`Not copied: ${plan.systemCollections.join(', ')}`)
      const totals = { ...newCounts(), indexes: 0, indexesFailed: 0, colls: 0, collsFailed: 0, views: 0, viewsFailed: 0, changed: 0 }
      const perColl = new Map<string, CopiedCounts>()
      if (o.documents) {
        let total = 0
        let known = true
        for (const e of colls) {
          job.check()
          const f = filterOf(e)
          if (!isEmptyFilter(f)) {
            job.update({ message: `Counting ${e.source}…` })
            e.count = await sdb
              .collection(e.source)
              .countDocuments(f as Filter<Document>, { maxTimeMS: 60_000, signal: stop.signal })
              .catch(() => -1)
          }
          if (e.count < 0) known = false
          total += Math.max(0, e.count)
        }
        job.update({ done: 0, ...(known ? { total } : {}) })
      }
      const progress = (): void => job.update({ done: [...perColl.values()].reduce((n, c) => n + handled(c), 0) })

      // Copies keep documents the source's validator would refuse today. That needs a right plain readWrite users do
      // not have, so the first refusal turns it off for the rest of the job instead of ending the copy.
      const rights = { bypassValidation: true }
      const budget = new ByteBudget()
      const active = new Set<string>()
      let finished = 0
      const tell = (): void => {
        const names = [...active]
        if (!names.length) return
        const list = names.length > 2 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more` : names.join(', ')
        job.update({ message: `Copying ${list}${entries.length > 1 ? ` (${finished} of ${entries.length} done)` : ''}…` })
      }
      const failed = (text: string): void => {
        job.noteProblem(text)
        job.addLog(text)
      }

      const copyOne = async (e: CopyPlanEntry): Promise<void> => {
        const label = ns(req.target.db, e.target)
        const info = srcInfos.get(e.source)
        const source = ns(req.source.db, e.source)
        if (!info) throw new CollectionFailed(`${source} is no longer there`)
        const conflict = conflictOf(e)
        const filter = filterOf(e)
        const from = sdb.collection(e.source)
        const retry = new SourceRetry({ job, stop: stop.signal, source: this.server(req.source.connId), what: e.source, pauses: this.pauses, resumed: tell })
        const read = (limit?: number): RawCursor =>
          from.find((filter ?? {}) as Filter<Document>, { raw: true, batchSize: o.batchSize, signal: stop.signal, ...(limit ? { limit, maxTimeMS: 10_000 } : {}) }) as unknown as RawCursor
        const existing = tgtInfos.get(e.target)
        const sourceThere = async (): Promise<void> => {
          if (isSame(await retry.persist(() => collectionInfo(sdb, e.source)), info)) return
          throw new CollectionFailed(`${source} was dropped or replaced on the source after the copy began; ${existing ? `${label} on the target was left as it is` : `${label} was not created`}`)
        }
        await sourceThere()
        const t = await prepareTarget({
          job,
          client: tgt,
          db: tdb,
          name: e.target,
          existing,
          conflict,
          options: o.collectionOptions ? creationOptions(info.options) : {},
          type: o.collectionOptions ? info.type : 'collection',
          // A slow filter is no reason to stop; a source that cannot be read is.
          readable: () =>
            retry.persist(() =>
              read(1)
                .next()
                .catch((err: { code?: unknown }) => {
                  if (err.code !== 50) throw err
                })
            ),
          sourceThere,
          stop: stop.signal
        })
        tell()
        let changed = false
        if (t.fresh && o.collectionOptions) noteOptionsLeft(job, e.source, info.options)
        if (!t.fresh && !t.emptied) job.addLog(`${label} exists${o.documents ? `: ${COPY_CONFLICT_LABELS[conflict].toLowerCase()}` : ''}`)
        const target = tdb.collection(e.target)
        if (o.documents) {
          job.addLog(`${e.source} → ${label}: copying${e.count >= 0 ? ` ~${plural(e.count, 'document')}` : ''}${filter && !isEmptyFilter(filter) ? ` matching ${brief(filter)}` : ''}`)
          if (!t.fresh && !t.emptied && t.type === 'timeseries' && conflict !== 'newIds') job.addLog(`${label}: a time series collection has no unique _id; every measurement is added, also ones that are already there`)
          const counts = newCounts()
          perColl.set(e.source, counts)
          const add = (): void => {
            for (const k of Object.keys(counts) as (keyof CopiedCounts)[]) totals[k] += counts[k]
          }
          const t0 = Date.now()
          const mode = t.fresh || t.emptied || conflict === 'merge' ? 'insert' : conflict === 'newIds' ? 'newIds' : t.type === 'timeseries' ? 'insert' : 'upsert'
          const never = noSecondRead(mode, t, info.type !== 'collection' ? 'A time series collection cannot be read on from the middle' : info.options.capped ? IN_ORDER : null)
          try {
            await copyDocuments({
              job,
              from: e.source,
              open: () => read(),
              resume: never
                ? null
                : async (after) => {
                    // An empty new collection of that name would look like the end of the documents.
                    const now = await collectionInfo(sdb, e.source)
                    if (!isSame(now, info)) throw new SourceLost(`${source} was dropped or replaced on the source during the copy`)
                    return readById(from, filter ?? {}, { batchSize: o.batchSize, signal: stop.signal }, after)
                  },
              retry,
              target,
              mode,
              // Capped collections return their documents in the order they were written.
              writers: info.options.capped || t.capped ? 1 : WRITES_PER_COLLECTION,
              budget,
              stop: stop.signal,
              rights,
              duplicateIds: t.fresh || t.emptied ? 'fail' : 'skip',
              counts,
              onProgress: progress
            })
          } catch (err) {
            add()
            if (handled(counts)) job.addLog(`${e.source} → ${label}: stopped, ${countsText(counts)}`)
            if (!(err instanceof SourceLost)) throw err
            const text = lostText(err, label, t, conflict, counts, never)
            // Only this collection cannot go on; a source that stays away ends the whole copy.
            throw never && colls.length > 1 ? new CollectionFailed(text) : new Error(text)
          }
          add()
          job.addLog(`${e.source} → ${label}: ${resultText(counts, Date.now() - t0)}`)
          const wrong = await checkCount(job, target, t, counts.inserted)
          if (wrong) {
            changed = true
            failed(wrong)
          }
        }
        if (o.indexes && t.emptied) job.addLog(`${label}: indexes left as they are`)
        else if (o.indexes) {
          const specs = await retry.persist(() => indexSpecs(sdb, e.source)).catch((err) => {
            throw err instanceof SourceLost ? new Error(`${err.message}. The indexes of ${label} were not created${o.documents ? '; its documents are complete' : ''}. Copy the indexes alone to add them`) : err
          })
          const made = await createIndexSpecs(job, tdb, e.target, specs, !!info.options.collation || t.collation)
          if (made.created) job.addLog(`${label}: ${indexesWord(made.created)} created`)
          totals.indexes += made.created
          totals.indexesFailed += made.failed
        }
        const gone = await checkIdentity(tdb, e.target, t)
        if (gone) {
          changed = true
          failed(gone)
        }
        if (changed) totals.changed++
        totals.colls++
      }

      await inParallel(colls, atOnce, stop, async (e) => {
        active.add(e.source)
        tell()
        try {
          await copyOne(e)
        } catch (err) {
          if (!(err instanceof CollectionFailed)) throw err
          totals.collsFailed++
          failed(err.message)
        } finally {
          active.delete(e.source)
          finished++
          tell()
        }
      })
      job.check()

      const renamed = (name: string): string => rename.get(name) ?? name
      const created: { label: string; reads: string[] }[] = []
      for (const e of views) {
        job.check()
        job.update({ message: `Creating view ${e.target}…` })
        const label = ns(req.target.db, e.target)
        const conflict = conflictOf(e)
        const existing = tgtInfos.get(e.target) ?? (await collectionInfo(tdb, e.target))
        try {
          const info = await collectionInfo(sdb, e.source)
          if (info?.type !== 'view') throw new Error(`${ns(req.source.db, e.source)} was dropped or replaced on the source after the copy began`)
          const viewOn = String(info.options.viewOn ?? '')
          const opts: Doc = { viewOn: renamed(viewOn), pipeline: mapReads((await viewPipeline(sdb, e.source)) ?? info.options.pipeline ?? [], renamed) }
          if (info.options.collation) opts.collation = info.options.collation
          if (existing) {
            if (conflict !== 'drop' && conflict !== 'replace') {
              job.addLog(`${label} exists; view skipped`)
              continue
            }
            // "Replace duplicates" may replace a view definition, but never drops a collection and its documents.
            if (conflict !== 'drop' && existing.type !== 'view') {
              totals.viewsFailed++
              failed(`${label} exists and is not a view; view skipped (use "${COPY_CONFLICT_LABELS.drop}" to replace it)`)
              continue
            }
            await tryCreate(tdb, e.target, opts)
            if (stop.signal.aborted) throw stopped(stop.signal)
            await tdb.collection(e.target).drop()
          }
          await tdb.createCollection(e.target, opts as never)
          totals.views++
          job.addLog(`View ${label} on ${opts.viewOn as string}`)
          created.push({ label, reads: viewReads(opts) })
        } catch (err) {
          job.check()
          totals.viewsFailed++
          failed(`View ${label} failed: ${reason(err)}`)
        }
      }

      if (created.length) {
        // Such a view is created all the same, but finds nothing there.
        const there = await collectionInfos(tdb, 'target').catch(() => null)
        for (const v of there ? created : []) {
          const missing = v.reads.filter((n) => !there!.has(n))
          if (missing.length) job.addLog(`${v.label} reads ${missing.join(', ')}, which ${missing.length === 1 ? 'does' : 'do'} not exist in ${req.target.db}`)
        }
      }

      let access = { roles: 0, users: 0, existing: 0, failed: 0 }
      if (security) {
        job.update({ message: 'Copying users and roles…' })
        try {
          access = await copySecurity(job, src, req.source.db, tgt, req.target.db, security)
        } catch (err) {
          job.check()
          access.failed++
          failed(`Users and roles not copied: ${reason(err)}`)
        }
      }

      const parts = entries.length ? [`${plural(totals.inserted + totals.replaced, 'document')} copied`] : []
      if (totals.colls > 1 || (!o.documents && entries.length)) parts.push(plural(totals.colls, 'collection'))
      if (totals.views) parts.push(plural(totals.views, 'view'))
      if (o.indexes && totals.indexes) parts.push(indexesWord(totals.indexes))
      if (access.roles) parts.push(plural(access.roles, 'role'))
      if (access.users) parts.push(plural(access.users, 'user'))
      if (access.existing) parts.push(`${plural(access.existing, 'user or role', 'users or roles')} already there`)
      if (totals.skipped) parts.push(`${fmt(totals.skipped)} duplicates skipped`)
      if (totals.failed) parts.push(`${fmt(totals.failed)} failed`)
      if (totals.collsFailed) parts.push(`${plural(totals.collsFailed, 'collection')} failed`)
      if (totals.viewsFailed) parts.push(`${plural(totals.viewsFailed, 'view')} failed`)
      if (totals.indexesFailed) parts.push(`${indexesWord(totals.indexesFailed)} not created`)
      if (access.failed) parts.push(`${plural(access.failed, 'user or role', 'users or roles')} not created`)
      if (totals.changed) parts.push(`${plural(totals.changed, 'collection')} changed by something else`)
      job.problems = totals.failed + totals.collsFailed + totals.viewsFailed + totals.indexesFailed + access.failed + totals.changed
      return parts.join(', ')
    })
  }

  /**
   * Two saved connections can point at one cluster, and dropping or emptying the "target" would then destroy the
   * source. Refuses that, and copies within one database that would read what they have already overwritten.
   */
  private async refuseOntoItself(req: CopyRequest, src: MongoClient, tgt: MongoClient, entries: CopyPlanEntry[], conflictOf: (e: CopyPlanEntry) => CopyConflict, refusedAnyway: boolean): Promise<void> {
    if (req.source.db !== req.target.db) return
    const sources = new Set(entries.map((e) => e.source))
    // On the same server these names exist, so a target without them is another one.
    const risky = entries.filter((e) => e.exists && sources.has(e.target))
    if (!risky.length) return
    const relation = refusedAnyway ? await this.relation(req.source, req.target) : await this.settledRelation(req.source, req.target, src, tgt)
    if (refusedAnyway && relation !== 'same') return
    if (relation === 'different') return
    if (relation === 'unknown') {
      // Merging a collection into itself changes nothing; every other policy could.
      if (risky.every((e) => conflictOf(e) === 'merge' && e.source === e.target)) return
      throw new Error(
        `Cannot tell whether both connections reach the same server, and "${risky[0].target}" could be overwritten while it is being copied. Connect to the primary of the source, or choose another target name or "${COPY_CONFLICT_LABELS.merge}"`
      )
    }
    for (const e of risky) {
      if (e.source === e.target) throw new Error(`"${e.source}" would be copied onto itself; choose another target name`)
      throw new Error(`"${e.target}" is both copied and overwritten by this copy; choose another target name`)
    }
  }

  /** Do both sides reach the same server, as far as they tell without being written to? */
  private relation(source: Side, target: Side): Promise<Relation> {
    if (source.connId === target.connId) return Promise.resolve('same')
    return deploymentRelation(this.mgr.get(source.connId), this.mgr.get(target.connId))
  }

  /** The same, asking the target with a short-lived collection where the servers do not tell. For equal database names. */
  private async settledRelation(source: Side, target: Side, src: MongoClient, tgt: MongoClient): Promise<Relation> {
    let relation = await this.relation(source, target)
    if (relation === 'unknown') relation = await probeDeployment(src, tgt, target.db)
    if (relation !== 'unknown') return relation
    const [a, b] = await Promise.all([collectionInfos(src.db(source.db)), collectionInfos(tgt.db(target.db), 'target')])
    // The same name with another UUID is another collection, so another server. Equal ones prove nothing.
    return [...a.values()].some((x) => x.uuid && b.get(x.name)?.uuid && b.get(x.name)!.uuid !== x.uuid) ? 'different' : 'unknown'
  }

  securityPlan(source: Side, target: Side): Promise<CopySecurityPlan> {
    return securityPlan(this.mgr.get(source.connId), source.db, this.mgr.get(target.connId), target.db)
  }

  /** Copies single indexes of one collection to a collection anywhere. */
  async startIndexes(req: CopyIndexesRequest): Promise<string> {
    const { source, target, names } = req
    this.mgr.assertWritable?.(target.connId, `creating indexes on ${target.db}.${target.coll}`)
    const bad = validDbName(target.db) ?? validName(target.coll)
    if (bad) throw new Error(bad)
    const src = this.mgr.get(source.connId)
    const tgt = this.mgr.get(target.connId)
    const sdb = src.db(source.db)
    const tdb = tgt.db(target.db)
    const specs = await indexSpecs(sdb, source.coll, names)
    const missing = names.filter((n) => !specs.some((s) => s.get('name') === n))
    if (missing.length) throw new Error(missing.includes('_id_') ? 'Every collection has its own _id index; it is not copied' : `No longer on ${source.coll}: ${missing.join(', ')}`)
    if (!specs.length) throw new Error('Choose at least one index')
    const label = ns(target.db, target.coll)
    const title = specs.length === 1 ? `Copy index ${names[0]} → ${label}` : `Copy ${specs.length} indexes → ${label}`
    return this.run(title, async (job) => {
      job.addLog(`From ${this.where(source)}, collection ${source.coll}`)
      job.addLog(`To ${this.where(target)}, collection ${target.coll}`)
      const [from, to] = [await collectionInfo(sdb, source.coll), await collectionInfo(tdb, target.coll)]
      if (to?.type === 'view') throw new Error(`${label} is a view; it cannot have indexes`)
      if (!to) job.addLog(`${label} does not exist yet; it is created with the indexes`)
      job.update({ message: `Creating ${indexesWord(specs.length)}…` })
      const r: IndexCounts = await createIndexSpecs(job, tdb, target.coll, specs, !!from?.options.collation || !!to?.options.collation)
      job.problems = r.failed
      const parts = [`${indexesWord(r.created)} created`]
      if (r.present) parts.push(`${fmt(r.present)} already there`)
      if (r.failed) parts.push(`${fmt(r.failed)} not created`)
      return parts.join(', ')
    })
  }

  /** Copies what a query or a pipeline returns into a collection, also on another connection. */
  async startResult(req: CopyResultRequest): Promise<string> {
    const { source, target, conflict } = req
    this.mgr.assertWritable?.(target.connId, `copying into ${target.db}.${target.coll}`)
    const bad = validDbName(target.db) ?? validName(target.coll) ?? checkResultSource(source)
    if (bad) throw new Error(bad)
    const src = this.mgr.get(source.connId)
    const tgt = this.mgr.get(target.connId)
    const tdb = tgt.db(target.db)
    const label = ns(target.db, target.coll)
    const existing = (await collectionInfos(tdb, 'target')).get(target.coll)
    if (existing && conflict === 'abort') throw new Error(`Already in ${target.db}: ${target.coll}. Choose another conflict policy or target name`)
    if (existing?.type === 'view') throw new Error(`${label} is a view; it cannot receive documents`)
    if (existing && source.db === target.db) {
      const infos = await collectionInfos(src.db(source.db))
      const read = namesRead(source, infos)
      if (read.has(target.coll) && (await this.settledRelation(source, target, src, tgt)) !== 'different')
        throw new Error(
          source.coll === target.coll ? `The result of ${label} would be copied into itself; choose another target` : `The query reads ${label}, which would be changed while it runs; choose another target`
        )
    }
    const batchSize = normalizeBatch(req.batchSize)
    return this.run(`Copy ${source.kind === 'find' ? 'query' : 'pipeline'} result of ${ns(source.db, source.coll)} → ${label}`, async (job, stop) => {
      job.addLog(`From ${this.where(source)}, collection ${source.coll}: ${describeResultSource(source)}`)
      job.addLog(`To ${this.where(target)}, collection ${target.coll}`)
      // Opened before the target is touched: a query that fails must not cost the target its documents.
      const tell = (): void => job.update({ message: `Copying into ${label}…` })
      const retry = new SourceRetry({ job, stop: stop.signal, source: this.server(source.connId), what: ns(source.db, source.coll), pauses: this.pauses, resumed: tell })
      const sdb = src.db(source.db)
      // Undefined when the user may not list the collections.
      const { info, ...result } = await retry.persist(async () => ({
        info: await collectionInfo(sdb, source.coll).catch((e) => {
          if (!isAccessError(e as Error)) throw e
          return undefined
        }),
        ...(await openResult(src, source, batchSize, stop.signal))
      }))
      let first: RawCursor | null = result.cursor
      try {
        const sourceThere = async (): Promise<void> => {
          const from = ns(source.db, source.coll)
          if (info === null) throw new CollectionFailed(`${from} does not exist on the source; ${label} on the target was left as it is`)
          if (info && !isSame(await retry.persist(() => collectionInfo(sdb, source.coll)), info)) throw new CollectionFailed(`${from} was dropped or replaced on the source after the copy began; ${label} on the target was left as it is`)
        }
        const t = await prepareTarget({ job, client: tgt, db: tdb, name: target.coll, existing, conflict, options: {}, type: 'collection', readable: async () => {}, sourceThere, stop: stop.signal })
        const counts = newCounts()
        const t0 = Date.now()
        const inserts = t.fresh || t.emptied || conflict === 'merge'
        const mode = conflict === 'newIds' ? 'newIds' : inserts || t.type === 'timeseries' ? 'insert' : 'upsert'
        const never = noSecondRead(mode, t, canReadById(source, info) ? null : 'This result cannot be read on from the middle')
        await copyDocuments({
          job,
          from: 'Result',
          open: async () => {
            const c = first ?? (await openResult(src, source, batchSize, stop.signal)).cursor
            first = null
            return c
          },
          resume:
            never || source.kind !== 'find'
              ? null
              : async (after) => {
                  const now = await collectionInfo(sdb, source.coll)
                  if (!info || !isSame(now, info)) throw new SourceLost(`${ns(source.db, source.coll)} was dropped or replaced on the source during the copy`)
                  const projection = source.projection as Document | null | undefined
                  return readById(sdb.collection(source.coll), (source.filter ?? {}) as Document, { batchSize, signal: stop.signal, ...(projection ? { projection } : {}) }, after)
                },
          retry,
          target: tdb.collection(target.coll),
          mode,
          writers: result.sorted || t.capped ? 1 : WRITES_PER_COLLECTION,
          budget: new ByteBudget(),
          stop: stop.signal,
          rights: { bypassValidation: true },
          duplicateIds: t.fresh || t.emptied ? 'fail' : 'skip',
          counts,
          onProgress: (n) => job.update({ done: n })
        }).catch((e) => {
          if (handled(counts)) job.addLog(`${label}: stopped, ${countsText(counts)}`)
          throw e instanceof SourceLost ? new Error(lostText(e, label, t, conflict, counts, never)) : e
        })
        job.addLog(`${label}: ${resultText(counts, Date.now() - t0)}`)
        const wrong = [await checkCount(job, tdb.collection(target.coll), t, counts.inserted), await checkIdentity(tdb, target.coll, t)].filter((x) => x !== null)
        for (const w of wrong) {
          job.noteProblem(w)
          job.addLog(w)
        }
        job.problems = counts.failed + (wrong.length ? 1 : 0)
        const parts = [`${plural(counts.inserted + counts.replaced, 'document')} copied`]
        if (counts.skipped) parts.push(`${fmt(counts.skipped)} duplicates skipped`)
        if (counts.failed) parts.push(`${fmt(counts.failed)} failed`)
        if (wrong.length) parts.push('target changed by something else')
        return parts.join(', ')
      } finally {
        await result.cursor.close().catch(() => {})
      }
    })
  }
}

/** Every collection of its database a query reads: its own, those of $lookup / $unionWith, and what views stand on. */
function namesRead(source: CopyResultRequest['source'], infos: Map<string, SourceInfo>): Set<string> {
  const out = new Set<string>()
  const visit = (name: string, pipeline: unknown): void => {
    if (!out.has(name)) {
      out.add(name)
      const view = infos.get(name)
      if (view?.type === 'view') visit(String(view.options.viewOn), view.options.pipeline)
    }
    stages(pipeline)
  }
  const stages = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(stages)
    if (!v || typeof v !== 'object') return
    for (const [k, x] of Object.entries(v)) {
      if ((k === 'from' || k === 'coll' || k === '$unionWith') && typeof x === 'string') visit(x, null)
      else stages(x)
    }
  }
  visit(source.coll, source.kind === 'aggregate' ? source.pipeline : null)
  return out
}

const clamp = (v: unknown, fallback: number, max: number): number => Math.min(max, Math.max(1, Math.floor(Number(v) || fallback)))
const normalizeBatch = (n: unknown): number => clamp(n, 1000, 100_000)

function normalizeOptions(o: CopyOptions): CopyOptions {
  return { ...o, batchSize: normalizeBatch(o.batchSize), collectionsAtOnce: clamp(o.collectionsAtOnce, DEFAULT_COLLECTIONS_AT_ONCE, MAX_COLLECTIONS_AT_ONCE) }
}

type Handlers = { [K in keyof CopyApi]: (...args: Parameters<CopyApi[K]>) => Promise<ReturnType<CopyApi[K]>> | ReturnType<CopyApi[K]> }

/** IPC handlers for copy / paste; spread into the api object. */
export function copyHandlers(c: Copies): Handlers {
  return {
    copyPlan: (req) => c.plan(req),
    copyCheckTarget: (source, target, names) => c.checkTarget(source, target, names),
    copyStart: (req) => c.start(req),
    copyCancel: (jobId) => c.cancel(jobId),
    copySecurityPlan: (source, target) => c.securityPlan(source, target),
    copyIndexesStart: (req) => c.startIndexes(req),
    copyResultStart: (req) => c.startResult(req)
  }
}
