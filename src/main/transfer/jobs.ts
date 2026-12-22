import { randomUUID } from 'crypto'
import { promises as fs, rmSync } from 'fs'
import { tmpdir } from 'os'
import { basename, dirname, join } from 'path'
import type { Document, Filter, MongoClient } from 'mongodb'
import type { ConnectionConfig } from '@shared/connection'
import type { AppSettings, ClipboardFile, ExportMark, ExportRequest, FilePreview, ImportRequest, ImportTargetInfo, JobProgress, PreviewOptions, ToolsStatus, TransferFormat } from '@shared/api'
import { normDelimiter, sniffDelimiter } from '@shared/delimited'
import { collationOption } from '../mongo/ops'
import type { PortForward, Tunnel } from '../mongo/sshTunnel'
import type { ChangeRecorders } from '../changes/recorder'
import { fmt, Job, plural } from '../sql/job'
import { isGzip, previewBson } from './bsonFile'
import { previewCsv } from './csv'
import { checkDump, checkGzip, dumpIsGzip, plainNamespace } from './dumpCheck'
import type { DumpContents } from './dumpCheck'
import { checkExport, collectionsOf, ExportNames, exportSources, missingText, ifExistsOf, runExport, writesFolder } from './exportRun'
import { checkImport, importFiles, importTargetInfo, runImport } from './importRun'
import { DocSplitter, parseOrdered } from './jsonFormat'
import { previewJson } from './json'
import { ExportMarks } from './marks'
import { moveTree, OutputFiles, pathExists } from './target'
import { previewXlsx } from './xlsx'
import {
  archiveNamespaces,
  assertToolsVersion,
  dumpArgs,
  dumpFolderLayout,
  firstHost,
  locateTools,
  parseToolLine,
  queryFileText,
  restoreArgs,
  restoredNamespaces,
  runTool,
  toolConnection,
  toolPath,
  toolVersion
} from './bsonTools'
import type { LocatedTools, RestorePlan } from './bsonTools'
import { downloadTools as fetchTools } from './toolsDownload'

/** What Transfers needs from the connection manager (ConnectionManager satisfies it). */
export interface TransferConnections {
  get(connId: string): MongoClient
  config(connId: string): ConnectionConfig
  tunnelFor(connId: string): Tunnel | undefined
}

/** What Transfers needs from the settings store (Store satisfies it). */
export interface TransferSettings {
  getSettings(): Promise<AppSettings>
}

/** Job id used for the progress events of `downloadTools()`. */
export const DOWNLOAD_JOB_ID = 'download-tools'

/** Clipboard text longer than this is refused; the clipboard is not made for it. */
const MAX_CLIPBOARD = 256 * 1024 * 1024

const FORMAT_LABELS: Record<TransferFormat, string> = {
  json: 'JSON',
  csv: 'CSV',
  xlsx: 'Excel',
  bson: '.bson',
  'bson-folder': 'BSON (mongodump folder)',
  'bson-archive': 'BSON (mongodump archive)'
}

export { safeFileName } from '@shared/fileNames'

const isAbort = (e: unknown, signal: AbortSignal): boolean => signal.aborted || (e as Error)?.name === 'AbortError'

export class Transfers {
  private jobs = new Map<string, Job>()
  private downloading: Promise<string> | null = null
  /** Temporary folders that may hold secrets (tools config); removed synchronously on quit. */
  private tempDirs = new Set<string>()
  /** Folders of clipboard contents, removed after their import. */
  private clipboardDirs = new Set<string>()
  /** Exports with unfinished files. */
  private outputs = new Set<OutputFiles>()
  private marks: ExportMarks
  private closed = false

  constructor(
    private mgr: TransferConnections,
    private store: TransferSettings,
    private userData: string,
    private emit: (p: JobProgress) => void,
    /** mongodump / mongorestore shipped with the app (extraResources). */
    private bundledToolsDir = '',
    private recorders?: ChangeRecorders
  ) {
    this.marks = new ExportMarks(userData)
  }

  private get toolsRoot(): string {
    return join(this.userData, 'tools')
  }

  // -------------------------------------------------------------------------
  // Tools
  // -------------------------------------------------------------------------

  private async locate(): Promise<LocatedTools | null> {
    const settings = await this.store.getSettings()
    return locateTools(settings.toolsPath ?? '', this.toolsRoot, process.env.PATH ?? '', this.bundledToolsDir)
  }

  async toolsStatus(): Promise<ToolsStatus> {
    const t = await this.locate()
    if (!t) return { found: false }
    const version = await toolVersion(t.dir).catch(() => undefined)
    return { found: true, dir: t.dir, version, source: t.source }
  }

  /** Download the official MongoDB Database Tools; progress is emitted under job id `download-tools`. */
  downloadTools(): Promise<string> {
    if (this.downloading) return this.downloading
    const job = new Job(DOWNLOAD_JOB_ID, 'Download MongoDB Database Tools', this.emit)
    this.jobs.set(job.id, job)
    this.downloading = (async () => {
      try {
        const dir = await fetchTools(
          this.toolsRoot,
          (p) => job.update({ done: p.received, total: p.total, message: p.message }),
          job.signal
        )
        job.update({ message: `Installed in ${dir}` })
        job.addLog(`MongoDB Database Tools installed in ${dir}`)
        job.finish('done')
        return dir
      } catch (e) {
        if (isAbort(e, job.signal)) job.finish('cancelled')
        else job.finish('error', (e as Error).message)
        throw e
      } finally {
        this.jobs.delete(job.id)
        this.downloading = null
      }
    })()
    return this.downloading
  }

  private async requireTools(): Promise<{ dir: string; version?: string }> {
    const t = await this.locate()
    if (!t) {
      throw new Error('MongoDB Database Tools (mongodump / mongorestore) were not found. Download them or set their folder in Settings.')
    }
    const version = await toolVersion(t.dir).catch(() => undefined)
    assertToolsVersion(version)
    return { dir: t.dir, version }
  }

  // -------------------------------------------------------------------------
  // Preview
  // -------------------------------------------------------------------------

  async preview(format: TransferFormat, source: string, opts: PreviewOptions = {}): Promise<FilePreview> {
    switch (format) {
      case 'json':
        return previewJson(source, 20, opts.encoding)
      case 'csv':
        return previewCsv(source, opts.csv ?? { delimiter: opts.delimiter ?? ',', columnTypes: {} }, 20, opts.encoding)
      case 'xlsx':
        return previewXlsx(source, opts.xlsx ?? { sheet: opts.sheet, columnTypes: {} })
      case 'bson':
        return previewBson(source)
      case 'bson-folder': {
        const l = await dumpFolderLayout(source)
        return { columns: [], sample: [], namespaces: l.namespaces, hasUsers: l.hasUsers, hasOplog: l.hasOplog, gzip: await dumpIsGzip(source, false) }
      }
      case 'bson-archive':
        return { columns: [], sample: [], namespaces: (await archiveNamespaces(source)).filter((ns) => !ns.startsWith('.')), gzip: await dumpIsGzip(source, true) }
    }
  }

  /** Clipboard text as a temporary file, with a guess what it is: JSON, or a table (a copied Excel range is one). */
  async clipboardFile(text: string): Promise<ClipboardFile | null> {
    if (!text.trim()) return null
    if (text.length > MAX_CLIPBOARD) throw new Error('The clipboard holds more than 256 MB of text: save it as a file and import that')
    let format: 'json' | 'csv' = 'csv'
    if (/^\s*[[{]/.test(text)) {
      if (this.firstDocument(text)) format = 'json'
    }
    const dir = await fs.mkdtemp(join(tmpdir(), 'shardwise-clipboard-'))
    this.clipboardDirs.add(dir)
    const path = join(dir, `clipboard.${format}`)
    await fs.writeFile(path, text, { encoding: 'utf8', mode: 0o600 })
    const delimiter = sniffDelimiter(text.slice(0, 100_000))
    return { path, format, delimiter: normDelimiter(delimiter), bytes: Buffer.byteLength(text) }
  }

  /** True when the text begins with a document or a list of documents. */
  private firstDocument(text: string): boolean {
    const splitter = new DocSplitter()
    try {
      for (const part of splitter.push(text)) {
        parseOrdered(part.text)
        return true
      }
    } catch {
      // Not JSON.
    }
    return false
  }

  importTargetInfo(connId: string, db: string, coll: string): Promise<ImportTargetInfo> {
    return importTargetInfo(this.mgr.get(connId), db, coll)
  }

  exportMarks(taskId: string): ExportMark[] {
    return this.marks.list(taskId)
  }

  resetExportMarks(taskId: string): Promise<void> {
    return this.marks.reset(taskId)
  }

  // -------------------------------------------------------------------------
  // Jobs
  // -------------------------------------------------------------------------

  private start(title: string, run: (job: Job) => Promise<string>): string {
    const job = new Job(randomUUID(), title, this.emit)
    this.jobs.set(job.id, job)
    job.update({ message: 'Starting…' })
    void (async () => {
      try {
        const message = await run(job)
        job.update({ message })
        job.finish(job.signal.aborted ? 'cancelled' : 'done')
      } catch (e) {
        if (isAbort(e, job.signal)) {
          job.update({ message: 'Cancelled' })
          job.finish('cancelled')
        } else {
          const msg = (e as Error)?.message || String(e)
          job.update({ message: msg })
          job.finish('error', msg)
        }
      } finally {
        this.jobs.delete(job.id)
      }
    })()
    return job.id
  }

  cancel(jobId: string): void {
    this.jobs.get(jobId)?.ctrl.abort()
  }

  cancelAll(): void {
    for (const j of this.jobs.values()) j.ctrl.abort()
  }

  /** Cancel every job and remove its temporary files synchronously (call on app quit). */
  cleanupSync(): void {
    this.closed = true
    this.cancelAll()
    for (const o of this.outputs) o.discardAllSync()
    for (const dir of [...this.tempDirs, ...this.clipboardDirs]) {
      try {
        rmSync(dir, { recursive: true, force: true })
        this.tempDirs.delete(dir)
        this.clipboardDirs.delete(dir)
      } catch {
        // best effort
      }
    }
  }

  /** Run `fn` with a private temporary folder that is always removed afterwards. */
  private async withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await fs.mkdtemp(join(tmpdir(), 'shardwise-'))
    if (this.closed) {
      rmSync(dir, { recursive: true, force: true })
      throw new DOMException('Cancelled', 'AbortError')
    }
    this.tempDirs.add(dir)
    try {
      return await fn(dir)
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).then(
        () => this.tempDirs.delete(dir),
        () => {}
      )
    }
  }

  // -------------------------------------------------------------------------
  // Export
  // -------------------------------------------------------------------------

  /** `taskId`: the saved task that runs the export; it keeps the position of incremental ones. */
  startExport(req: ExportRequest, taskId?: string): string {
    checkExport(req, taskId)
    this.mgr.get(req.connId) // fail fast when not connected
    const more = req.moreDatabases?.length ?? 0
    const main = req.bson?.wholeServer
      ? 'the whole server'
      : req.pipeline
        ? `aggregation on ${req.db}${req.collections[0] ? `.${req.collections[0]}` : ''}`
        : req.collections.length === 1
          ? `${req.db}.${req.collections[0]}`
          : req.collections.length
            ? `${req.db} (${req.collections.length} collections)`
            : ''
    const what = more && !req.bson?.wholeServer ? [main, `${more} ${main ? 'more ' : ''}database${more === 1 ? '' : 's'}`].filter(Boolean).join(' and ') : main
    const title = `Export ${what} → ${FORMAT_LABELS[req.format]}`
    if (req.format === 'bson-folder' || req.format === 'bson-archive') return this.start(title, (job) => this.withOutputs((track) => this.runDump(job, req, track)))
    return this.start(title, (job) =>
      this.withOutputs((track) =>
        runExport(job, req, { client: this.mgr.get(req.connId), connection: this.mgr.config(req.connId).name, configId: this.mgr.config(req.connId).id, marks: this.marks, track, taskId })
      )
    )
  }

  private async withOutputs<T>(fn: (track: (o: OutputFiles) => void) => Promise<T>): Promise<T> {
    let mine: OutputFiles | undefined
    try {
      return await fn((o) => {
        mine = o
        this.outputs.add(o)
      })
    } finally {
      if (mine) this.outputs.delete(mine)
    }
  }

  /** The files an export would write now. */
  async previewExportTarget(req: ExportRequest): Promise<{ path: string; exists: boolean }[]> {
    if (!req.target) return []
    const files = new OutputFiles(ifExistsOf(req) === 'fail' ? 'overwrite' : ifExistsOf(req))
    const names = new ExportNames(req, this.mgr.config(req.connId).name, files, new Date())
    let paths: string[]
    if (req.format === 'bson-folder' || req.format === 'bson-archive') {
      paths = []
      for (const db of this.dumpDatabases(req)) {
        const path = await names.dump(db)
        if (!paths.includes(path)) paths.push(path)
      }
    } else {
      paths = []
      for (const s of await exportSources(this.mgr.get(req.connId), req)) paths.push(await names.file(s))
    }
    return Promise.all(paths.map(async (path) => ({ path, exists: await pathExists(path) })))
  }

  // -------------------------------------------------------------------------
  // Import
  // -------------------------------------------------------------------------

  startImport(req: ImportRequest): string {
    checkImport(req)
    this.mgr.get(req.connId)
    const bson = req.format === 'bson-folder' || req.format === 'bson-archive'
    const files = importFiles(req)
    const source = files.length === 1 ? (this.isClipboard(files[0].source) ? 'clipboard' : basename(files[0].source)) : `${files.length} files`
    const target = bson ? req.db || 'original databases' : files.length === 1 ? `${req.db}.${files[0].collection}` : req.db
    const title = `Import ${source} → ${target}`
    if (bson) return this.start(title, (job) => this.runRestore(job, req))
    return this.start(title, async (job) => {
      try {
        return await runImport(job, req, this.mgr.get(req.connId), this.recorders)
      } finally {
        for (const f of files) await this.forgetClipboard(f.source)
      }
    })
  }

  private isClipboard(path: string): boolean {
    return this.clipboardDirs.has(dirname(path))
  }

  private async forgetClipboard(path: string): Promise<void> {
    if (!this.isClipboard(path)) return
    const dir = dirname(path)
    await fs.rm(dir, { recursive: true, force: true }).then(
      () => this.clipboardDirs.delete(dir),
      () => {}
    )
  }

  // -------------------------------------------------------------------------
  // BSON via mongodump / mongorestore
  // -------------------------------------------------------------------------

  /**
   * Run a tool job with its connection arguments: a temporary --config file (password) and, over SSH, a
   * local port forward. Both are removed when `fn` settles.
   */
  private withToolConn<T>(job: Job, connId: string, version: string | undefined, fn: (args: string[], tmp: string) => Promise<T>): Promise<T> {
    return this.withTempDir(async (tmp) => {
      const cfg = this.mgr.config(connId)
      let fwd: PortForward | undefined
      try {
        // SSH tunnel or proxy bridge: the tools cannot use SOCKS, so they get a local port forward.
        const tunnel = this.mgr.tunnelFor(connId)
        if (cfg.ssh.enabled && !tunnel) throw new Error('The SSH tunnel of this connection is not open')
        if (tunnel) {
          const target = await firstHost(cfg)
          fwd = await tunnel.forwardPort(target.host, target.port)
          const via = tunnel.kind === 'proxy' ? 'proxy' : 'SSH'
          job.addLog(`Using ${via} port forward 127.0.0.1:${fwd.port} → ${target.host}:${target.port} (direct connection to that host only)`)
        }
        job.signal.throwIfAborted()
        const args = await toolConnection(cfg, { dir: tmp, localPort: fwd?.port, toolVersion: version })
        return await fn(args, tmp)
      } finally {
        fwd?.close()
      }
    })
  }

  /** One mongodump run per database ('' = the whole server). */
  private dumpDatabases(req: ExportRequest): string[] {
    if (req.bson?.wholeServer) return ['']
    return [...new Set([...(req.collections.length ? [req.db] : []), ...(req.moreDatabases ?? [])])]
  }

  private async runDump(job: Job, req: ExportRequest, track: (o: OutputFiles) => void): Promise<string> {
    const tools = await this.requireTools()
    const client = this.mgr.get(req.connId)
    const archive = req.format === 'bson-archive'
    const query = writesFolder(req) ? undefined : req.query
    const filter = query?.filter && Object.keys(query.filter).length ? query.filter : undefined
    if (query && (query.sort || query.projection || query.skip || query.limit)) {
      job.addLog('Note: mongodump applies only the query filter; sort, projection, skip and limit are ignored.')
    }
    if (filter && collationOption(query?.collation)) {
      job.addLog('Note: mongodump has no collation option; the filter matches strings in binary order (case-sensitive).')
    }
    const databases = this.dumpDatabases(req)
    const existing = new Map<string, string[]>()
    /** Chosen collections that hold documents of their own: the tool leaves out one that is gone without a word. */
    const expected = new Set<string>()
    let total: number | null = 0
    for (const db of databases) {
      if (!db) continue
      const infos = await collectionsOf(client, db)
      const names = infos.map((c) => c.name).filter((n) => !n.startsWith('system.'))
      existing.set(db, names)
      const named = db === req.db && req.collections.length > 0
      const wanted = named ? req.collections : names
      const missing = missingText(db, named ? req.collections : [], infos)
      if (missing) throw new Error(missing)
      if (named) for (const c of infos) if (c.type !== 'view' && wanted.includes(c.name)) expected.add(`${db}.${c.name}`)
      const counts = await Promise.all(
        wanted.map((c) => (filter ? client.db(db).collection(c).countDocuments(filter as Filter<Document>) : client.db(db).collection(c).estimatedDocumentCount()).catch(() => null))
      )
      for (const n of counts) total = n === null || total === null ? null : total + n
    }
    if (total) job.update({ total, done: 0 })

    const files = new OutputFiles(ifExistsOf(req), (line, problem) => {
      job.addLog(line)
      if (problem) job.problems++
    })
    track(files)
    const names = new ExportNames(req, this.mgr.config(req.connId).name, files, new Date())
    const finished = new Map<string, number>()

    const run = (db: string, target: string): Promise<void> =>
      this.withToolConn(job, req.connId, tools.version, async (connArgs, tmp) => {
        let queryFile: string | undefined
        if (filter) {
          queryFile = join(tmp, 'query.json')
          await fs.writeFile(queryFile, queryFileText(filter), { mode: 0o600 })
        }
        const have = existing.get(db) ?? []
        const collections = db === req.db && req.collections.length ? req.collections : have
        const wanted = new Set(collections)
        const all = !db || (have.length > 0 && have.every((c) => wanted.has(c)))
        const args = [
          ...connArgs,
          ...dumpArgs(
            {
              db,
              collections,
              all,
              existing: have,
              archive,
              gzip: !!req.bson?.gzip,
              target,
              usersAndRoles: !!req.bson?.usersAndRoles,
              oplog: !!req.bson?.oplog,
              parallel: req.bson?.parallel
            },
            queryFile
          )
        ]
        const current = new Map<string, number>()
        const sum = (m: Map<string, number>): number => [...m.values()].reduce((a, b) => a + b, 0)
        let lastError = ''
        const r = await runTool(toolPath(tools.dir, 'mongodump'), args, {
          signal: job.signal,
          onLine: (line) => {
            const ev = parseToolLine(line)
            switch (ev.kind) {
              case 'progress':
                current.set(ev.ns, ev.done)
                job.update({ done: sum(finished) + sum(current), message: ev.text })
                break
              case 'dumped':
                current.delete(ev.ns)
                finished.set(ev.ns, ev.count)
                job.addLog(`Dumped ${ev.ns} (${plural(ev.count, 'document')})`)
                job.update({ done: sum(finished) + sum(current), message: ev.text })
                break
              default:
                if (/fail|error/i.test(ev.text)) lastError = ev.text
                job.addLog(ev.text)
            }
          }
        })
        if (r.code !== 0) throw new Error(lastError || `mongodump exited with code ${r.code}`)
        const lost = [...expected].filter((ns) => ns.startsWith(`${db}.`) && ![...finished.keys()].some((f) => plainNamespace(f) === ns))
        if (lost.length) throw new Error(`mongodump did not dump ${lost.join(', ')}, so no file was replaced`)
      })

    const written: string[] = []
    try {
      if (archive) {
        for (const db of databases) {
          const out = await files.open(await names.dump(db))
          await run(db, out.temp)
          written.push(await files.commit(out))
        }
      } else {
        const folder = await this.dumpFolder(req, await names.dump(databases[0]), databases, files)
        const isNew = !(await pathExists(folder))
        const out = await files.open(join(folder, 'dump'))
        try {
          await fs.mkdir(out.temp, { recursive: true })
          for (const db of databases) await run(db, out.temp)
          await this.reportStale(job, out.temp, folder)
          await moveTree(out.temp, folder)
        } catch (e) {
          await files.discard(out)
          if (isNew) await fs.rmdir(folder).catch(() => {})
          throw e
        }
        await files.discard(out)
        written.push(folder)
      }
    } finally {
      files.discardAllSync()
    }
    job.files.push(...written)
    const n = [...finished.values()].reduce((a, b) => a + b, 0)
    job.update({ done: n, total: n })
    return `Dumped ${plural(n, 'document')} from ${plural(finished.size, 'collection')} to ${written.join(', ')}`
  }

  /** The folder of a dump. A folder that already holds a dump of one of the databases counts as existing. */
  private async dumpFolder(req: ExportRequest, folder: string, databases: string[], files: OutputFiles): Promise<string> {
    const taken = async (path: string): Promise<boolean> => {
      if (!(await pathExists(path))) return false
      if (databases[0] === '') return (await fs.readdir(path)).length > 0
      for (const db of databases) if (await pathExists(join(path, db))) return true
      return false
    }
    const choice = ifExistsOf(req)
    if (choice === 'overwrite' || !(await taken(folder))) return folder
    if (choice === 'fail') throw new Error(`${folder} already holds a dump of ${databases.filter(Boolean).join(', ') || 'this server'}`)
    for (let n = 2; ; n++) if (!(await taken(`${folder} (${n})`))) return files.claim(`${folder} (${n})`)
  }

  /** Files of an earlier dump that the new one does not replace would come back with a restore. */
  private async reportStale(job: Job, from: string, to: string): Promise<void> {
    for (const e of await fs.readdir(from, { withFileTypes: true })) {
      if (!e.isDirectory()) continue
      const now = new Set(await fs.readdir(join(from, e.name)))
      const old = (await fs.readdir(join(to, e.name)).catch(() => [])).filter((n) => !now.has(n))
      if (!old.length) continue
      job.problems++
      job.addLog(`${join(to, e.name)} still holds ${plural(old.length, 'file')} of an earlier dump, which a restore would bring back too: ${old.slice(0, 10).join(', ')}${old.length > 10 ? ' …' : ''}`)
    }
  }

  /**
   * Everything that can be wrong is looked for before anything is deleted: mongorestore skips files that do not fit
   * its options, and notices damaged ones only when it gets there.
   */
  private async runRestore(job: Job, req: ImportRequest): Promise<string> {
    const tools = await this.requireTools()
    const client = this.mgr.get(req.connId)
    const archive = req.format === 'bson-archive'
    const gzip = !!req.bson?.gzip
    const usersAndRoles = !!req.bson?.usersAndRoles
    const replace = req.dropFirst || !!req.clearFirst
    const refusal = (why: string, cause?: unknown): Error => new Error(`Nothing was changed: ${why}`, { cause })

    let all: string[]
    try {
      if (archive && (await isGzip(req.source)) !== gzip) await checkGzip(req.source, archive, gzip)
      all = archive ? await archiveNamespaces(req.source) : (await dumpFolderLayout(req.source)).namespaces
    } catch (e) {
      const why = (e as Error).message
      throw why.startsWith('Nothing was changed') ? e : refusal(`${req.source} cannot be read as a dump (${why})`, e)
    }
    // The oplog of an archive has no database; users and roles are restored with one database of the same name.
    const found = all.filter((ns) => !ns.startsWith('.') && (!usersAndRoles || ns.startsWith(`${req.db}.`)))
    const chosen = restoredNamespaces(found, { db: req.db, collection: req.collection || undefined, nsInclude: req.bson?.nsInclude })
    if (!chosen.length && (replace || usersAndRoles || req.bson?.nsInclude?.length)) throw refusal(`the dump holds ${found.length ? 'none of the chosen collections' : usersAndRoles && all.length ? `no database "${req.db}"` : 'no collections'}`)
    const plan: RestorePlan = {
      source: req.source,
      archive,
      gzip,
      db: req.db,
      collection: req.collection || undefined,
      nsInclude: req.bson?.nsInclude,
      namespaces: found,
      drop: req.dropFirst,
      stopOnError: req.stopOnError || req.mode === 'abort',
      usersAndRoles,
      oplogReplay: !!req.bson?.oplogReplay,
      parallel: req.bson?.parallel,
      noIndexes: !!req.bson?.noIndexes,
      noOptions: !!req.bson?.noOptions,
      bypassValidation: !!req.bypassValidation,
      keepOrder: !!req.bson?.keepOrder,
      preserveUUID: !!req.bson?.preserveUUID
    }
    const args = await restoreArgs(plan).catch((e: Error) => {
      throw refusal(e.message, e)
    })
    const names = new Set(chosen.map((c) => plainNamespace(c.from)))
    const namespaces = found.filter((ns) => names.has(plainNamespace(ns)))
    await checkGzip(req.source, archive, gzip, namespaces)
    if (req.mode !== 'insert') job.addLog('Note: mongorestore only inserts; documents whose _id already exists are reported as failures (delete the documents first to replace them).')

    let contents: DumpContents | undefined
    let targets: { db: string; coll: string }[] = []
    if (replace) {
      const twice = req.dropFirst && chosen.find((c) => chosen.some((d) => d.from !== c.from && d.db === c.db && d.coll === c.coll))
      if (twice) throw refusal(`several collections of the dump would become ${twice.db}.${twice.coll}, and each would drop the one before`)
      contents = await checkDump({
        source: req.source,
        archive,
        gzip,
        namespaces,
        oplog: plan.oplogReplay,
        signal: job.signal,
        progress: (f) => job.update({ message: `Checking the dump… ${Math.floor(f * 100)}%` })
      })
      if (req.clearFirst) targets = await this.restoreTargets(client, chosen, contents, refusal)
    }

    return this.withToolConn(job, req.connId, tools.version, async (connArgs) => {
      const tool = toolPath(tools.dir, 'mongorestore')
      if (replace) {
        job.update({ message: 'Checking the connection of mongorestore…' })
        const dry = await restoreArgs({ ...plan, drop: false })
        let lastError = ''
        const r = await runTool(tool, [...connArgs, '--dryRun', ...dry], {
          signal: job.signal,
          onLine: (line) => {
            const ev = parseToolLine(line)
            if (/fail|error/i.test(ev.text) && ev.kind === 'log') lastError = ev.text
          }
        })
        if (r.code !== 0) throw refusal(lastError || `mongorestore exited with code ${r.code}`)
      }
      for (const t of targets) {
        job.signal.throwIfAborted()
        const { deletedCount } = await client.db(t.db).collection(t.coll).deleteMany({})
        this.recorders?.forConn(req.connId)?.begin(t.db, t.coll, 'import', `Import ${basename(req.source)}`)?.marker(`All ${fmt(deletedCount)} documents deleted before import (not recoverable from history)`)
        job.addLog(`Deleted ${plural(deletedCount, 'document')} of ${t.db}.${t.coll}; its indexes and settings stay`)
      }

      let restored = 0
      let failed = 0
      let summary = ''
      let lastError = ''
      /** Documents the tool handled, by target collection. */
      const handled = new Map<string, number>()
      const r = await runTool(tool, [...connArgs, ...args], {
        signal: job.signal,
        onLine: (line) => {
          const ev = parseToolLine(line)
          switch (ev.kind) {
            case 'bytes':
            case 'progress':
              job.update({ message: ev.text })
              break
            case 'restored': {
              const ns = plainNamespace(ev.ns)
              handled.set(ns, (handled.get(ns) ?? 0) + ev.count + ev.failures)
              restored += ev.count
              failed += ev.failures
              job.addLog(`Restored ${ev.ns} (${fmt(ev.count)} document${ev.count === 1 ? '' : 's'}, ${fmt(ev.failures)} failure${ev.failures === 1 ? '' : 's'})`)
              job.update({ done: restored + failed, message: ev.text })
              break
            }
            case 'summary':
              restored = ev.restored
              failed = ev.failed
              summary = ev.text
              job.update({ done: restored + failed })
              break
            default:
              if (/fail|error/i.test(ev.text)) lastError = ev.text
              job.addLog(ev.text)
          }
        }
      })
      job.problems += failed
      if (r.code !== 0) throw new Error(lastError || `mongorestore exited with code ${r.code}`)
      const missing = this.missingAfterRestore(chosen, handled, contents)
      job.problems += missing.length
      for (const m of missing) job.addLog(m)
      job.update({ done: restored + failed, total: restored + failed })
      if (missing.length && !restored && !failed) throw new Error(`Nothing was restored: ${missing[0]}`)
      return `${summary || `Restored ${fmt(restored)} documents${failed ? `, ${fmt(failed)} failed` : ''}`}${missing.length ? ` ${plural(missing.length, 'collection')} not restored completely.` : ''}`
    })
  }

  /** The collections to empty before a restore; refuses what mongorestore could not fill again. */
  private async restoreTargets(client: MongoClient, chosen: { from: string; db: string; coll: string }[], dump: DumpContents, refusal: (why: string) => Error): Promise<{ db: string; coll: string }[]> {
    const out = new Map<string, { db: string; coll: string }>()
    for (const { from, db, coll } of chosen) {
      // Users, roles and other data of the server itself: the tool has its own way with them.
      if (coll.startsWith('system.')) continue
      const ns = `${db}.${coll}`
      const info = await importTargetInfo(client, db, coll)
      if (!info.exists) continue
      const view = dump.views.has(from)
      if (view !== (info.type === 'view')) throw refusal(`${ns} is a ${info.type === 'view' ? 'view' : 'collection'} here and a ${view ? 'view' : 'collection'} in the dump`)
      if (view) continue
      if (dump.timeseries.has(from)) throw refusal(`${ns} is a time-series collection, which mongorestore can only make anew: choose to drop it, or leave it out`)
      out.set(ns, { db, coll })
    }
    return [...out.values()]
  }

  /** Collections of the dump the tool said nothing about, or that got fewer documents than the dump holds. */
  private missingAfterRestore(chosen: { from: string; db: string; coll: string }[], handled: Map<string, number>, dump?: DumpContents): string[] {
    const expected = new Map<string, number>()
    for (const { from, db, coll } of chosen) {
      const ns = plainNamespace(`${db}.${coll}`)
      if (ns.slice(db.length + 1).startsWith('system.') || db === 'config' || db === 'local') continue
      expected.set(ns, (expected.get(ns) ?? 0) + (dump?.docs.get(from) ?? 0))
    }
    const out: string[] = []
    for (const [ns, n] of expected) {
      const got = handled.get(ns)
      if (got === undefined) out.push(`${ns} was not restored: mongorestore did not mention it`)
      else if (got < n) out.push(`${ns}: the dump holds ${plural(n, 'document')}, mongorestore handled ${fmt(got)}`)
    }
    return out
  }
}
