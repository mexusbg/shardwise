import { MongoBulkWriteError, MongoServerError } from 'mongodb'
import type { CollectionInfo as DriverCollectionInfo, Db, Document, Filter, MongoClient } from 'mongodb'
import type { Doc, JobProgress } from '@shared/api'
import type { CopyApi, CopyItem, CopyOptions, CopyPlan, CopyPlanEntry, CopyRequest } from '@shared/copyApi'
import { COPY_CONFLICT_LABELS } from '@shared/copyApi'
import { connectionHostLabel } from '@shared/connection'
import type { ConnectionConfig } from '@shared/connection'
import { asBuffer, MAX_RAW_BATCH_BYTES, readId, writeRaw } from '../mongo/rawBson'
import type { RawWriteResult } from '../mongo/rawBson'
import { fmt, plural } from '../sql/job'
import type { Job } from '../sql/job'
import { JobRunner } from './jobRunner'
import { deploymentRelation } from './sameDeployment'

/** What Copies needs from the connection manager (ConnectionManager satisfies it). */
export interface CopyConnections {
  get(connId: string): MongoClient
  /** Refuses read-only targets up front (ConnectionManager); their guarded client refuses the writes anyway. */
  assertWritable?(connId: string, action?: string): void
  /** The connection's settings, for naming it in the log (ConnectionManager). */
  config?(connId: string): ConnectionConfig
}

interface SourceInfo {
  name: string
  type: CopyPlanEntry['type']
  options: Doc
  uuid?: string
}

const MAX_ERRORS_LOGGED = 20

/** The user may not do this on the server (MongoDB "Unauthorized", Atlas "not allowed to do action"). */
export function isAccessError(e: { code?: unknown; codeName?: unknown; message?: unknown; errmsg?: unknown }): boolean {
  if (e.code === 13 || e.codeName === 'Unauthorized') return true
  return /\bnot authorized\b|\bnot allowed to do action\b/i.test(String(e.errmsg ?? e.message ?? ''))
}

/** A duplicate key error on `_id` ("… index: _id_ dup key …"; clustered collections name no index). */
export function isDuplicateId(errmsg: string | undefined): boolean {
  const index = / index: (\S+)/.exec(errmsg ?? '')?.[1]
  return index === undefined || index === '_id_'
}

/** A server error without the command the driver appends ("… to execute command { create: …, lsid: … }"). */
const reason = (e: unknown): string => String((e as Error)?.message ?? e).replace(/ to execute command \{[\s\S]*$/, '')
const CREATE_OPTION_KEYS = [
  'validator',
  'validationLevel',
  'validationAction',
  'collation',
  'capped',
  'size',
  'max',
  'timeseries',
  'expireAfterSeconds',
  'clusteredIndex',
  'changeStreamPreAndPostImages'
]

const ns = (db: string, coll: string): string => `${db}.${coll}`

/** "850 ms", "12.3 s", "4 min 05 s". */
export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  const s = Math.round(ms / 1000)
  return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`
}

/** A value for the log, cut to `max` characters (filters, _ids). */
const brief = (v: unknown, max = 160): string => {
  let t: string
  try {
    t = JSON.stringify(v) ?? String(v)
  } catch {
    t = String(v)
  }
  return t.length > max ? `${t.slice(0, max)}…` : t
}

async function collectionInfos(db: Db): Promise<Map<string, SourceInfo>> {
  const list = (await db.listCollections({}).toArray()) as DriverCollectionInfo[]
  const map = new Map<string, SourceInfo>()
  for (const c of list) {
    const uuid = (c as { info?: { uuid?: { toString(): string } } }).info?.uuid
    map.set(c.name, { name: c.name, type: (c.type ?? 'collection') as SourceInfo['type'], options: (c.options ?? {}) as Doc, uuid: uuid && String(uuid) })
  }
  return map
}

/** createCollection options of a source collection that are safe to pass back to `create`. */
export function creationOptions(o: Doc): Doc {
  const out: Doc = {}
  for (const k of CREATE_OPTION_KEYS) if (o[k] !== undefined) out[k] = o[k]
  if (out.timeseries && typeof out.timeseries === 'object') {
    const ts = { ...(out.timeseries as Doc) }
    // listCollections reports the bucketing derived from the granularity; passing both is rejected.
    if (ts.granularity) {
      delete ts.bucketMaxSpanSeconds
      delete ts.bucketRoundingSeconds
    }
    out.timeseries = ts
  }
  if (out.clusteredIndex && typeof out.clusteredIndex === 'object') {
    const ci = { ...(out.clusteredIndex as Doc) }
    delete ci.v
    out.clusteredIndex = ci
  }
  if (!out.capped) {
    delete out.size
    delete out.max
  }
  return out
}

/** Views ordered so that a view comes after the views it is defined on. */
function orderViews(views: CopyPlanEntry[]): CopyPlanEntry[] {
  const bySource = new Map(views.map((v) => [v.source, v]))
  const out: CopyPlanEntry[] = []
  const seen = new Set<string>()
  const visit = (v: CopyPlanEntry, depth = 0): void => {
    if (seen.has(v.source) || depth > 50) return
    seen.add(v.source)
    const dep = v.viewOn ? bySource.get(v.viewOn) : undefined
    if (dep) visit(dep, depth + 1)
    out.push(v)
  }
  views.forEach((v) => visit(v))
  return out
}

function validName(name: string): string | null {
  if (!name.trim()) return 'A collection name is empty'
  if (name.includes('$')) return `Collection names cannot contain "$": ${name}`
  if (name.startsWith('system.')) return `Collection names cannot start with "system.": ${name}`
  if (name.includes('\0')) return 'Collection names cannot contain null characters'
  return null
}

function validDbName(name: string): string | null {
  if (!name.trim()) return 'Enter a target database name'
  if (/[/\\. "$*<>:|?\0]/.test(name)) return `Invalid database name: ${name}`
  return null
}

const isEmptyFilter = (f?: Doc): boolean => !f || Object.keys(f).length === 0

export class Copies {
  private runner: JobRunner

  constructor(
    private mgr: CopyConnections,
    emit: (p: JobProgress) => void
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
    const [srcInfos, tgtInfos] = await Promise.all([collectionInfos(src.db(req.source.db)), collectionInfos(tgt.db(req.target.db))])
    const items: CopyItem[] = req.items ?? [...srcInfos.keys()].filter((n) => !n.startsWith('system.')).sort((a, b) => a.localeCompare(b)).map((n) => ({ source: n, target: n }))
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
        count,
        viewOn: typeof info.options.viewOn === 'string' ? info.options.viewOn : undefined
      })
    }
    const colls = entries.filter((e) => e.type !== 'view')
    const views = orderViews(entries.filter((e) => e.type === 'view'))
    return { entries: [...colls, ...views], targetDbExists: tgtInfos.size > 0, missing }
  }

  async start(req: CopyRequest): Promise<string> {
    this.mgr.assertWritable?.(req.target.connId, `pasting into ${req.target.db}`)
    const o = normalizeOptions(req.options)
    const plan = await this.plan(req)
    if (plan.missing.length) throw new Error(`Not found in ${req.source.db}: ${plan.missing.join(', ')}`)
    const filters = new Map((req.items ?? []).map((i) => [i.source, i.filter]))
    const entries = plan.entries.filter((e) => e.type !== 'view' || o.views)
    if (!entries.length) throw new Error(plan.entries.length ? 'Nothing to copy: enable "Views" to copy views' : 'Nothing to copy')
    const seen = new Set<string>()
    const src = this.mgr.get(req.source.connId)
    const tgt = this.mgr.get(req.target.connId)
    const sameDb = req.source.db === req.target.db && (await this.sameServer(req, src, tgt))
    const sources = new Set(entries.map((e) => e.source))
    for (const e of entries) {
      const err = validName(e.target)
      if (err) throw new Error(err)
      if (seen.has(e.target)) throw new Error(`Two collections would be copied to "${e.target}"`)
      seen.add(e.target)
      if (sameDb && e.source === e.target) throw new Error(`"${e.source}" would be copied onto itself; choose another target name`)
      // Within one database, writing to a collection that is also copied from would copy already-overwritten data.
      if (sameDb && sources.has(e.target)) throw new Error(`"${e.target}" is both copied and overwritten by this copy; choose another target name`)
    }
    const existing = entries.filter((e) => e.exists)
    if (o.conflict === 'abort' && existing.length)
      throw new Error(`Already in ${req.target.db}: ${existing.map((e) => e.target).join(', ')}. Choose another conflict policy or target name`)

    const one = entries.length === 1 ? entries[0] : null
    const title = one
      ? `Copy ${ns(req.source.db, one.source)} → ${ns(req.target.db, one.target)}`
      : `Copy ${req.items ? plural(entries.length, 'collection') : `database ${req.source.db}`} → ${req.target.db}`
    const rename = new Map(entries.map((e) => [e.source, e.target]))

    const started = Date.now()
    const where = (connId: string, db: string): string => {
      const c = this.mgr.config?.(connId)
      return c ? `${c.name} (${connectionHostLabel(c)}), database ${db}` : `database ${db}`
    }
    // Time-stamped lines; the reason the copy stopped (or that it was cancelled) is the last line of the log.
    const logged = async (job: Job, run: () => Promise<string>): Promise<string> => {
      job.timestamps = true
      try {
        return await run()
      } catch (e) {
        const after = duration(Date.now() - started)
        job.addLog(job.signal.aborted || (e as Error)?.name === 'AbortError' ? `Cancelled after ${after}` : `Stopped after ${after}: ${(e as Error)?.message ?? String(e)}`)
        throw e
      }
    }

    return this.runner.run(title, (job) => logged(job, async () => {
      const sdb = src.db(req.source.db)
      const tdb = tgt.db(req.target.db)
      const tgtInfos = await collectionInfos(tdb)
      const srcInfos = await collectionInfos(sdb)
      const colls = entries.filter((e) => e.type !== 'view')
      const views = entries.filter((e) => e.type === 'view')
      job.addLog(`From ${where(req.source.connId, req.source.db)}`)
      job.addLog(`To ${where(req.target.connId, req.target.db)}`)
      const what = [o.documents && 'documents', o.indexes && 'indexes', o.collectionOptions && 'collection options'].filter(Boolean).join(', ') || 'collections only'
      job.addLog(
        `${plural(colls.length, 'collection')}${views.length ? ` and ${plural(views.length, 'view')}` : ''} · copying ${what} · existing collections: ${COPY_CONFLICT_LABELS[o.conflict]}${o.documents ? ` · batches of ${fmt(o.batchSize)}` : ''}`
      )
      const totals = { docs: 0, skipped: 0, failed: 0, replaced: 0, indexes: 0, indexesFailed: 0, colls: 0, collsFailed: 0, views: 0, viewsFailed: 0 }
      let total = 0
      if (o.documents) {
        for (const e of colls) {
          const f = filters.get(e.source)
          if (!isEmptyFilter(f)) e.count = await sdb.collection(e.source).countDocuments(f as Filter<Document>).catch(() => -1)
          total += Math.max(0, e.count)
        }
        job.update({ done: 0, total })
      }
      const progress = (): number => totals.docs + totals.skipped + totals.failed + totals.replaced

      // Copies keep documents the source's validator would refuse today. That needs a right plain readWrite users do
      // not have, so the first refusal turns it off for the rest of the job instead of ending the copy.
      const rights = { bypassValidation: true }
      let i = 0
      for (const e of colls) {
        job.check()
        i++
        const label = `${ns(req.target.db, e.target)}`
        job.update({ message: `Copying ${e.source}${entries.length > 1 ? ` (${i}/${entries.length})` : ''}…` })
        const info = srcInfos.get(e.source)!
        const target = tgtInfos.get(e.target)
        let fresh = !target
        if (target && o.conflict === 'drop') {
          await tdb.collection(e.target).drop()
          job.addLog(`Dropped ${label}`)
          fresh = true
        } else if (target?.type === 'view') {
          throw new Error(`${label} is a view; it cannot receive documents`)
        }
        if (fresh) {
          const createOpts = o.collectionOptions ? creationOptions(info.options) : {}
          try {
            await tdb.createCollection(e.target, createOpts as never)
          } catch (err) {
            // An option this server does not know concerns this collection only; anything else would fail for the others too.
            if (!(err instanceof MongoServerError) || isAccessError(err)) throw new Error(`Cannot create ${label} on the target: ${reason(err)}`)
            totals.collsFailed++
            job.addLog(`${label} not copied: cannot create it on the target: ${reason(err)}`)
            continue
          }
          const kinds = Object.keys(createOpts)
          job.addLog(`Created ${label}${kinds.length ? ` (${kinds.join(', ')})` : ''}`)
        } else if (target) {
          job.addLog(`${label} exists${o.documents ? `: ${COPY_CONFLICT_LABELS[o.conflict].toLowerCase()}` : ''}`)
        }
        const targetType = fresh ? (o.collectionOptions ? info.type : 'collection') : target!.type
        if (o.documents) {
          const filter = filters.get(e.source)
          job.addLog(`${e.source} → ${label}: copying${e.count >= 0 ? ` ~${plural(e.count, 'document')}` : ''}${filter && !isEmptyFilter(filter) ? ` matching ${brief(filter)}` : ''}`)
          const t0 = Date.now()
          const base = progress()
          const mode = !fresh && o.conflict === 'replace' && targetType !== 'timeseries' ? 'upsert' : 'insert'
          const r = await this.copyDocs(job, sdb, tdb, e.source, e.target, filters.get(e.source), o.batchSize, mode, rights, (n) => job.update({ done: base + n }))
          totals.docs += r.inserted
          totals.replaced += r.replaced
          totals.skipped += r.skipped
          totals.failed += r.failed
          job.update({ done: progress() })
          const parts = [`${fmt(r.inserted)} inserted`]
          if (r.replaced) parts.push(`${fmt(r.replaced)} replaced`)
          if (r.skipped) parts.push(`${fmt(r.skipped)} duplicates skipped`)
          if (r.failed) parts.push(`${fmt(r.failed)} failed`)
          const ms = Date.now() - t0
          const n = r.inserted + r.replaced
          const rate = n && ms >= 1000 ? `, ${fmt(Math.round((n * 1000) / ms))}/s` : ''
          job.addLog(`${e.source} → ${label}: ${parts.join(', ')} in ${duration(ms)}${rate}`)
        }
        if (o.indexes) {
          const made = await this.copyIndexes(job, sdb, tdb, e.source, e.target, !!info.options.collation)
          if (made.created) job.addLog(`${label}: ${fmt(made.created)} ${made.created === 1 ? 'index' : 'indexes'} created`)
          totals.indexes += made.created
          totals.indexesFailed += made.failed
        }
        totals.colls++
      }

      for (const e of views) {
        job.check()
        i++
        job.update({ message: `Creating view ${e.target}${entries.length > 1 ? ` (${i}/${entries.length})` : ''}…` })
        const info = srcInfos.get(e.source)!
        const label = ns(req.target.db, e.target)
        const existing = tgtInfos.get(e.target) ?? ((await tdb.listCollections({ name: e.target }).next()) as DriverCollectionInfo | null)
        if (existing) {
          if (o.conflict === 'merge') {
            job.addLog(`${label} exists; view skipped`)
            continue
          }
          // "Replace duplicates" may replace a view definition, but never drops a collection and its documents.
          if (o.conflict !== 'drop' && (existing.type ?? 'collection') !== 'view') {
            totals.viewsFailed++
            job.addLog(`${label} exists and is not a view; view skipped (use "Drop target first" to replace it)`)
            continue
          }
          await tdb.collection(e.target).drop()
        }
        const viewOn = String(info.options.viewOn ?? '')
        const opts: Doc = { viewOn: rename.get(viewOn) ?? viewOn, pipeline: info.options.pipeline ?? [] }
        if (info.options.collation) opts.collation = info.options.collation
        try {
          await tdb.createCollection(e.target, opts as never)
          totals.views++
          job.addLog(`View ${label} on ${opts.viewOn as string}`)
        } catch (err) {
          totals.viewsFailed++
          job.addLog(`View ${label} failed: ${(err as Error).message}`)
        }
      }

      const parts = [`${plural(totals.docs + totals.replaced, 'document')} copied`]
      if (totals.colls > 1 || !o.documents) parts.push(plural(totals.colls, 'collection'))
      if (totals.views) parts.push(plural(totals.views, 'view'))
      if (o.indexes && totals.indexes) parts.push(`${fmt(totals.indexes)} ${totals.indexes === 1 ? 'index' : 'indexes'}`)
      if (totals.skipped) parts.push(`${fmt(totals.skipped)} duplicates skipped`)
      if (totals.failed) parts.push(`${fmt(totals.failed)} failed`)
      if (totals.collsFailed) parts.push(`${plural(totals.collsFailed, 'collection')} failed`)
      if (totals.viewsFailed) parts.push(`${plural(totals.viewsFailed, 'view')} failed`)
      if (totals.indexesFailed) parts.push(`${fmt(totals.indexesFailed)} ${totals.indexesFailed === 1 ? 'index' : 'indexes'} not created`)
      job.problems = totals.failed + totals.collsFailed + totals.viewsFailed + totals.indexesFailed
      const text = parts.join(', ')
      job.addLog(`Done in ${duration(Date.now() - started)}: ${text}`)
      return text
    }))
  }

  /**
   * Are source and target the same server? Two saved connections can point at one cluster, and dropping the
   * "target" would then destroy the source. When the servers do not tell, a target collection with the UUID of a
   * source collection is taken for the same one.
   */
  private async sameServer(req: CopyRequest, src: MongoClient, tgt: MongoClient): Promise<boolean> {
    if (req.source.connId === req.target.connId) return true
    const relation = await deploymentRelation(src, tgt)
    if (relation !== 'unknown') return relation === 'same'
    const [a, b] = await Promise.all([collectionInfos(src.db(req.source.db)), collectionInfos(tgt.db(req.target.db))])
    const uuids = new Set([...a.values()].flatMap((c) => c.uuid ?? []))
    return [...b.values()].some((c) => c.uuid !== undefined && uuids.has(c.uuid))
  }

  private async copyDocs(
    job: Job,
    sdb: Db,
    tdb: Db,
    from: string,
    to: string,
    filter: Doc | undefined,
    batchSize: number,
    mode: 'insert' | 'upsert',
    rights: { bypassValidation: boolean },
    onProgress: (n: number) => void
  ): Promise<{ inserted: number; replaced: number; skipped: number; failed: number }> {
    const r = { inserted: 0, replaced: 0, skipped: 0, failed: 0 }
    let logged = 0
    const logErr = (msg: string): void => {
      if (logged++ < MAX_ERRORS_LOGGED) job.addLog(`${from}: ${msg}`)
      else if (logged === MAX_ERRORS_LOGGED + 1) job.addLog(`${from}: further errors not shown`)
    }
    const target = tdb.collection(to)
    const where = `${tdb.databaseName}.${to}`
    const refused = (e: unknown): Error => new Error(`Cannot write to ${where} on the target: ${reason(e)}`)
    // The server refused the whole batch (no per-document errors: no permission, read-only node…) or the user may
    // not write: every later batch would fail the same way, so the copy stops instead of going through every document.
    const stopIfRefused = (e: MongoBulkWriteError, errs: { code?: unknown; errmsg?: string }[]): void => {
      if (!errs.length) throw refused(e)
      const denied = errs.find((we) => isAccessError(we))
      if (denied) throw refused(new Error(denied.errmsg ?? `write error ${String(denied.code)}`))
    }
    /** "_id 42: Document failed validation (code 121)". */
    const docError = (we: { index?: number; code?: unknown; errmsg?: string }, batch: Buffer[]): string => {
      const raw = typeof we.index === 'number' ? batch[we.index] : undefined
      const id = raw && readId(raw)
      return `${id !== undefined ? `_id ${brief(id, 80)}: ` : ''}${we.errmsg ?? 'write error'}${we.code !== undefined ? ` (code ${String(we.code)})` : ''}`
    }
    const send = async (batch: Buffer[]): Promise<RawWriteResult> => {
      try {
        return await writeRaw(target, batch, { mode, bypassDocumentValidation: rights.bypassValidation })
      } catch (e) {
        if (!rights.bypassValidation || !isAccessError(e as Error) || (e instanceof MongoBulkWriteError && e.insertedCount + e.matchedCount + e.upsertedCount > 0)) throw e
        rights.bypassValidation = false
        let refusedAgain = false
        try {
          return await writeRaw(target, batch, { mode, bypassDocumentValidation: false })
        } catch (e2) {
          refusedAgain = isAccessError(e2 as Error)
          throw e2
        } finally {
          if (!refusedAgain) job.addLog('The target user may not bypass document validation: documents a validator refuses will fail')
        }
      }
    }
    const write = async (batch: Buffer[]): Promise<void> => {
      try {
        const res = await send(batch)
        r.inserted += res.insertedCount + res.upsertedCount
        r.replaced += res.matchedCount
      } catch (e) {
        if (!(e instanceof MongoBulkWriteError)) throw refused(e)
        r.inserted += e.insertedCount + e.upsertedCount
        r.replaced += e.matchedCount
        const errs = e.writeErrors ? (Array.isArray(e.writeErrors) ? e.writeErrors : [e.writeErrors]) : []
        stopIfRefused(e, errs)
        for (const we of errs) {
          // Skipping is for documents that are already there (same _id), not for ones another unique index refuses.
          if (mode === 'insert' && we.code === 11000 && isDuplicateId(we.errmsg)) r.skipped++
          else {
            r.failed++
            logErr(docError(we, batch))
          }
        }
      }
    }

    const cursor = sdb.collection(from).find((filter ?? {}) as Filter<Document>, { raw: true, batchSize })
    let batch: Buffer[] = []
    let bytes = 0
    const flush = async (): Promise<void> => {
      await write(batch)
      batch = []
      bytes = 0
      onProgress(r.inserted + r.replaced + r.skipped + r.failed)
    }
    try {
      for await (const d of cursor) {
        job.check()
        const doc = asBuffer(d as unknown as Uint8Array)
        // Large documents: the batch size counts documents, memory and message size count bytes.
        if (batch.length && bytes + doc.length > MAX_RAW_BATCH_BYTES) await flush()
        batch.push(doc)
        bytes += doc.length
        if (batch.length >= batchSize) await flush()
      }
      job.check()
      if (batch.length) await flush()
    } finally {
      await cursor.close().catch(() => {})
    }
    return r
  }

  /** With a collection default collation, indexes listed without one use the simple collation explicitly. */
  private async copyIndexes(job: Job, sdb: Db, tdb: Db, from: string, to: string, hasCollation: boolean): Promise<{ created: number; failed: number }> {
    const list = (await sdb.collection(from).listIndexes().toArray()) as Doc[]
    const specs = list
      .filter((i) => i.name !== '_id_' && !i.clustered)
      .map((i) => {
        const s: Doc = { ...i }
        delete s.v
        delete s.ns
        delete s.background
        if (hasCollation && !s.collation) s.collation = { locale: 'simple' }
        return s as { key: Document; name: string }
      })
    if (!specs.length) return { created: 0, failed: 0 }
    try {
      await tdb.collection(to).createIndexes(specs)
      return { created: specs.length, failed: 0 }
    } catch {
      let n = 0
      for (const s of specs) {
        job.check()
        try {
          await tdb.collection(to).createIndexes([s])
          n++
        } catch (e) {
          if (isAccessError(e as Error)) throw new Error(`Cannot create indexes on ${tdb.databaseName}.${to} on the target: ${reason(e)}`)
          job.addLog(`${to}: index ${s.name} not created: ${(e as Error).message}`)
        }
      }
      return { created: n, failed: specs.length - n }
    }
  }
}

function normalizeOptions(o: CopyOptions): CopyOptions {
  const batchSize = Math.min(100_000, Math.max(1, Math.floor(Number(o.batchSize) || 1000)))
  return { ...o, batchSize }
}

type Handlers = { [K in keyof CopyApi]: (...args: Parameters<CopyApi[K]>) => Promise<ReturnType<CopyApi[K]>> | ReturnType<CopyApi[K]> }

/** IPC handlers for copy / paste; spread into the api object. */
export function copyHandlers(c: Copies): Handlers {
  return {
    copyPlan: (req) => c.plan(req),
    copyStart: (req) => c.start(req),
    copyCancel: (jobId) => c.cancel(jobId)
  }
}
