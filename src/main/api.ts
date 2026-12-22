import { app, BrowserWindow, clipboard, dialog, shell } from 'electron'
import { join } from 'path'
import type { OpenDialogOptions } from 'electron'
import { buildUri, clearAskedSecrets, connectionStringIn, effectiveSetting, newConnectionConfig, parseUri, savedTwin, withSecrets } from '@shared/connection'
import type { Api, ConnectStep } from '@shared/api'
import { encodeIpc } from '@shared/ipcCodec'
import { analyzeSchema } from '@shared/schema'
import { checkLatestRelease, repoFromPackage } from '@shared/updates'
import { appFetch } from './net/fetch'
import type { ConnectionConfig } from '@shared/connection'
import { ConnectionManager } from './mongo/manager'
import * as ops from './mongo/ops'
import { Binary } from 'bson'
import { binaryBytes } from '@shared/uuid'
import { referenceHandlers } from './mongo/references'
import { QueryRuns } from './mongo/runs'
import { trackUndo } from './changes/recorder'
import { Store } from './store'
import { promises as fs, readFileSync } from 'fs'
import { secretStorageStatus } from './secretStorage'
import { systemDateFormat } from './systemDateFormat'
import { exportConnections, parseConnectionImport } from './connectionTransfer'
import { decodeText } from './transfer/encoding'
import { Transfers } from './transfer/jobs'
import type { Playground } from './playground/runner'
import type { ShellSessions } from './playground/shellSessions'
import type { QueryLibrary } from './history'
import * as aggregation from './mongo/aggregation'
import * as indexes from './mongo/indexes'
import * as users from './mongo/users'
import { compareHandlers } from './compare/compare'
import type { Comparisons } from './compare/compare'
import { migrationHandlers } from './sql/migrations'
import type { Migrations } from './sql/migrations'
import { maskingHandlers } from './masking/masking'
import type { Masking } from './masking/masking'
import { aiHandlers } from './ai'
import type { AiService } from './ai'
import { tasksHandlers } from './tasks/service'
import { serverHandlers } from './server/handlers'
import { connectionHelpersHandlers } from './mongo/topology'
import { changeHistoryHandlers } from './changes/handlers'
import type { ChangeHistory } from './changes/store'
import { copyHandlers } from './copy/copy'
import type { Copies } from './copy/copy'
import { gridFsHandlers } from './gridfs/gridfs'
import type { GridFs } from './gridfs/gridfs'
import { searchHandlers } from './search/search'
import type { Searches } from './search/search'
import type { Objects } from './objects/service'
import type { TaskService } from './tasks/service'
import { assertJobWritable } from './mongo/readOnly'
import { assertDataStays, assertTextMayLeave, SensitiveError } from './sensitive'
import type { DataOrigin } from '@shared/sensitive'
import { SharedFolder, sharedHandlers } from './shared/folder'
import { MongoshLauncher } from './mongosh'

type Handlers = { [K in keyof Api]: (...args: Parameters<Api[K]>) => Promise<ReturnType<Api[K]>> | ReturnType<Api[K]> }

const noticesPath = (): string => (app.isPackaged ? join(process.resourcesPath, 'THIRD_PARTY_NOTICES.md') : join(app.getAppPath(), 'THIRD_PARTY_NOTICES.md'))

/** Implementation of every renderer-callable method. */
/** GitHub repository of the update check: `repository` in package.json (none until the repository is public). */
let repoCache: ReturnType<typeof repoFromPackage> | undefined
function updateRepo(): ReturnType<typeof repoFromPackage> {
  if (repoCache === undefined) {
    try {
      repoCache = repoFromPackage(JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8')).repository)
    } catch {
      repoCache = null
    }
  }
  return repoCache
}

export function createApi(
  store: Store,
  mgr: ConnectionManager,
  transfers: Transfers,
  comparisons: Comparisons,
  migrations: Migrations,
  masking: Masking,
  playground: Playground,
  shells: ShellSessions,
  library: QueryLibrary,
  ai: AiService,
  tasks: TaskService,
  copies: Copies,
  gridfs: GridFs,
  searches: Searches,
  changes: ChangeHistory,
  objects: Objects,
  win: () => BrowserWindow | null
): Handlers {
  /** Query time limit: the connection's override, else the preference. */
  const timeout = async (connId: string): Promise<number> => effectiveSetting(mgr.config(connId), 'queryTimeoutMS', (await store.getSettings()).queryTimeoutMS)
  const configOf = (connId: string): ConnectionConfig => mgr.config(connId)
  const masks = maskingHandlers(masking)
  const migrationsApi = migrationHandlers(migrations)
  const files = gridFsHandlers(gridfs)
  const pasting = copyHandlers(copies)
  const sharedStore = {
    getConnection: (id: string) => store.getConnection(id),
    saveConnection: async (c: ConnectionConfig) => {
      const saved = await store.saveConnection(c)
      mgr.applySaved(saved)
      return saved
    }
  }
  const shared = new SharedFolder({
    ...sharedStore,
    folder: async () => (await store.getSettings()).sharedFolder,
    sensitiveName: async ({ configId, connId }) => {
      const c = connId ? mgr.config(connId) : configId ? (await store.listConnections()).find((x) => x.id === configId) : undefined
      return c?.sensitive ? c.name : null
    }
  })
  const writable = (connId: string, action: string): void => mgr.assertWritable(connId, action)
  /** Text on its way to the clipboard or a file. */
  const leaving = (origin: DataOrigin | undefined, action: string): void =>
    assertTextMayLeave(origin, mgr.openConfigs(), action)
  const mongosh = new MongoshLauncher(mgr, async () => (await store.getSettings()).mongoshPath)
  /** Connect attempts still in progress, by the renderer's attempt id (Cancel in the progress dialog). */
  const attempts = new Map<string, AbortController>()
  const runs = new QueryRuns((connId) => mgr.unguarded(connId))

  return {
    getSettings: () => store.getSettings(),
    secretStorageStatus: () => secretStorageStatus(),
    saveSettings: async (s) => {
      const saved = await store.saveSettings(s)
      library.setHistoryLimit(saved.historyLimit)
      return saved
    },
    getSession: () => store.getSession(),
    saveSession: (s) => store.saveSession(s),

    getDefaultQuery: (configId, db, coll) => store.getDefaultQuery(configId, db, coll),
    listDefaultQueries: (configId, db, coll) => store.listDefaultQueries(configId, db, coll),
    setDefaultQuery: (configId, scope, db, coll, value) => store.setDefaultQuery(configId, scope, db, coll, value),

    listConnections: () => store.listConnections(),
    saveConnection: async (c) => {
      // Secrets asked for at connect time are never stored.
      const saved = await store.saveConnection(clearAskedSecrets(c))
      mgr.applySaved(saved)
      return saved
    },
    deleteConnection: async (id) => {
      await store.deleteConnection(id)
      await objects.forgetConnection(id).catch((e) => console.error('Notes of the deleted connection were not removed:', e))
    },
    setConnectionStarred: (id, starred) => store.setConnectionStarred(id, starred),
    reorderConnections: (ids) => store.reorderConnections(ids),
    exportConnectionsToFile: async (ids, path, o) => {
      const all = await store.listConnections()
      const chosen = ids.length ? all.filter((c) => ids.includes(c.id)) : all
      await fs.writeFile(path, exportConnections(chosen, o), 'utf8')
      return chosen.length
    },
    // Exports can be UTF-8, UTF-16 or the ANSI code page (Studio 3T writes its date comment that way).
    clipboardConnection: async () => {
      const uri = connectionStringIn(await clipboard.readText())
      if (!uri) return null
      const config = parseUri(uri)
      if (savedTwin(config, await store.listConnections())) return null
      if (config.name === newConnectionConfig().name) config.name = config.srvHost || config.hosts[0]?.host || config.name
      return { uri, config }
    },
    previewConnectionImportFromClipboard: async (passphrase) => parseConnectionImport(await clipboard.readText(), passphrase),
    previewConnectionImport: async (path, passphrase) => parseConnectionImport(decodeText(await fs.readFile(path)).text, passphrase),
    importConnections: async (conns) => {
      for (const c of conns) await store.saveConnection(clearAskedSecrets({ ...c, id: '' }))
      return conns.length
    },
    parseUri: (uri, base) => parseUri(uri, base),
    buildUri: (c, withPassword) => buildUri(c, withPassword),
    testConnection: async (c, attemptId) => {
      if (!attemptId) return mgr.test(c)
      const ctl = new AbortController()
      attempts.set(attemptId, ctl)
      try {
        return await mgr.test(c, { signal: ctl.signal })
      } finally {
        attempts.delete(attemptId)
      }
    },

    connect: async (id, secrets, attemptId) => {
      if (!attemptId) return mgr.connect(withSecrets(await store.getConnection(id), secrets))
      const ctl = new AbortController()
      attempts.set(attemptId, ctl)
      try {
        const progress = (p: ConnectStep): void => void win()?.webContents.send('event', 'connect:progress', encodeIpc({ attemptId, ...p }))
        return await mgr.connect(withSecrets(await store.getConnection(id), secrets), { progress, signal: ctl.signal })
      } finally {
        attempts.delete(attemptId)
      }
    },
    cancelConnect: (attemptId) => attempts.get(attemptId)?.abort(),
    disconnect: (connId) => {
      runs.stopConnection(connId)
      return mgr.disconnect(connId)
    },

    listDatabases: (connId) => ops.listDatabases(mgr.get(connId), mgr.config(connId)),
    listCollections: (connId, db) => ops.listCollections(mgr.get(connId), db),
    estimatedCount: (connId, db, coll) => ops.estimatedCount(mgr.get(connId), db, coll),
    createCollection: (connId, db, coll, options) => ops.createCollection(mgr.get(connId), db, coll, options),
    dropCollection: (connId, db, coll) => ops.dropCollection(mgr.get(connId), db, coll),
    renameCollection: (connId, db, coll, n) => ops.renameCollection(mgr.get(connId), db, coll, n),
    dropDatabase: (connId, db) => ops.dropDatabase(mgr.get(connId), db),

    find: async (connId, db, coll, req, run) => runs.run(connId, run, await timeout(connId), (o) => ops.find(mgr.get(connId), db, coll, req, o)),
    count: async (connId, db, coll, filter, collation, hint, run) => runs.run(connId, run, await timeout(connId), (o) => ops.count(mgr.get(connId), db, coll, filter, o, collation, hint)),
    stopRun: (id) => runs.stop(id),
    sampleFields: (connId, db, coll, size) => ops.sampleFields(mgr.get(connId), db, coll, size),
    getDocument: (connId, db, coll, id) => ops.getDocument(mgr.get(connId), db, coll, id),
    openDocument: (connId, db, coll, id) => ops.openDocument(mgr.get(connId), db, coll, id),

    explain: async (connId, db, coll, req, verbosity, run) => runs.run(connId, run, await timeout(connId), (o) => ops.explain(mgr.get(connId), db, coll, req, verbosity, o)),
    profilingStatus: (connId, db) => ops.profilingStatus(mgr.get(connId), db),
    setProfiling: (connId, db, level, slowms, sampleRate) => ops.setProfiling(mgr.get(connId), db, level, slowms, sampleRate),
    readProfile: (connId, db, q) => ops.readProfile(mgr.get(connId), db, q),
    clearProfile: (connId, db) => ops.clearProfile(mgr.get(connId), db),
    currentOps: (connId, opts) => ops.currentOps(mgr.get(connId), opts),
    killOp: (connId, opid) => ops.killOp(mgr.get(connId), opid),
    listIndexes: (connId, db, coll) => ops.listIndexes(mgr.get(connId), db, coll),
    createIndex: (connId, db, coll, keys, options) => ops.createIndex(mgr.get(connId), db, coll, keys, options),

    aggregate: async (connId, db, coll, pipeline, opts, run) => runs.run(connId, run, opts?.maxTimeMS ?? (await timeout(connId)), (o) => aggregation.aggregate(mgr.get(connId), db, coll, pipeline, opts, o)),
    checkForUpdates: () => checkLatestRelease(updateRepo(), app.getVersion(), appFetch, { platform: process.platform, arch: process.arch, appImage: !!process.env['APPIMAGE'] }),
    analyzeSample: async (connId, db, coll, size, opts) => {
      const res = await aggregation.aggregate(mgr.get(connId), db, coll, [{ $sample: { size } }], { maxTimeMS: (await timeout(connId)) || undefined })
      return analyzeSchema(res.docs, opts)
    },
    explainAggregate: async (connId, db, coll, pipeline, opts, verbosity, run) => runs.run(connId, run, opts?.maxTimeMS ?? (await timeout(connId)), (o) => aggregation.explainAggregate(mgr.get(connId), db, coll, pipeline, opts, verbosity, o)),
    createView: (connId, db, name, viewOn, pipeline, collation) => aggregation.createView(mgr.get(connId), db, name, viewOn, pipeline, collation),

    indexDetails: (connId, db, coll) => indexes.indexDetails(mgr.get(connId), db, coll),
    dropIndex: (connId, db, coll, name) => indexes.dropIndex(mgr.get(connId), db, coll, name),
    setIndexHidden: (connId, db, coll, name, hidden) => indexes.setIndexHidden(mgr.get(connId), db, coll, name, hidden),


    listUsers: (connId, db) => users.listUsers(mgr.get(connId), db),
    listRoles: (connId, db, showBuiltin) => users.listRoles(mgr.get(connId), db, showBuiltin),
    createUser: (connId, db, user, password, roles, customData) => users.createUser(mgr.get(connId), db, user, password, roles, customData),
    updateUser: (connId, db, user, changes) => users.updateUser(mgr.get(connId), db, user, changes),
    dropUser: (connId, db, user) => users.dropUser(mgr.get(connId), db, user),
    createRole: (connId, db, role, privileges, roles) => users.createRole(mgr.get(connId), db, role, privileges, roles),
    updateRole: (connId, db, role, privileges, roles) => users.updateRole(mgr.get(connId), db, role, privileges, roles),
    dropRole: (connId, db, role) => users.dropRole(mgr.get(connId), db, role),

    shellOpen: async (connId, db) => {
      const sessionId = await shells.open(connId, db)
      return { sessionId, startup: shells.takeStartup(sessionId) }
    },
    shellEval: (sessionId, code, timeoutMS, opts) => shells.evaluate(sessionId, code, timeoutMS, opts),
    shellInterrupt: (sessionId) => shells.interrupt(sessionId),
    shellClose: (sessionId) => shells.close(sessionId),
    shellConfirmReply: (sessionId, requestId, approved) => shells.confirmReply(sessionId, requestId, approved),
    mongoshStatus: (path) => mongosh.status(path),
    openInMongosh: (connId, db) => {
      // A terminal of its own: nothing would be hidden there.
      if (mgr.isSensitive(connId)) throw new SensitiveError(mgr.config(connId).name, 'opening it in mongosh')
      return mongosh.open(connId, db)
    },

    addHistory: (e) => library.addHistory(e),
    listHistory: (f) => library.listHistory(f),
    deleteHistory: (ids) => library.deleteHistory(ids),
    clearHistory: (f) => library.clearHistory(f),
    listSavedQueries: () => library.listSaved(),
    saveQuery: (q) => library.save(q),
    deleteSavedQuery: (id) => library.deleteSaved(id),

    playgroundRun: (req) => playground.run(req),
    playgroundCancel: (runId) => playground.cancel(runId),
    readTextFile: (path) => fs.readFile(path, 'utf8'),
    writeTextFile: (path, text, origin) => {
      leaving(origin, 'writing it to a file')
      return fs.writeFile(path, text, 'utf8')
    },
    readBinaryFile: async (path) => {
      const max = 16 * 1024 * 1024
      if ((await fs.stat(path)).size > max) throw new Error('The file is larger than 16 MB, the limit of a document. Store it with GridFS instead.')
      return new Binary(await fs.readFile(path))
    },
    writeBinaryFile: (path, data, origin) => {
      leaving(origin, 'writing it to a file')
      return fs.writeFile(path, binaryBytes(data))
    },

    insertDocuments: (connId, db, coll, docs) => ops.insertDocuments(mgr.get(connId), db, coll, docs, changes.forConn(connId)),
    replaceDocument: (connId, db, coll, id, doc) => ops.replaceDocument(mgr.get(connId), db, coll, id, doc, changes.forConn(connId)),
    saveDocument: (connId, db, coll, id, req) => ops.saveDocument(mgr.get(connId), db, coll, id, req, changes.forConn(connId)),
    updateField: async (connId, db, coll, scope, op, opts) => {
      const { rec, undo } = trackUndo(changes.forConn(connId))
      return { ...(await ops.updateField(mgr.get(connId), db, coll, scope, op, opts, rec)), undo: undo() }
    },
    updateDocuments: async (connId, db, coll, req, opts) => {
      const { rec, undo } = trackUndo(changes.forConn(connId))
      return { ...(await ops.updateDocuments(mgr.get(connId), db, coll, req, opts, rec)), undo: undo() }
    },
    deleteDocuments: async (connId, db, coll, scope, opts) => {
      const { rec, undo } = trackUndo(changes.forConn(connId))
      return { deleted: await ops.deleteDocuments(mgr.get(connId), db, coll, scope, opts, rec), undo: undo() }
    },

    openFile: async (o) => {
      const props: OpenDialogOptions['properties'] = [o.directory ? 'openDirectory' : 'openFile']
      if (o.multi) props.push('multiSelections')
      if (o.directory) props.push('createDirectory')
      const w = win()
      const opts: OpenDialogOptions = { title: o.title, defaultPath: o.defaultPath, filters: o.filters, properties: props }
      const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts)
      return r.canceled ? null : r.filePaths
    },
    saveFile: async (o) => {
      const w = win()
      const opts = { title: o.title, defaultPath: o.defaultPath, filters: o.filters }
      const r = w ? await dialog.showSaveDialog(w, opts) : await dialog.showSaveDialog(opts)
      return r.canceled || !r.filePath ? null : r.filePath
    },
    copyText: (text, origin) => {
      leaving(origin, 'copying it')
      return clipboard.writeText(text)
    },
    systemDateFormat: () => systemDateFormat(),
    appInfo: () => ({ version: app.getVersion(), electron: process.versions.electron, node: process.versions.node, notices: noticesPath() }),
    openThirdPartyNotices: async () => {
      const err = await shell.openPath(noticesPath())
      if (err) throw new Error(err)
    },
    revealPath: (p) => shell.showItemInFolder(p),

    toolsStatus: () => transfers.toolsStatus(),
    downloadTools: () => transfers.downloadTools(),
    previewImport: (format, source, opts) => transfers.preview(format, source, opts),
    startExport: (req) => {
      assertDataStays({ kind: 'export', request: req }, configOf)
      return transfers.startExport(req)
    },
    startImport: (req) => {
      // mongorestore talks to the server itself, so this check is what stops BSON imports.
      assertJobWritable({ kind: 'import', request: req }, configOf)
      return transfers.startImport(req)
    },
    previewExportTarget: (req) => transfers.previewExportTarget(req),
    importTargetInfo: (connId, db, coll) => transfers.importTargetInfo(connId, db, coll),
    importClipboardFile: async () => transfers.clipboardFile(await clipboard.readText()),
    exportMarks: (taskId) => transfers.exportMarks(taskId),
    resetExportMarks: (taskId) => transfers.resetExportMarks(taskId),
    cancelJob: (jobId) => {
      transfers.cancel(jobId)
      comparisons.cancel(jobId)
      migrations.cancel(jobId)
      masking.cancel(jobId)
      copies.cancel(jobId)
      gridfs.cancel(jobId)
    },
    ...serverHandlers(mgr),
    ...connectionHelpersHandlers(),
    ...compareHandlers(comparisons, configOf),
    ...migrationsApi,
    migrationStartToSql: (req) => {
      assertDataStays({ kind: 'sqlExport', request: req }, configOf)
      return migrationsApi.migrationStartToSql(req)
    },
    migrationStartFromSql: (req) => {
      assertJobWritable({ kind: 'sqlImport', request: req }, configOf)
      return migrationsApi.migrationStartFromSql(req)
    },
    ...masks,
    maskingStart: (req) => {
      assertJobWritable({ kind: 'mask', request: req }, configOf)
      assertDataStays({ kind: 'mask', request: req }, configOf)
      return masks.maskingStart(req)
    },
    reschemaStart: (req, o) => {
      assertJobWritable({ kind: 'reschema', request: req }, configOf)
      return masks.reschemaStart(req, o)
    },
    ...aiHandlers(ai),
    ...sharedHandlers(shared, sharedStore),
    ...tasksHandlers(tasks),
    ...pasting,
    copyStart: (req) => {
      assertDataStays({ kind: 'copy', request: req }, configOf)
      return pasting.copyStart(req)
    },
    copyResultStart: (req) => {
      assertDataStays({ kind: 'copy', request: req }, configOf)
      return pasting.copyResultStart(req)
    },
    ...files,
    gridfsDownload: (connId, ...a) => {
      assertDataStays({ kind: 'gridfs', request: { connId } }, configOf)
      return files.gridfsDownload(connId, ...a)
    },
    gridfsUpload: (connId, ...a) => {
      writable(connId, 'uploading GridFS files')
      return files.gridfsUpload(connId, ...a)
    },
    gridfsDelete: (connId, ...a) => {
      writable(connId, 'deleting GridFS files')
      return files.gridfsDelete(connId, ...a)
    },
    gridfsRename: (connId, ...a) => {
      writable(connId, 'renaming a GridFS file')
      return files.gridfsRename(connId, ...a)
    },
    gridfsSetMetadata: (connId, ...a) => {
      writable(connId, 'editing GridFS metadata')
      return files.gridfsSetMetadata(connId, ...a)
    },
    ...searchHandlers(searches),
    ...changeHistoryHandlers(changes),
    ...objects.handlers(runs),
    ...referenceHandlers(runs, (connId) => mgr.get(connId), timeout)
  }
}
