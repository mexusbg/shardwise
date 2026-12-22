import type { Doc, QueryHint } from './api'

/**
 * Copy / paste of collections and databases, possibly across connections. Documents are streamed in batches;
 * indexes, collection options and views are recreated on the target. Also: query results into a collection, single
 * indexes, and the users and roles of a database.
 */

/** What to do when a target collection already exists. */
export type CopyConflict = 'abort' | 'drop' | 'empty' | 'merge' | 'replace' | 'newIds'

export const COPY_CONFLICT_LABELS: Record<CopyConflict, string> = {
  abort: 'Abort',
  drop: 'Drop target first',
  empty: 'Empty the target, keep its indexes',
  merge: 'Merge (skip duplicates)',
  replace: 'Replace duplicates',
  newIds: 'Insert all with a new _id'
}

/** Shown under the chosen policy. */
export const COPY_CONFLICT_HINTS: Record<CopyConflict, string> = {
  abort: 'Nothing is copied while a target collection exists. Rename the target or choose another option.',
  drop: 'Deletes the target collection with all its documents and indexes, then creates it again like the source. A sharded target is sharded again with the same key.',
  empty: 'Deletes all documents of the target collection, but keeps the collection itself: indexes, options, validation rules and sharding stay as they are.',
  merge: 'Adds documents whose _id the target does not have. Documents that are already there stay unchanged.',
  replace: 'Adds new documents and overwrites the ones with the same _id. Other documents in the target stay.',
  newIds: 'Adds every document again under a new _id; all other fields stay as they are. References to the old _ids in other documents are not updated. New collections keep their _ids.'
}

/** Policies that remove documents or whole collections from the target. */
export const isDestructive = (c: CopyConflict): boolean => c === 'drop' || c === 'empty'

export const DEFAULT_COLLECTIONS_AT_ONCE = 3
export const MAX_COLLECTIONS_AT_ONCE = 8

export interface CopyOptions {
  documents: boolean
  indexes: boolean
  /** Validator, collation, capped / time-series / clustered options (applied when the target is created). */
  collectionOptions: boolean
  /** Recreate views with the same pipeline (views are created last). */
  views: boolean
  conflict: CopyConflict
  batchSize: number
  /** Collections copied at the same time; 1 = one after the other (default 3). */
  collectionsAtOnce?: number
}

export interface CopyItem {
  source: string
  target: string
  /** Only for a single collection: copy the matching documents. */
  filter?: Doc
  /** Overrides the general choice for this collection. */
  conflict?: CopyConflict
}

/** Users and roles of the source database. Existing ones on the target are never changed. */
export interface CopySecurity {
  roles: boolean
  /** Servers do not hand out passwords: each user needs a new one. Never saved with a task. */
  users: { user: string; password: string }[]
}

export interface CopyRequest {
  source: { connId: string; db: string }
  target: { connId: string; db: string }
  /** Collections and views to copy; omitted = every collection and view of the source database. */
  items?: CopyItem[]
  options: CopyOptions
  security?: CopySecurity
  /** Saved tasks: the user agreed that every run deletes target data ("drop", "empty") without asking. */
  destructiveConsent?: boolean
}

export type CopyEntryType = 'collection' | 'view' | 'timeseries'

/** Does the copy delete documents or collections the target already has, in one of its collections at least? */
export const deletesTargetData = (r: Pick<CopyRequest, 'items' | 'options'>): boolean => isDestructive(r.options.conflict) || !!r.items?.some((i) => i.conflict && isDestructive(i.conflict))

export interface CopyPlanEntry {
  source: string
  target: string
  type: CopyEntryType
  /** The target namespace already exists. */
  exists: boolean
  /** What the target is now. */
  targetType?: CopyEntryType
  /** Estimated documents (-1 = unknown, 0 for views). */
  count: number
  viewOn?: string
}

export interface CopyPlan {
  entries: CopyPlanEntry[]
  targetDbExists: boolean
  /** Source names that were requested but do not exist. */
  missing: string[]
  /** `system.*` collections of the source; they are never copied. */
  systemCollections: string[]
}

export interface CopyTargetInfo {
  type: CopyEntryType
  /** Estimated documents (-1 = unknown, 0 for views). */
  count: number
  /** Shard key as text when the collection is sharded; '?' when it is, but the key cannot be read. */
  shardKey?: string
}

/** What the target database holds now; the dialog checks it before anything can be started. */
export interface CopyTargetCheck {
  /** Every collection and view of the target database. */
  names: string[]
  /** Details of the requested names that exist; a list, because any name is allowed, also `__proto__` (see `targetInfos`). */
  found: ({ name: string } & CopyTargetInfo)[]
  /** Whether both connections reach the same server; `unknown`: the servers do not tell. */
  sameServer: 'same' | 'different' | 'unknown'
}

export interface CopySecurityPlan {
  roles: { role: string; exists: boolean }[]
  users: { user: string; roles: string; exists: boolean }[]
}

export interface CopyIndexesRequest {
  source: { connId: string; db: string; coll: string }
  names: string[]
  target: { connId: string; db: string; coll: string }
}

/** A query or pipeline whose result is copied. */
export type CopyResultSource = { connId: string; db: string; coll: string } & (
  | { kind: 'find'; filter?: Doc; projection?: Doc | null; sort?: Doc | null; skip?: number; limit?: number; collation?: Doc | null; hint?: QueryHint | null }
  | { kind: 'aggregate'; pipeline: Doc[]; allowDiskUse?: boolean; collation?: Doc | null; hint?: QueryHint | null }
)

export interface CopyResultRequest {
  source: CopyResultSource
  target: { connId: string; db: string; coll: string }
  /** For an existing target. `newIds` gives every document a new _id, in a new collection too. */
  conflict: CopyConflict
  batchSize?: number
}

/** Renderer-callable methods; implemented by `copyHandlers()` in src/main/copy/copy.ts. */
export interface CopyApi {
  copyPlan(req: CopyRequest): CopyPlan
  /** Reads what the target holds; `names`: the target names whose details are needed. */
  copyCheckTarget(source: CopyRequest['source'], target: CopyRequest['target'], names: string[]): CopyTargetCheck
  copyStart(req: CopyRequest): string
  copyCancel(jobId: string): void
  copySecurityPlan(source: CopyRequest['source'], target: CopyRequest['target']): CopySecurityPlan
  copyIndexesStart(req: CopyIndexesRequest): string
  copyResultStart(req: CopyResultRequest): string
}
