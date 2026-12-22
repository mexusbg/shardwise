import type { Admin, AggregationCursor, Collection, Db, Document, MongoClient } from 'mongodb'
import type { ConnectionConfig } from '@shared/connection'
import type { ImportRequest } from '@shared/api'
import type { CopyRequest } from '@shared/copyApi'
import type { FromSqlRequest } from '@shared/migrationApi'
import type { MaskRequest, ReschemaRequest } from '@shared/maskingApi'

/**
 * Read-only connections. The client handed out for a read-only connection is wrapped so every write method of
 * the driver (collection, database, admin and client level) is refused before anything reaches the server. All
 * main-process features (editing, jobs, MCP, AI tools, Change History restores) get their client from the
 * ConnectionManager, so they are covered without checks of their own; job starters still check up front to fail
 * fast, and external tools (mongorestore) are refused by those checks.
 */

export class ReadOnlyError extends Error {
  readonly code = 'READ_ONLY'
  constructor(connName: string, action?: string) {
    super(readOnlyMessage(connName, action))
    this.name = 'ReadOnlyError'
  }
}

export function readOnlyMessage(connName: string, action?: string): string {
  return `"${connName}" is a read-only connection${action ? `: ${action} is not allowed` : ''}. Turn off "Read-only" in the connection settings to make changes.`
}

export const isReadOnlyError = (e: unknown): boolean => (e as { code?: string })?.code === 'READ_ONLY' || /is a read-only connection/.test(String((e as Error)?.message ?? ''))

/** Jobs that write into a MongoDB connection (checked before they start; mongorestore bypasses the guarded client). */
export type WriteJob =
  | { kind: 'import'; request: ImportRequest }
  | { kind: 'sqlImport'; request: FromSqlRequest }
  | { kind: 'mask'; request: MaskRequest }
  | { kind: 'reschema'; request: ReschemaRequest }
  | { kind: 'copy'; request: CopyRequest }

/** The connection a job writes into, or null when it writes nowhere in MongoDB (masking to a file). */
export function jobWriteTarget(j: WriteJob): { connId: string; action: string } | null {
  switch (j.kind) {
    case 'import':
      return { connId: j.request.connId, action: `importing into ${j.request.db}` }
    case 'sqlImport':
      return { connId: j.request.connId, action: `importing from SQL into ${j.request.db}` }
    case 'copy':
      return { connId: j.request.target.connId, action: `pasting into ${j.request.target.db}` }
    case 'reschema':
      return { connId: j.request.connId, action: `restructuring ${j.request.db}.${j.request.coll}` }
    case 'mask': {
      const t = j.request.target
      if (t.kind === 'collection') return { connId: t.connId, action: `writing masked documents to ${t.db}.${t.coll}` }
      if (t.kind === 'inPlace') return { connId: j.request.source.connId, action: 'masking documents in place' }
      return null
    }
  }
}

/** Throws ReadOnlyError when the job would write into a read-only connection. */
export function assertJobWritable(j: WriteJob, config: (connId: string) => Pick<ConnectionConfig, 'name' | 'readOnly'>): void {
  const t = jobWriteTarget(j)
  if (!t) return
  const cfg = config(t.connId)
  if (cfg.readOnly) throw new ReadOnlyError(cfg.name, t.action)
}

/** Collection methods that change data, indexes or the collection itself. */
const COLLECTION_WRITES = new Set([
  'insertOne',
  'insertMany',
  'bulkWrite',
  'updateOne',
  'updateMany',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'findOneAndDelete',
  'findOneAndReplace',
  'findOneAndUpdate',
  'rename',
  'drop',
  'createIndex',
  'createIndexes',
  'dropIndex',
  'dropIndexes',
  'initializeOrderedBulkOp',
  'initializeUnorderedBulkOp',
  'createSearchIndex',
  'createSearchIndexes',
  'dropSearchIndex',
  'updateSearchIndex'
])

const DB_WRITES = new Set(['createCollection', 'dropCollection', 'dropDatabase', 'renameCollection', 'createIndex', 'removeUser', 'setProfilingLevel'])

/**
 * Server commands that only read. Everything else is refused: new servers bring new commands, and a list of the
 * writing ones would let them through. Compared case-insensitively.
 */
const READ_COMMANDS = new Set(
  [
    // Documents
    'find', 'aggregate', 'count', 'distinct', 'getMore', 'killCursors', 'explain', 'geoSearch', 'dataSize', 'filemd5', 'dbHash', 'analyzeShardKey', 'mapReduce',
    // Databases, collections and indexes
    'listDatabases', 'listCollections', 'listIndexes', 'dbStats', 'collStats', 'validate', 'planCacheListFilters', 'getDatabaseVersion', 'getShardVersion', 'checkMetadataConsistency', 'validateDBMetadata',
    // Server, replica set and shards
    'hello', 'isMaster', 'ping', 'buildInfo', 'hostInfo', 'serverStatus', 'top', 'currentOp', 'connPoolStats', 'shardConnPoolStats', 'features', 'getCmdLineOpts', 'getLog', 'getParameter', 'getClusterParameter',
    'getDefaultRWConcern', 'lockInfo', 'netstat', 'whatsmyuri', 'listCommands', 'availableQueryOptions', 'getDiagnosticData', 'replSetGetStatus', 'replSetGetConfig', 'replSetGetRBID', 'listShards', 'balancerStatus',
    'balancerCollectionStatus', 'getShardMap', 'isdbgrid', 'atlasVersion', 'getAuditConfig', 'profile',
    // Users
    'connectionStatus', 'usersInfo', 'rolesInfo',
    // The session itself; committing is not here, although nothing can have been written.
    'startSession', 'refreshSessions', 'endSessions', 'abortTransaction', 'getLastError'
  ].map((c) => c.toLowerCase())
)

const WRITE_STAGES = ['$out', '$merge']

/** What is sent for an object: a Map by its entries, an object with toBSON by its result. */
function asDocument(v: unknown): Document | undefined {
  if (!v || typeof v !== 'object') return undefined
  if (typeof (v as Document).toBSON === 'function') return asDocument((v as Document).toBSON())
  return v instanceof Map ? Object.fromEntries(v as Map<string, unknown>) : (v as Document)
}

/** First write stage ($out / $merge) of a pipeline, if any. */
export function writeStage(pipeline: unknown): string | undefined {
  if (!Array.isArray(pipeline)) return undefined
  for (const s of pipeline) {
    const k = Object.keys(asDocument(s) ?? {}).find((x) => WRITE_STAGES.includes(x))
    if (k) return k
  }
  return undefined
}

/** Why a command document may not be sent on a read-only connection, or undefined when it only reads. */
export function writeCommand(command: unknown): string | undefined {
  if (typeof command === 'string') return READ_COMMANDS.has(command.toLowerCase()) ? undefined : command
  const cmd = asDocument(command)
  const name = cmd && Object.keys(cmd)[0]
  // The driver refuses these itself.
  if (!cmd || !name) return undefined
  switch (name.toLowerCase()) {
    case 'profile':
      // { profile: -1 } only reads the profiling level.
      return Number(cmd[name]) === -1 ? undefined : 'profile'
    case 'aggregate': {
      const stage = writeStage(cmd.pipeline)
      return stage ? `aggregate with ${stage}` : undefined
    }
    case 'mapreduce':
      return asDocument(cmd.out)?.inline ? undefined : name
    case 'validate':
      return cmd.repair || cmd.fixMultikey ? 'validate with repair' : undefined
    case 'explain':
      // Explaining a write does not run it.
      return undefined
  }
  return READ_COMMANDS.has(name.toLowerCase()) ? undefined : name
}

type Check = (action: string) => void
type Fn = (...a: unknown[]) => unknown

/** Driver methods that return synchronously (builders and cursors); the others return promises. */
const SYNC = new Set(['initializeOrderedBulkOp', 'initializeUnorderedBulkOp', 'runCursorCommand'])

/**
 * Function values are bound to the target so private fields keep working; `wrap` replaces chosen methods. `links`:
 * the guarded client and database, for objects that lead back to theirs.
 */
function proxy<T extends object>(target: T, wrap: (prop: string, fn: Fn) => Fn | undefined, links: Partial<Record<'client' | 'db', () => object>> = {}): T {
  return new Proxy(target, {
    get(t, prop) {
      const v = Reflect.get(t, prop, t) as unknown
      if (typeof v !== 'function') return v && (prop === 'client' || prop === 'db') && links[prop] ? links[prop]() : v
      const fn = (v as Fn).bind(t)
      return (typeof prop === 'string' && wrap(prop, fn)) || fn
    }
  })
}

/** Runs `fn` after `check` passes; refusals of async methods come back as rejected promises like driver errors. */
function guarded(prop: string, fn: Fn, check: (args: unknown[]) => void): Fn {
  if (SYNC.has(prop))
    return (...a) => {
      check(a)
      return fn(...a)
    }
  return (...a) => {
    try {
      check(a)
    } catch (e) {
      return Promise.reject(e)
    }
    return fn(...a)
  }
}

const commandCheck =
  (check: Check) =>
  (a: unknown[]): void => {
    const w = writeCommand(a[0])
    if (w) check(`the ${w} command`)
  }

function checkPipeline(check: Check, pipeline: unknown): void {
  const s = writeStage(pipeline)
  if (s) check(`a pipeline with ${s}`)
}

/** Stages can still be added to a cursor (`.out()`, `.addStage()`), up to the moment it is sent. */
function guardCursor(cursor: AggregationCursor, check: Check): AggregationCursor {
  const c = cursor as unknown as Record<'addStage' | 'clone' | '_initialize', Fn> & { pipeline: unknown }
  const [addStage, clone, initialize] = [c.addStage.bind(cursor), c.clone.bind(cursor), c._initialize.bind(cursor)]
  const own = (name: string, value: Fn): void => void Object.defineProperty(cursor, name, { value, configurable: true })
  own('addStage', (stage) => {
    checkPipeline(check, [stage])
    return addStage(stage)
  })
  own('clone', () => guardCursor(clone() as AggregationCursor, check))
  own('_initialize', async (...a) => {
    checkPipeline(check, c.pipeline)
    return initialize(...a)
  })
  return cursor
}

const guardedAggregate =
  (fn: Fn, check: Check): Fn =>
  (...a) => {
    checkPipeline(check, a[0])
    return guardCursor(fn(...a) as AggregationCursor, check)
  }

function guardAdmin(admin: Admin, check: Check): Admin {
  return proxy(admin, (prop, fn) => {
    if (prop === 'removeUser') return guarded(prop, fn, () => check('removeUser'))
    if (prop === 'command') return guarded(prop, fn, commandCheck(check))
    return undefined
  })
}

function guardCollection<T extends Document>(coll: Collection<T>, check: Check, client: () => MongoClient): Collection<T> {
  return proxy(coll, (prop, fn) => {
    if (COLLECTION_WRITES.has(prop)) return guarded(prop, fn, () => check(`${prop} on ${coll.dbName}.${coll.collectionName}`))
    if (prop === 'aggregate') return guardedAggregate(fn, check)
    return undefined
  }, { client, db: () => guardDb(coll.db, check, client) })
}

function guardDb(db: Db, check: Check, client: () => MongoClient): Db {
  return proxy(db, (prop, fn) => {
    if (DB_WRITES.has(prop)) return guarded(prop, fn, () => check(`${prop} on ${db.databaseName}`))
    if (prop === 'collection') return (...a) => guardCollection(fn(...a) as Collection, check, client)
    if (prop === 'collections') return async (...a) => ((await fn(...a)) as Collection[]).map((c) => guardCollection(c, check, client))
    if (prop === 'admin') return () => guardAdmin(fn() as Admin, check)
    if (prop === 'command' || prop === 'runCursorCommand') return guarded(prop, fn, commandCheck(check))
    if (prop === 'aggregate') return guardedAggregate(fn, check)
    return undefined
  }, { client })
}

/**
 * A client whose write methods fail with ReadOnlyError while `isReadOnly()` is true. The flag is read on every
 * call, so switching a connection to read-only (or back) while it is open applies to clients already handed out.
 */
export function readOnlyClient(client: MongoClient, connName: () => string, isReadOnly: () => boolean = () => true): MongoClient {
  const check: Check = (action) => {
    if (isReadOnly()) throw new ReadOnlyError(connName(), action)
  }
  const guardedClient: MongoClient = proxy(client, (prop, fn) => {
    if (prop === 'db') return (...a) => guardDb(fn(...a) as Db, check, () => guardedClient)
    if (prop === 'bulkWrite') return guarded(prop, fn, () => check('a client bulkWrite'))
    return undefined
  })
  return guardedClient
}

