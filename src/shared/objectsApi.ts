import type { ConnectResult, Doc, RoleRef, UserInfo } from './api'
import type { CollStats } from './collStats'
import type { IndexUsageReport } from './indexAdvice'
import type { DuplicateReport, IndexEditRequest, IndexEditResult, KeyPairs, SavedIndex, WantedIndex } from './indexEdit'
import type { Mark, MarkTarget } from './marks'
import type { CopyMode, RoleHolders, UserRef, UserRights } from './roleGraph'
import type { SchemaReport } from './schema'
import type { SchemaRequest, SchemaRunResult, SchemaSnapshot } from './schemaRun'
import type { MapReduceConversion, MapReduceRequest, MapReduceResult, StoredFunction } from './serverCode'
import type { SearchIndexList, SearchIndexType } from './searchIndexes'

/** Indexes, collections and other database objects. Implemented by src/main/objects/service.ts. */
export interface ObjectsApi {
  // --- Collections ---
  /** Sizes and counts; what cannot be read is left out with a reason. */
  collectionStats(connId: string, db: string, coll: string): CollStats

  // --- Schema ---
  /** Reads the documents and describes their fields. Resolves early, with what was read, after schemaStop. */
  schemaRun(connId: string, db: string, coll: string, req: SchemaRequest, runId: string): SchemaRunResult
  /** Documents read so far; null when the run is over. */
  schemaProgress(runId: string): number | null
  schemaStop(runId: string): void
  /** Analyses saved in the app, newest first. They hold no values of documents. */
  schemaSnapshots(connId: string, db: string, coll: string): SchemaSnapshot[]
  schemaSaveSnapshot(connId: string, db: string, coll: string, name: string, source: string, report: SchemaReport): SchemaSnapshot
  schemaDeleteSnapshot(connId: string, db: string, coll: string, id: string): void
  /** Notes of the user by field path, kept in the app. */
  fieldNotes(connId: string, db: string, coll: string): Record<string, string>
  setFieldNote(connId: string, db: string, coll: string, path: string, note: string): void

  // --- Colours and notes, kept in the app ---
  marks(): Mark[]
  /** Without colour and note the mark is removed. Resolves with all marks, like the next one. */
  setMark(mark: Mark): Mark[]
  renameMark(target: MarkTarget, name: string): Mark[]

  // --- Members of a replica set ---
  /** The ones that hold data, as host:port; empty when it is no replica set. */
  replicaMembers(connId: string): string[]
  /** Opens another connection, to this member only. */
  connectMember(connId: string, member: string): ConnectResult

  // --- Pipelines ---
  /** Stops a pipeline or its explain on the server; the call that started it fails with 'Stopped'. */
  cancelRun(runId: string): void

  // --- JavaScript on the server ---
  storedFunctions(connId: string, db: string): StoredFunction[]
  /** `was`: the code the user started from, null for a new function. */
  saveFunction(connId: string, db: string, name: string, code: string, was: string | null): void
  deleteFunction(connId: string, db: string, name: string): void
  /** Can be stopped with `cancelRun`. */
  mapReduce(connId: string, db: string, coll: string, req: MapReduceRequest, runId: string): MapReduceResult
  mapReduceConvert(req: MapReduceRequest): MapReduceConversion

  // --- Users and roles ---
  allUsers(connId: string): UserInfo[]
  roleHolders(connId: string, role: RoleRef): RoleHolders
  userRights(connId: string, db: string, user: string): UserRights
  /** Resolves with the roles the other user has now. */
  copyRoles(connId: string, from: UserRef, to: UserRef, mode: CopyMode): RoleRef[]

  // --- Search indexes (Atlas, or a server with the search process) ---
  searchIndexes(connId: string, db: string, coll: string): SearchIndexList
  searchIndexCreate(connId: string, db: string, coll: string, name: string, type: SearchIndexType, definition: Doc): void
  searchIndexUpdate(connId: string, db: string, coll: string, name: string, definition: Doc): void
  searchIndexDrop(connId: string, db: string, coll: string, name: string): void

  // --- Indexes ---
  /** Use of the indexes counted by every member that can be reached (see IndexUsageReport). */
  indexUsage(connId: string, db: string, coll: string): IndexUsageReport
  /** Creates an index with its keys in the given order; resolves with its name. */
  indexCreate(connId: string, db: string, coll: string, index: WantedIndex): string
  /** Changes an index; a result other than `done` says what the user has to decide or what went wrong. */
  indexEdit(connId: string, db: string, coll: string, req: IndexEditRequest): IndexEditResult
  /** Values that would stop a unique index on these keys. */
  indexDuplicates(connId: string, db: string, coll: string, keys: KeyPairs, options: Doc): DuplicateReport
  /** Indexes that were dropped to be changed and could not be created again. */
  droppedIndexes(connId: string, db: string, coll: string): SavedIndex[]
  restoreDroppedIndex(connId: string, id: string): string
  forgetDroppedIndex(connId: string, id: string): void
}
