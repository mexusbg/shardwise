import { promises as fs } from 'fs'
import { basename } from 'path'
import type { Collection, Document, MongoClient } from 'mongodb'
import type { ImportRequest, ImportTargetInfo } from '@shared/api'
import { LossNotes } from '@shared/lossNotes'
import type { ChangeBatch, ChangeRecorders } from '../changes/recorder'
import { listCollections } from '../mongo/ops'
import { fmt, plural } from '../sql/job'
import type { Job } from '../sql/job'
import { readBsonDocs } from './bsonFile'
import { readCsvDocs } from './csv'
import { decodeBson, decodeId, encodeBson } from './bsonCodec'
import { idKey } from './idKey'
import { DocWriter, ImportAbort, MAX_DOC_BYTES } from './importer'
import { peek } from './io'
import type { DocSource } from './io'
import { readJsonDocs } from './json'
import { readXlsxDocs } from './xlsx'

/*
 * Imports done by the app itself (JSON, CSV, Excel and .bson files).
 */

/** Documents read from each of several files before the first is imported. */
const CHECK_DOCS = 100
/** _ids remembered to find the ones a file holds twice. */
const MAX_IDS = 1_000_000

export interface ImportFile {
  source: string
  collection: string
}

export const importFiles = (req: ImportRequest): ImportFile[] => (req.files?.length ? req.files : [{ source: req.source, collection: req.collection }])

export function checkImport(req: ImportRequest): void {
  if (req.dropFirst && req.clearFirst) throw new Error('Choose one: delete the documents, or drop the collection')
  if (req.format === 'bson-folder' || req.format === 'bson-archive') {
    if (!req.source) throw new Error('No source file or folder')
    if (req.bson?.oplogReplay && (req.db || req.bson.nsInclude?.length)) throw new Error('The oplog can only be replayed when the whole dump is restored under its own names')
    if (req.bson?.usersAndRoles && !req.db) throw new Error('Users and roles are restored into one database: enter its name')
    if (req.bson?.preserveUUID && !req.dropFirst) throw new Error('Collection UUIDs can only be kept when the collections are dropped first')
    return
  }
  for (const f of importFiles(req)) {
    if (!f.source) throw new Error('No source file or folder')
    if (!req.db || !f.collection) throw new Error('A target database and collection are required')
  }
}

export function openSource(req: ImportRequest, path: string, signal?: AbortSignal, notes?: LossNotes): DocSource {
  switch (req.format) {
    case 'json':
      return readJsonDocs(path, signal, req.encoding, notes)
    case 'csv':
      return readCsvDocs(path, req.csv ?? { delimiter: ',', columnTypes: {} }, signal, req.encoding)
    case 'xlsx':
      return readXlsxDocs(path, req.xlsx, signal)
    case 'bson':
      return readBsonDocs(path, signal)
    default:
      throw new Error(`Unsupported import format ${req.format}`)
  }
}

/** Reads the beginning of a file; throws when nothing in it can be imported. */
async function checkFile(req: ImportRequest, path: string, signal: AbortSignal): Promise<void> {
  const it = openSource(req, path, signal)[Symbol.asyncIterator]()
  try {
    const { head } = await peek(it, CHECK_DOCS)
    if (head.some((i) => i.doc || i.bytes)) return
    throw new Error(head[0]?.error ?? 'The file holds no documents')
  } catch (e) {
    if (signal.aborted) throw e
    throw new Error(`${basename(path)} cannot be imported, so nothing was changed: ${(e as Error).message}`, { cause: e })
  } finally {
    await it.return?.()
  }
}

const fingerprint = async (path: string): Promise<string> => {
  const s = await fs.stat(path)
  return `${s.size} ${s.mtimeMs}`
}

/**
 * Reads a file from beginning to end before it replaces documents: one that is cut off shows that only at its end.
 * `ids`: the _ids of the files before that go into the same collection. Returns what the log should say.
 */
async function checkWholeFile(job: Job, req: ImportRequest, path: string, ids: Set<string>): Promise<string[]> {
  const name = basename(path)
  const clashStops = (req.mode === 'insert' && req.stopOnError) || req.mode === 'abort'
  const out: string[] = []
  let read = 0
  let bad = 0
  let firstBad = ''
  try {
    const source = openSource(req, path, job.signal)
    for await (const item of source) {
      job.signal.throwIfAborted()
      read++
      let error = item.error
      if (error === undefined) {
        let bytes = item.bytes
        // The server refuses a whole batch for one of these.
        if (bytes) decodeBson(bytes)
        try {
          bytes ??= encodeBson(item.doc!)
          if (bytes.length > MAX_DOC_BYTES) error = `Document #${read} is larger than the 16 MB MongoDB stores`
        } catch (e) {
          error = `Document #${read}: ${(e as Error).message}`
        }
        if (error === undefined && clashStops) {
          const id = decodeId(bytes!)
          if (id !== undefined && ids.size < MAX_IDS) {
            const key = idKey(id)
            if (ids.has(key)) throw new Error(`document #${read} has an _id that came before (${key.slice(0, 80)}), and the import would stop there`)
            ids.add(key)
            if (ids.size === MAX_IDS) out.push(`Only the first ${fmt(MAX_IDS)} _ids were compared to find documents that come twice`)
          }
        }
      }
      if (error !== undefined) {
        bad++
        firstBad ||= error
        if (req.stopOnError) throw new Error(`the import would stop at a record that cannot be read. ${error}`)
      }
      job.update({ message: `Checking ${name}… ${Math.floor(source.progress() * 100)}%` })
    }
    if (bad === read) throw new Error(firstBad || 'The file holds no documents')
  } catch (e) {
    if (job.signal.aborted) throw e
    throw new Error(`${name} cannot be imported, so nothing was changed: ${(e as Error).message}`, { cause: e })
  }
  if (bad) out.push(`${fmt(bad)} of ${fmt(read)} records in ${name} cannot be read and will be missing. The first: ${firstBad}`)
  return out
}

const OPTION_LABELS: [key: string, label: string][] = [
  ['validator', 'validation rules'],
  ['capped', 'size limit (capped)'],
  ['collation', 'collation'],
  ['timeseries', 'time-series settings'],
  ['clusteredIndex', 'clustered index'],
  ['expireAfterSeconds', 'expiry of documents'],
  ['changeStreamPreAndPostImages', 'change stream images'],
  ['storageEngine', 'storage engine settings']
]

/** What is in a collection an import would clear or drop. */
export async function importTargetInfo(client: MongoClient, db: string, coll: string): Promise<ImportTargetInfo> {
  const info = (await client.db(db).listCollections({ name: coll }).toArray())[0] as { type?: ImportTargetInfo['type']; options?: Document } | undefined
  if (!info) return { exists: false, documents: 0, indexes: [], options: [] }
  const c = client.db(db).collection(coll)
  const documents = info.type === 'view' ? 0 : await c.estimatedDocumentCount().catch(() => -1)
  const indexes = info.type === 'view' ? [] : await c.indexes().catch(() => null)
  return {
    exists: true,
    type: info.type ?? 'collection',
    documents,
    indexes: (indexes ?? []).map((i) => i.name!).filter((n) => n !== '_id_'),
    ...(indexes ? {} : { indexesUnknown: true }),
    options: OPTION_LABELS.filter(([k]) => info.options?.[k] !== undefined).map(([, l]) => l)
  }
}

const isMissing = (e: { code?: number; codeName?: string }): boolean => e?.code === 26 || e?.codeName === 'NamespaceNotFound'

/** Deletes the documents, or the whole collection, of an import target and logs what is gone. */
async function emptyTarget(job: Job, client: MongoClient, db: string, coll: string, drop: boolean, history: ChangeBatch | null): Promise<void> {
  const ns = `${db}.${coll}`
  const c = client.db(db).collection(coll)
  if (!drop) {
    const { deletedCount } = await c.deleteMany({})
    if (!deletedCount) return
    history?.marker(`All ${fmt(deletedCount)} documents deleted before import (not recoverable from history)`)
    job.addLog(`Deleted ${plural(deletedCount, 'document')} of ${ns}; its indexes and settings stay`)
    return
  }
  const info = await importTargetInfo(client, db, coll).catch(() => null)
  const definitions = info?.exists === false || info?.type === 'view' ? [] : await c.indexes().catch(() => null)
  // Reading that takes a moment, in which the job can be cancelled.
  job.signal.throwIfAborted()
  await c.drop().catch((e: { code?: number; codeName?: string }) => {
    if (!isMissing(e)) throw e
  })
  const n = info?.documents ?? -1
  history?.marker(`Collection dropped before import${n >= 0 ? ` (${fmt(n)} documents, not recoverable from history)` : ''}`)
  job.addLog(`Dropped ${ns}${n > 0 ? ` with ${plural(n, 'document')}` : ''}`)
  if (info?.options.length) job.addLog(`Lost with ${ns}: ${info.options.join(', ')}`)
  if (!info || !definitions) job.addLog(`The ${info ? 'indexes' : 'settings and indexes'} of ${ns} could not be read before, so this log does not name all that is lost`)
  for (const i of definitions ?? []) {
    if (i.name === '_id_') continue
    const { v: _v, ns: _ns, ...def } = i as Document
    job.addLog(`Lost index of ${ns}: ${JSON.stringify(def)}`)
  }
}

export async function runImport(job: Job, req: ImportRequest, client: MongoClient, recorders?: ChangeRecorders): Promise<string> {
  const files = importFiles(req)
  const replace = req.dropFirst || !!req.clearFirst
  // Nothing is deleted before every file was read to its end; no file of several is imported before all could be opened.
  const checked = new Map<string, string>()
  if (replace) {
    const ids = new Map<string, Set<string>>()
    for (const c of new Set(files.map((f) => f.collection))) {
      if ((await importTargetInfo(client, req.db, c)).type === 'view') throw new Error(`${req.db}.${c} is a view: documents cannot be imported into it, so nothing was changed`)
      ids.set(c, new Set())
    }
    for (const f of files) {
      checked.set(f.source, await fingerprint(f.source).catch(() => ''))
      for (const l of await checkWholeFile(job, req, f.source, ids.get(f.collection)!)) job.addLog(l)
    }
    for (const f of files) if ((await fingerprint(f.source).catch(() => '')) !== checked.get(f.source)) throw new Error(`${basename(f.source)} was changed while it was checked, so nothing was changed in the database`)
  } else if (files.length > 1) {
    for (const f of files) {
      job.update({ message: `Checking ${basename(f.source)}…` })
      await checkFile(req, f.source, job.signal)
    }
  }
  const emptied = new Set<string>()
  const totals = { inserted: 0, updated: 0, skipped: 0, failed: 0 }
  const broken: string[] = []
  for (const f of files) {
    job.signal.throwIfAborted()
    const coll = client.db(req.db).collection(f.collection)
    const history = replace || req.mode === 'upsert' ? (recorders?.forConn(req.connId)?.begin(req.db, f.collection, 'import', `Import ${basename(f.source)}`) ?? null) : null
    if (replace && !emptied.has(f.collection)) {
      emptied.add(f.collection)
      await emptyTarget(job, client, req.db, f.collection, req.dropFirst, history)
    }
    try {
      await importFile(job, req, f, coll, history, totals, files.length > 1)
    } catch (e) {
      if (files.length === 1 || req.stopOnError || job.signal.aborted || e instanceof ImportAbort) throw e
      broken.push(basename(f.source))
      job.problems++
      job.addLog(`${basename(f.source)} was not imported completely: ${(e as Error).message}`)
    }
  }
  const done = totals.inserted + totals.updated + totals.skipped + totals.failed
  job.update({ done, total: done })
  if (broken.length) throw new Error(`${broken.length} of ${files.length} files not imported completely: ${broken.join(', ')}`)
  const where = files.length === 1 ? `${req.db}.${files[0].collection}` : `${req.db} from ${files.length} files`
  const summary = `Imported into ${where}: ${countsText(req, totals)}`
  if (files.length > 1) job.addLog(summary)
  return summary
}

function countsText(req: ImportRequest, t: { inserted: number; updated: number; skipped: number; failed: number }): string {
  const parts = [`${fmt(t.inserted)} inserted`]
  if (req.mode === 'upsert') parts.push(`${fmt(t.updated)} replaced`)
  if (t.skipped) parts.push(`${fmt(t.skipped)} skipped (their _id exists)`)
  if (t.failed) parts.push(`${fmt(t.failed)} failed`)
  return parts.join(', ')
}

async function importFile(job: Job, req: ImportRequest, f: ImportFile, coll: Collection<Document>, history: ChangeBatch | null, totals: { inserted: number; updated: number; skipped: number; failed: number }, several: boolean): Promise<void> {
  const ns = `${req.db}.${f.collection}`
  const name = several ? `${basename(f.source)}: ` : ''
  const notes = new LossNotes()
  const writer = new DocWriter(coll, req.mode, req.stopOnError, (l) => job.addLog(name + l), req.mode === 'upsert' ? history : null, { bypassValidation: req.bypassValidation, notes })
  const source = openSource(req, f.source, job.signal, notes)
  const before = totals.inserted + totals.updated + totals.skipped + totals.failed
  const remarked = new Set<string>()
  const remarks = (): void => {
    for (const r of source.remarks?.() ?? []) {
      if (remarked.has(r)) continue
      remarked.add(r)
      job.addLog(name + r)
    }
  }
  const progress = (): void => job.update({ done: before + writer.processed, message: `Importing ${several ? `${basename(f.source)} ` : ''}into ${ns}… ${Math.floor(source.progress() * 100)}% of the file read` })
  let first = true
  let stopped: ImportAbort | null = null
  try {
    for await (const item of source) {
      job.signal.throwIfAborted()
      if (first) remarks()
      first = false
      await writer.item(item)
      progress()
    }
    await writer.flush()
  } catch (e) {
    // What was read before the file turned out to be damaged is still written.
    if (!(e instanceof ImportAbort) && !job.signal.aborted) await writer.flush().catch(() => {})
    if (!(e instanceof ImportAbort)) {
      job.addLog(`${name}${job.signal.aborted ? 'Cancelled' : 'Stopped'} after ${plural(writer.processed, 'document')}`)
      throw e
    }
    stopped = e
  } finally {
    totals.inserted += writer.inserted
    totals.updated += writer.updated
    totals.skipped += writer.skipped
    totals.failed += writer.failed
    job.problems += writer.failed + notes.problems
    remarks()
    for (const l of notes.lines()) job.addLog(name + l)
  }
  if (writer.refused && !req.bypassValidation) job.addLog(`${name}${plural(writer.refused, 'document')} refused by the validation rules of ${ns}`)
  job.addLog(`Imported ${several ? `${basename(f.source)} ` : ''}into ${ns}: ${countsText(req, writer)}`)
  if (stopped) throw new ImportAbort(`Stopped on error: ${stopped.message}`)
}
