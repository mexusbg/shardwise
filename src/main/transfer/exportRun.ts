import { basename, join } from 'path'
import type { Document, Filter, MongoClient } from 'mongodb'
import type { CollectionInfo, Doc, ExportRequest, TransferFormat } from '@shared/api'
import { ejsonText } from '@shared/bsonText'
import { FieldFinder } from '@shared/delimited'
import { expandNames, hasCounter, safeFileName, withCounter } from '@shared/fileNames'
import { LossNotes } from '@shared/lossNotes'
import type { ODoc } from '@shared/orderedDoc'
import { collationOption, hintOption, listCollections } from '../mongo/ops'
import { fmt, plural } from '../sql/job'
import type { Job } from '../sql/job'
import { decodeBson, decodeId, idText } from './bsonCodec'
import { createBsonSink } from './bsonFile'
import { createCsvSink } from './csv'
import type { DocSink } from './io'
import { createJsonSink } from './json'
import { incrementalWindow } from './marks'
import type { ExportMarks, MarkKey, Position } from './marks'
import { readRaw } from './reader'
import type { ReadSpec } from './reader'
import { OutputFiles, pathExists } from './target'
import type { OutputFile } from './target'
import { createXlsxSink } from './xlsx'

/*
 * Exports written by the app itself (JSON, CSV, Excel and .bson files).
 */

/** Documents sampled to discover CSV / Excel columns when no fields are given. */
const FIELD_SAMPLE = 1000
/** Damaged or unusual documents named in the log before we only count them. */
const MAX_LOGGED = 50
const MAX_NAMED_FIELDS = 12

const EXTENSIONS: Record<TransferFormat, string> = { json: 'json', csv: 'csv', xlsx: 'xlsx', bson: 'bson', 'bson-folder': '', 'bson-archive': 'archive' }

export interface ExportSource {
  db: string
  coll: string
  /** Only a plain collection can be read in _id order cheaply and go on after a broken connection. */
  plain: boolean
}

export interface ExportContext {
  client: MongoClient
  connection: string
  configId: string
  marks: ExportMarks
  /** Unfinished files, removed when the app quits. */
  track: (files: OutputFiles) => void
  taskId?: string
}

export function checkExport(req: ExportRequest, taskId?: string): void {
  if (!req.target) throw new Error('No target file or folder')
  if (!req.collections.length && !req.moreDatabases?.length && !req.bson?.wholeServer) throw new Error('No collection selected')
  const tool = req.format === 'bson-folder' || req.format === 'bson-archive'
  const single = req.collections.length === 1 && !req.moreDatabases?.length
  if (req.pipeline) {
    if (tool) throw new Error('mongodump cannot export the result of an aggregation: choose JSON, CSV, Excel or a .bson file')
    if (!single) throw new Error('An aggregation result is exported on its own')
    if (req.pipeline.stages.some((s) => '$out' in s || '$merge' in s)) throw new Error('This pipeline writes to a collection ($out or $merge). Remove that stage to export its result.')
  }
  if (req.incremental) {
    if (tool || req.pipeline) throw new Error('An incremental export works for collections in JSON, CSV, Excel or .bson files only')
    if (!req.incremental.field.trim()) throw new Error('Choose the field an incremental export goes by')
    if (req.query?.skip || req.query?.limit) throw new Error('An incremental export cannot skip or limit documents: the ones left out would never be exported')
    if (!taskId) throw new Error('An incremental export keeps its position in a saved task: save it as a task and run that')
  }
  if (!tool) return
  if (req.bson?.usersAndRoles && (req.bson.wholeServer || (single && req.query))) throw new Error('Users and roles can be added to the dump of a whole database only')
  if (req.bson?.oplog && !req.bson.wholeServer) throw new Error('The oplog can be added to a dump of the whole server only')
}

/** Users who may read only some collections can list them by name. */
export async function collectionsOf(client: MongoClient, db: string): Promise<CollectionInfo[]> {
  return listCollections(client, db).catch(async () => {
    const list = await client.db(db).listCollections({}, { nameOnly: true, authorizedCollections: true }).toArray()
    return list.map((c) => ({ name: c.name, type: (c.type ?? 'collection') as CollectionInfo['type'] }))
  })
}

/** What an export cannot find: a collection that is gone reads like an empty one and would replace the last good file. */
export function missingText(db: string, wanted: string[], infos: CollectionInfo[]): string | null {
  if (!infos.length && !wanted.length) return `Database ${db} does not exist or has no collections, so no file was written`
  const missing = wanted.filter((c) => !infos.some((i) => i.name === c))
  if (!missing.length) return null
  return `${missing.map((c) => `${db}.${c}`).join(', ')} ${missing.length === 1 ? 'does' : 'do'} not exist, so no file was written`
}

/** Collections of the request, the ones of further databases as they are now. */
export async function exportSources(client: MongoClient, req: ExportRequest, log: (line: string) => void = () => {}): Promise<ExportSource[]> {
  const out: ExportSource[] = []
  if (req.collections.length) {
    // An aggregation can also run on the database.
    const named = req.collections.filter(Boolean)
    const infos = named.length ? await collectionsOf(client, req.db) : []
    const missing = named.length ? missingText(req.db, named, infos) : null
    if (missing) throw new Error(missing)
    const plain = new Set(infos.filter((i) => i.type === 'collection').map((i) => i.name))
    out.push(...req.collections.map((coll) => ({ db: req.db, coll, plain: plain.has(coll) })))
  }
  for (const db of new Set(req.moreDatabases ?? [])) {
    if (db === req.db && req.collections.length) continue
    const all = await collectionsOf(client, db)
    const missing = missingText(db, [], all)
    if (missing) throw new Error(missing)
    const infos = all.filter((i) => !i.name.startsWith('system.'))
    const views = infos.filter((i) => i.type === 'view')
    if (views.length) log(`Note: views of ${db} are not exported: ${views.map((v) => v.name).join(', ')}`)
    out.push(...infos.filter((i) => i.type !== 'view').map((i) => ({ db, coll: i.name, plain: i.type === 'collection' })))
  }
  return out
}

export const writesFolder = (req: ExportRequest): boolean => req.collections.length !== 1 || !!req.moreDatabases?.length

/** Works out the final file names; `files` decides about names that are taken. */
export class ExportNames {
  private folders = new Map<string, string>()

  constructor(
    private req: ExportRequest,
    private connection: string,
    private files: OutputFiles,
    private now: Date
  ) {}

  private context(s: { db: string; coll: string }): Parameters<typeof expandNames>[1] {
    return { now: this.now, connection: this.connection, database: s.db, collection: s.coll }
  }

  /** The counter of a folder name is the same for every file of the export. */
  private async folder(template: string): Promise<string> {
    if (!hasCounter(template)) return template
    let path = this.folders.get(template)
    if (!path) {
      let n = 1
      while (await pathExists(withCounter(template, n))) n++
      path = withCounter(template, n)
      this.folders.set(template, path)
    }
    return path
  }

  async file(s: { db: string; coll: string }): Promise<string> {
    const c = this.context(s)
    if (!writesFolder(this.req)) return this.files.claim(expandNames(this.req.target, c))
    const folder = await this.folder(expandNames(this.req.target, c))
    const name = safeFileName(expandNames(this.req.fileName?.trim() || '{collection}', c))
    const sub = this.req.moreDatabases?.length ? safeFileName(s.db) : ''
    return this.files.claim(join(folder, sub, `${name}.${EXTENSIONS[this.req.format]}`))
  }

  /** Target of a mongodump run: the folder itself, or an archive file. */
  async dump(db: string): Promise<string> {
    const template = expandNames(this.req.target, this.context({ db, coll: this.req.collections.length === 1 ? this.req.collections[0] : 'all' }))
    if (this.req.format === 'bson-folder') return this.folder(template)
    if (!this.req.moreDatabases?.length) return this.files.claim(template)
    const name = safeFileName(expandNames(this.req.fileName?.trim() || '{database}', this.context({ db, coll: 'all' })))
    return this.files.claim(join(await this.folder(template), `${name}.archive${this.req.bson?.gzip ? '.gz' : ''}`))
  }
}

/** Keeps an incremental export from replacing the file with the earlier documents. */
export const ifExistsOf = (req: ExportRequest): 'overwrite' | 'number' | 'fail' => (req.incremental && (req.ifExists ?? 'overwrite') === 'overwrite' ? 'number' : (req.ifExists ?? 'overwrite'))

/** Errors of the disk or the stream end the export, others belong to one document. */
const isFileError = (e: unknown): boolean => typeof (e as { code?: unknown }).code === 'string'

async function countFor(client: MongoClient, s: ExportSource, spec: ReadSpec): Promise<number> {
  const c = client.db(s.db).collection(s.coll)
  const filter = (spec.filter ?? {}) as Filter<Document>
  if (!Object.keys(filter).length && !spec.skip && !spec.limit) return c.estimatedDocumentCount()
  return c.countDocuments(filter, { skip: spec.skip || undefined, limit: spec.limit || undefined, collation: collationOption(spec.collation), ...hintOption(spec.hint) })
}

export async function runExport(job: Job, req: ExportRequest, ctx: ExportContext): Promise<string> {
  const { client } = ctx
  const log = (l: string): void => job.addLog(l)
  const query = req.collections.length === 1 && !req.moreDatabases?.length ? req.query : undefined
  // Checked before any file is written; matching and sort order follow the query tab's collation.
  collationOption(query?.collation)
  collationOption(req.pipeline?.collation)

  const sources = await exportSources(client, req, log)
  const files = new OutputFiles(ifExistsOf(req), (line, problem) => {
    log(line)
    if (problem) job.problems++
  })
  ctx.track(files)
  const names = new ExportNames(req, ctx.connection, files, new Date())
  const base: ReadSpec = req.pipeline ? { pipeline: req.pipeline } : { ...query }

  if (!req.pipeline && !req.incremental) {
    const totals = await Promise.all(sources.map((s) => countFor(client, s, base).catch(() => null)))
    // One count that failed leaves the total unknown.
    job.update({ total: totals.reduce((a, b) => (a === null || b === null ? null : a + b), 0) ?? undefined, done: 0 })
  }

  let exported = 0
  let nothingNew = 0
  /** An incremental export names its files only when all are complete, together with the new positions. */
  const waiting: { file: OutputFile; n: number; s: ExportSource }[] = []
  const marks: { key: MarkKey; at: Position }[] = []
  const finish = async (file: OutputFile, n: number, s: ExportSource): Promise<void> => {
    const path = await files.commit(file)
    job.files.push(path)
    log(`Exported ${plural(n, 'document')} from ${label(s)} to ${path}`)
  }
  try {
    for (const s of sources) {
      job.signal.throwIfAborted()
      job.update({ message: `Exporting ${label(s)}…` })
      const spec: ReadSpec = { ...base }
      if (req.incremental) {
        const inc = { ...req.incremental, field: req.incremental.field.trim() }
        const key: MarkKey = { configId: ctx.configId, ns: label(s), field: inc.field, filter: spec.filter ?? {}, collation: spec.collation }
        const w = await incrementalWindow(client.db(s.db).collection(s.coll), key.filter, spec.collation, inc, ctx.marks.get(ctx.taskId!, key))
        for (const n of w.notes) log(`${label(s)}: ${n}`)
        job.problems += w.unreachable
        if (!w.filter) {
          log(`${label(s)}: nothing new`)
          nothingNew++
          continue
        }
        marks.push({ key, at: w.mark! })
        spec.filter = w.filter
        if (inc.field === '_id' && !spec.sort) spec.sort = { _id: 1 }
        job.update({ total: (job.total ?? 0) + (await countFor(client, s, spec).catch(() => 0)) })
      } else if (req.resume && s.plain && !req.pipeline && !Object.keys(spec.filter ?? {}).length && !Object.keys(spec.sort ?? {}).length && !spec.skip && !spec.limit) {
        spec.sort = { _id: 1 }
      }
      const path = await names.file(s)
      const file = await files.open(path)
      let n: number
      try {
        n = await writeOne(job, req, ctx, s, spec, file.temp, exported)
        // Dropping a collection can end the read without an error.
        if (s.coll && !(await isThere(client, s))) throw new Error(`${label(s)} was dropped during the export, so its file was not written`)
      } catch (e) {
        await files.discard(file)
        throw e
      }
      exported += n
      if (req.incremental) waiting.push({ file, n, s })
      else await finish(file, n, s)
    }
    for (const w of waiting) await finish(w.file, w.n, w.s)
    if (marks.length) await ctx.marks.save(ctx.taskId!, marks)
  } finally {
    files.discardAllSync()
  }
  job.update({ done: exported, total: exported })
  if (req.incremental && nothingNew === sources.length) return 'Nothing new since the last export: no file written'
  return `Exported ${plural(exported, 'document')}`
}

const isThere = async (client: MongoClient, s: ExportSource): Promise<boolean> =>
  client
    .db(s.db)
    .listCollections({ name: s.coll }, { nameOnly: true, authorizedCollections: true })
    .toArray()
    .then(
      (l) => l.length > 0,
      () => true
    )

const label = (s: { db: string; coll: string }): string => (s.coll ? `${s.db}.${s.coll}` : s.db)

/** Exports one source to `path`; returns the number of documents written. */
async function writeOne(job: Job, req: ExportRequest, ctx: ExportContext, s: ExportSource, spec: ReadSpec, path: string, before: number): Promise<number> {
  const notes = new LossNotes()
  let current: Buffer | null = null
  notes.where = () => (current ? idText(decodeId(current), (v) => ejsonText(v, { relaxed: true, pretty: false })) : undefined)
  const read = (): AsyncGenerator<Buffer> => readRaw(ctx.client, s.db, s.coll, spec, { signal: job.signal, log: (l) => job.addLog(l) })
  let n = 0
  let failed = 0
  const reject = (e: unknown): void => {
    if (failed++ < MAX_LOGGED) job.addLog(`${label(s)}: ${notes.where() ?? 'a document'} is left out: ${(e as Error).message}`)
    else if (failed === MAX_LOGGED + 1) job.addLog('Too many documents left out; further ones are counted but not listed.')
  }

  const tabular = req.format === 'csv' || req.format === 'xlsx'
  const options = req.format === 'csv' ? req.csv : req.format === 'xlsx' ? req.xlsx : undefined
  let fields = options?.fields ?? []
  /** Columns were taken from the documents: watch for fields that come later. */
  const finder = tabular && !fields.length ? new FieldFinder() : null
  const head: { bytes: Buffer; doc: ODoc }[] = []
  const it = read()
  let sink: DocSink | null = null
  try {
    if (finder && options?.allFields) {
      job.update({ message: `Looking for the fields of ${label(s)}…` })
      for await (const bytes of read()) {
        try {
          finder.add(decodeBson(bytes))
        } catch {
          // Reported when the document is exported.
        }
      }
      job.update({ message: `Exporting ${label(s)}…` })
    }
    const sample = tabular && (finder || req.xlsx?.width === 'auto') ? FIELD_SAMPLE : 0
    while (head.length < sample) {
      const r = await it.next()
      if (r.done) break
      current = r.value
      try {
        const doc = decodeBson(r.value, notes)
        if (!options?.allFields) finder?.add(doc)
        head.push({ bytes: r.value, doc })
      } catch (e) {
        reject(e)
      }
    }
    if (finder) {
      fields = finder.fields()
      if (!fields.length) fields = ['_id']
    }
    sink = createSink(job, req, path, s, fields, head.map((h) => h.doc), notes)
    const write = async (bytes: Buffer, known?: ODoc): Promise<void> => {
      job.signal.throwIfAborted()
      current = bytes
      try {
        if (req.format === 'bson') await sink!.write({}, bytes)
        else {
          const doc = known ?? decodeBson(bytes, notes)
          if (!known && !options?.allFields) finder?.add(doc)
          await sink!.write(doc, bytes)
        }
        n++
      } catch (e) {
        if (isFileError(e) || job.signal.aborted) throw e
        reject(e)
      }
      job.update({ done: before + n })
    }
    for (const h of head) await write(h.bytes, h.doc)
    head.length = 0
    for (;;) {
      const r = await it.next()
      if (r.done) break
      await write(r.value)
    }
    await sink.close()
  } catch (e) {
    await sink?.destroy()
    throw e
  } finally {
    await it.return(undefined).catch(() => {})
  }

  if (finder) {
    const have = new Set(fields)
    const late = finder.fields().filter((f) => !have.has(f))
    if (late.length) {
      job.problems += late.length
      job.addLog(
        `${label(s)}: ${plural(late.length, 'field')} not in the file, because the first ${fmt(FIELD_SAMPLE)} documents do not have ${late.length === 1 ? 'it' : 'them'}: ${late.slice(0, MAX_NAMED_FIELDS).join(', ')}${late.length > MAX_NAMED_FIELDS ? ` and ${fmt(late.length - MAX_NAMED_FIELDS)} more` : ''}. Choose the fields, or let the export look through every document first.`
      )
    }
    if (finder.dotted.size) notes.add('dottedNames', finder.dotted.size)
  }
  for (const l of notes.lines()) job.addLog(l)
  if (failed) job.addLog(`${label(s)}: ${plural(failed, 'document')} left out`)
  job.problems += notes.problems + failed
  return n
}

function createSink(job: Job, req: ExportRequest, path: string, s: ExportSource, fields: string[], sample: Doc[] | ODoc[], notes: LossNotes): DocSink {
  switch (req.format) {
    case 'json':
      return createJsonSink(path, req.json ?? { flavor: 'relaxed', layout: 'lines', pretty: false }, notes)
    case 'csv':
      return createCsvSink(path, { ...req.csv, delimiter: req.csv?.delimiter ?? ',', header: req.csv?.header ?? true, fields }, notes)
    case 'xlsx':
      return createXlsxSink(path, fields, s.coll || basename(req.target).replace(/\.[^.]*$/, ''), { ...req.xlsx, sample, onSheet: (name) => job.addLog(`The sheet is full: going on in "${name}"`) }, notes)
    case 'bson':
      return createBsonSink(path)
    default:
      throw new Error(`Unsupported export format ${req.format}`)
  }
}

