import type { Doc } from './api'
import type { CollStats } from './collStats'
import type { IndexUsageReport } from './indexAdvice'
import type { DuplicateReport, IndexEditRequest, IndexEditResult, KeyPairs, SavedIndex, WantedIndex } from './indexEdit'

/** Indexes, collections and other database objects. Implemented by src/main/objects/service.ts. */
export interface ObjectsApi {
  // --- Collections ---
  /** Sizes and counts; what cannot be read is left out with a reason. */
  collectionStats(connId: string, db: string, coll: string): CollStats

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
