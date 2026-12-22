import type { RunRef } from './queryRuns'
import type { RefFind, RefFindResult, ReferrerReport } from './references'

/** Renderer-callable methods; implemented by `referenceHandlers()` in src/main/mongo/references.ts. They only read. */
export interface ReferencesApi {
  /** Looks for documents with one of these _id values in the given collections. */
  findReference(connId: string, req: RefFind, run?: RunRef): RefFindResult
  /** Fields of the given collections that hold the _id of a document of `coll`. */
  findReferrers(connId: string, db: string, coll: string, id: unknown, collections: string[], run?: RunRef): ReferrerReport
}
