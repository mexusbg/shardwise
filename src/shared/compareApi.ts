import type { Doc } from './api'

/**
 * Diff & Sync contract. Two collections are streamed sorted by the match fields and merge-joined as raw BSON;
 * differing documents get a field-level diff. What differs is kept as small records (ids, fingerprints, changed
 * field names) that move to a temporary file when there are many, so lists, plan and sync cover everything.
 */

export interface CompareSide {
  connId: string
  db: string
  coll: string
  /** Applied to this side only; {} = whole collection. */
  filter: Doc
}

export type FieldMode = 'all' | 'include' | 'exclude'

/** Ways to call two values equal although their bytes differ. All off = strict. */
export interface CompareOptions {
  /** 1 (Int32), 1 (Int64), 1.0 (Double) and 1.00 (Decimal128) are equal. */
  numbers?: boolean
  /** Doubles that are at most this far apart are equal (with `numbers`: any two numbers). */
  tolerance?: number
  /** A missing field equals null. */
  missingIsNull?: boolean
  /** Lists with the same items in another order are equal. */
  ignoreArrayOrder?: boolean
  /** Documents with the same fields in another order are equal. */
  ignoreFieldOrder?: boolean
}

/** A field with another name in the target. Paths differ in the last name only (`address.zip` ↔ `address.postcode`). */
export interface FieldPair {
  source: string
  target: string
}

export interface CompareRequest {
  source: CompareSide
  target: CompareSide
  /** Field used to pair documents (dot path), default `_id`. */
  key: string
  /** Several match fields; replaces `key` when present. Names as in the source. */
  keys?: string[]
  /**
   * Compare all fields, only `paths`, or everything except `paths`. Names as in the source; a path goes through
   * lists (`items.price`, also written `items[].price` or `items.0.price`: all three mean every item).
   */
  fields: { mode: FieldMode; paths: string[] }
  /** Always ignored (e.g. `updatedAt`, `__v`). */
  ignore: string[]
  /** Compare only the first N source documents by key (and target documents in the same key range); 0 = all. */
  sample: number
  rename?: FieldPair[]
  /** Missing (requests saved by older versions): strict except for the field order. */
  options?: CompareOptions
  /**
   * Several documents with the same match values: `report` (default) lists the group as "not paired" and never
   * writes to it; `byId` pairs the first with the first, the second with the second… in the order of `_id`.
   */
  duplicates?: 'report' | 'byId'
}

/** `unpaired`: groups of documents that could not be paired one to one (or have a list in a match field). */
export type CompareCategory = 'onlySource' | 'onlyTarget' | 'different' | 'identical' | 'unpaired'
/** Categories a sync can act on. */
export type SyncCategory = 'onlySource' | 'onlyTarget' | 'different'

/** A value for display; `text` when a JavaScript value cannot show it exactly. */
export interface CompareValue {
  v?: unknown
  text?: string
}

/**
 * One differing path, read from source to target: `added` exists only in the target, `removed` only in the
 * source, `changed` in both with different values, `order` has the same fields in another order, `bytes` reads
 * the same but is stored differently.
 */
export interface FieldDiff {
  path: string
  kind: 'added' | 'removed' | 'changed' | 'order' | 'bytes'
  source?: CompareValue
  target?: CompareValue
  /** Path to pass to `compareApply` to take this from one side; missing when only the whole document can be taken. */
  take?: string[]
}

export type UnpairedReason = 'duplicates' | 'list' | 'unreadable'

export interface CompareEntry {
  category: CompareCategory
  /** Position in the category's full list; addresses the entry. */
  index: number
  /** Match values, one per match field. */
  key: CompareValue[]
  /** Changed fields, list positions as `[]` (not all of them when there are very many). */
  paths: string[]
  /** Number of differences. */
  total: number
  /** The other side has such a document, but its filter leaves it out: a sync does not touch this one. */
  outsideFilter?: boolean
  /** Only `_id` differs; a sync cannot change an `_id`. */
  idOnly?: boolean
  /** Synced, edited or found equal since the comparison. */
  settled?: boolean
  unpaired?: { reason: UnpairedReason; source: number; target: number }
}

export interface CompareCounts {
  sourceCount: number
  targetCount: number
  onlySource: number
  onlyTarget: number
  different: number
  identical: number
  /** Groups, not documents. */
  unpaired: number
}

export interface CompareSummary extends CompareCounts {
  jobId: string
  state: 'running' | 'done' | 'error' | 'cancelled'
  request: CompareRequest
  startedAt: Date
  ms: number
  /** Total documents expected (both sides), when known. */
  total?: number
  /** The list of identical documents stops here (counts stay exact). */
  identicalCap: number
  /** Sample mode stopped before the end of the source. */
  sampled: boolean
  error?: string
  /** A sync or an edit ran after this comparison. */
  stale: boolean
  /** Entries settled since (by a sync, an edit or a refresh), part of the counts above. */
  settled: Record<SyncCategory, number>
  /** Entries a sync leaves alone, part of the counts above. */
  outsideFilter: { onlySource: number; onlyTarget: number }
  idOnly: number
  /** Differ only in the order of fields. */
  orderOnly: number
  /** Changed fields and in how many documents, most frequent first. */
  changedFields: { path: string; docs: number }[]
  /** Of the fields to compare (mode `include`): those that no document has. */
  notFound?: string[]
  /** None of them was found: so many pairs of documents, of which nothing was compared (not part of `identical`). */
  notCompared?: number
  /** Both sides are one collection (also through two connections): syncing is refused. */
  sameCollection: boolean
}

export interface CompareListFilter {
  /** Only documents where this field differs (as in `changedFields`). */
  field?: string
  /** Text in the match values. */
  text?: string
}

export interface CompareResultPage {
  category: CompareCategory
  entries: CompareEntry[]
  /** Entries of this category that match the filter. */
  matched: number
  offset: number
}

/** One line of a document, written from its bytes: stored field order, duplicate names and odd values included. */
export interface DocNode {
  /** Name as stored; list items have none. */
  name?: string
  /** Path in source names, for matching with FieldDiff.path. */
  path: string
  open?: '{' | '['
  children?: DocNode[]
  value?: CompareValue
  /** Fields left out of a very long document (none of them differ). */
  skipped?: number
}

export interface CompareDoc {
  id: CompareValue
  root: DocNode
  /** The document editor can load and save this document without changing other values. */
  editable: boolean
  /** Fingerprint of the bytes, to detect changes. */
  hash: string
}

export interface CompareDetails {
  source: CompareDoc | null
  target: CompareDoc | null
  diffs: FieldDiff[]
  /** Differences beyond the ones listed. */
  more: number
  /** At least one side changed since the comparison. */
  changed: boolean
  /** Not paired: some documents of the group. */
  group?: { source: CompareDoc[]; target: CompareDoc[] }
}

export type SyncDirection = 'sourceToTarget' | 'targetToSource'

/** Entries of one category: these, or all that match a filter except some. */
export type SyncPick = { indexes: number[] } | { filter: CompareListFilter; except: number[] }

export interface SyncOptions {
  direction: SyncDirection
  insertMissing: boolean
  /** Delete documents that exist only on the receiving side. */
  deleteExtra: boolean
  /** Overwrite different documents: replace the whole document or `$set` / `$unset` only the differing paths. */
  overwrite: 'none' | 'replace' | 'set'
  /** Also write documents that the validation rules of the receiving collection refuse (needs that right). */
  bypassValidation?: boolean
  /**
   * For saved tasks: delete extra documents also when the giving side has none, which empties the receiving side.
   * Without it such a sync is refused: an empty source is more often an accident than an order.
   */
  emptySource?: boolean
}

/** Does this comparison delete documents of the receiving side? Saved tasks need an agreement for that. */
export const syncDeletesData = (r: { sync: Pick<SyncOptions, 'deleteExtra'>; dryRun?: boolean }): boolean => r.sync.deleteExtra && !r.dryRun

export interface SyncPlace {
  connId: string
  db: string
  coll: string
}

/** What the user agreed to. A sync that would do something else is refused before it writes. */
export interface SyncConfirmed {
  direction: SyncDirection
  from: SyncPlace
  into: SyncPlace
  /** The user was told that the giving side is empty, and what deleting then means. */
  fromEmpty: boolean
  insertMissing: boolean
  deleteExtra: boolean
  overwrite: SyncOptions['overwrite']
  bypassValidation: boolean
  inserts: number
  updates: number
  deletes: number
}

export interface SyncRequest extends SyncOptions {
  compareJobId: string
  /** Only chosen entries; categories not named take part with none. Missing = everything. */
  pick?: Partial<Record<SyncCategory, SyncPick>>
  /** Required from the window; saved tasks run without. */
  confirmed?: SyncConfirmed
}

export interface SyncOperation {
  op: 'insert' | 'delete' | 'replace' | 'update'
  key: CompareValue[]
  /** For `update`: the `$set` / `$unset` document. */
  update?: CompareValue
}

/** Dry run: exactly the documents a sync would write; those that change before it runs are skipped and reported. */
export interface SyncPlan {
  /** Namespace written to. */
  into: SyncPlace
  from: SyncPlace
  /** The giving side has no documents (that match its filter). */
  fromEmpty: boolean
  inserts: number
  deletes: number
  updates: number
  /** Chosen entries that a sync leaves alone (see CompareEntry). */
  leftAlone: number
  /** Large collections in which every match value has to be looked for without an index: this takes long. */
  noIndex?: SyncPlace[]
  /** First operations, for display. */
  sample: SyncOperation[]
}

export interface SyncProblem {
  op: 'insert' | 'delete' | 'overwrite'
  key: CompareValue[]
  /** `changed`: skipped, the document is no longer as compared. `refused`: the server did not accept the write. */
  kind: 'changed' | 'refused'
  reason: string
  /** Set when several pairs are synced. */
  coll?: string
}

export interface SyncResult {
  inserted: number
  deleted: number
  overwritten: number
  /** Skipped because a document changed after the comparison. */
  changed: number
  /** Refused by the server. */
  refused: number
  /** The first problems, by name. */
  problems: SyncProblem[]
}

export interface ApplyRequest {
  jobId: string
  category: CompareCategory
  index: number
  direction: SyncDirection
  /** FieldDiff.take of the chosen differences. */
  paths: string[][]
  /** Fingerprints of the documents shown; the write is refused when one of them changed. */
  seen: { source: string; target: string }
}

// ---------------------------------------------------------------------------
// Several collections
// ---------------------------------------------------------------------------

export interface CollectionPair {
  source: string
  target: string
}

export interface CompareSetRequest {
  source: { connId: string; db: string }
  target: { connId: string; db: string }
  /** Missing = every collection of the source database with the one of the same name. */
  pairs?: CollectionPair[]
  /** Everything but the sides; filters are empty. */
  base: Omit<CompareRequest, 'source' | 'target'>
}

export interface ComparePairRow {
  source: string | null
  target: string | null
  /** `source` / `target`: exists on that side only. `skipped`: not compared (`note` says why). */
  state: 'waiting' | 'running' | 'done' | 'error' | 'cancelled' | 'source' | 'target' | 'skipped'
  /** Comparison of this pair, for the other methods. */
  jobId?: string
  counts?: CompareSummary
  error?: string
  note?: string
  /** Documents of a collection that exists on one side only (estimate). */
  documents?: number
  /** Differences of indexes and collection options. */
  indexes?: number
  options?: number
}

export interface CompareSetSummary {
  jobId: string
  state: 'running' | 'done' | 'error' | 'cancelled'
  request: CompareSetRequest
  rows: ComparePairRow[]
  error?: string
}

export interface SetSyncRequest extends SyncOptions {
  setJobId: string
  /** Comparisons of the chosen pairs. */
  jobIds: string[]
  /** One per entry of `jobIds`, in the same order. */
  confirmed?: SyncConfirmed[]
}

export interface IndexDiff {
  name: string
  kind: 'onlySource' | 'onlyTarget' | 'different'
  /** Definition as text. */
  source?: string
  target?: string
  /** Shell command that creates the index of that side on the other one. */
  createOnTarget?: string
  createOnSource?: string
}

export interface CompareStructure {
  indexes: IndexDiff[]
  equalIndexes: number
  options: { name: string; source?: string; target?: string }[]
  /** What could not be read (for example no permission). */
  notes: string[]
}

export interface CompareExportRequest {
  jobId: string
  path: string
  format: 'csv' | 'jsonl'
  categories: CompareCategory[]
  /** Applied to every chosen category. */
  filter?: CompareListFilter
}

/** Renderer-callable methods; implemented by `compareHandlers()` in src/main/compare/compare.ts. */
export interface CompareApi {
  compareStart(req: CompareRequest): string
  compareSummary(jobId: string): CompareSummary
  compareResult(jobId: string, category: CompareCategory, offset: number, limit: number, filter?: CompareListFilter): CompareResultPage
  /** Both documents of an entry, read now, and their differences. */
  compareDetails(jobId: string, category: CompareCategory, index: number): CompareDetails
  /** Compares one entry again (after an edit); the entry as it is now. */
  compareRefresh(jobId: string, category: CompareCategory, index: number): CompareEntry
  /** Writes chosen fields of one document from the other side; the entry as it is now. */
  compareApply(req: ApplyRequest): CompareEntry
  compareStructure(jobId: string): CompareStructure
  compareExport(req: CompareExportRequest): string
  compareSyncPlan(req: SyncRequest): SyncPlan
  compareSyncStart(req: SyncRequest): string
  /** What a finished sync did, by its job id. */
  compareSyncResult(jobId: string): SyncResult
  compareSetStart(req: CompareSetRequest): string
  compareSetSummary(jobId: string): CompareSetSummary
  compareSetPlan(req: SetSyncRequest): SyncPlan[]
  compareSetSyncStart(req: SetSyncRequest): string
  compareCancel(jobId: string): void
  /** Frees the results. A sync or an export that uses them goes on and frees them at its end. */
  compareDispose(jobId: string): void
}
