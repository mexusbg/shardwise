import type { ObjectsApi } from '@shared/objectsApi'
import type { ConnectionManager } from '../mongo/manager'
import { collectionStats } from '../mongo/collStats'
import { createWanted, editIndex, findDuplicates } from '../mongo/indexEdit'
import type { DroppedIndexes } from '../mongo/indexEdit'
import { indexUsageReport } from '../mongo/indexes'
import { IndexSafety } from '../mongo/indexSafety'
import { memberReader } from '../mongo/members'
import * as search from '../mongo/searchIndexes'

type Handlers = { [K in keyof ObjectsApi]: (...args: Parameters<ObjectsApi[K]>) => Promise<ReturnType<ObjectsApi[K]>> | ReturnType<ObjectsApi[K]> }

/** Indexes, collections and other database objects, with what the app keeps about them. */
export class Objects {
  private safety: IndexSafety

  constructor(
    private mgr: ConnectionManager,
    userData: string
  ) {
    this.safety = new IndexSafety(userData)
  }

  private dropped(connId: string): DroppedIndexes {
    const configId = this.mgr.config(connId).id
    return { keep: (...a) => this.safety.keep(configId, ...a), note: (...a) => this.safety.note(...a), forget: (id) => this.safety.forget(id) }
  }

  handlers(): Handlers {
    const { mgr, safety } = this
    return {
      collectionStats: (connId, db, coll) => collectionStats(mgr.get(connId), db, coll),
      searchIndexes: (connId, db, coll) => search.listSearchIndexes(mgr.get(connId), db, coll),
      searchIndexCreate: (connId, db, coll, name, type, definition) => search.createSearchIndex(mgr.get(connId), db, coll, name, type, definition),
      searchIndexUpdate: (connId, db, coll, name, definition) => search.updateSearchIndex(mgr.get(connId), db, coll, name, definition),
      searchIndexDrop: (connId, db, coll, name) => search.dropSearchIndex(mgr.get(connId), db, coll, name),
      indexUsage: (connId, db, coll) => indexUsageReport(mgr.get(connId), db, coll, memberReader(mgr.config(connId))),
      indexCreate: (connId, db, coll, index) => createWanted(mgr.get(connId), db, coll, index),
      indexEdit: (connId, db, coll, req) => editIndex(mgr.get(connId), db, coll, req, this.dropped(connId)),
      indexDuplicates: (connId, db, coll, keys, options) => findDuplicates(mgr.get(connId), db, coll, keys, options),
      droppedIndexes: (connId, db, coll) => safety.list(mgr.config(connId).id, db, coll),
      restoreDroppedIndex: (connId, id) => safety.restore(mgr.get(connId), mgr.config(connId).id, id),
      forgetDroppedIndex: (_connId, id) => safety.forget(id)
    }
  }
}
