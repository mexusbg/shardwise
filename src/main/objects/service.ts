import type { ObjectsApi } from '@shared/objectsApi'
import type { ConnectionManager } from '../mongo/manager'
import { collectionStats } from '../mongo/collStats'
import { createWanted, editIndex, findDuplicates } from '../mongo/indexEdit'
import type { DroppedIndexes } from '../mongo/indexEdit'
import { indexUsageReport } from '../mongo/indexes'
import { IndexSafety } from '../mongo/indexSafety'
import { memberReader } from '../mongo/members'
import * as search from '../mongo/searchIndexes'
import * as users from '../mongo/users'
import { Schemas } from './schemas'

type Handlers = { [K in keyof ObjectsApi]: (...args: Parameters<ObjectsApi[K]>) => Promise<ReturnType<ObjectsApi[K]>> | ReturnType<ObjectsApi[K]> }

/** Indexes, collections and other database objects, with what the app keeps about them. */
export class Objects {
  private safety: IndexSafety
  private schemas: Schemas

  constructor(
    private mgr: ConnectionManager,
    userData: string,
    /** Time limit of the user's settings for a query on this connection; 0 = none. */
    private maxTimeMS: (connId: string) => Promise<number> = async () => 0
  ) {
    this.safety = new IndexSafety(userData)
    this.schemas = new Schemas(userData)
  }

  private dropped(connId: string): DroppedIndexes {
    const configId = this.mgr.config(connId).id
    return { keep: (...a) => this.safety.keep(configId, ...a), note: (...a) => this.safety.note(...a), forget: (id) => this.safety.forget(id) }
  }

  /** Removes what the app kept about a deleted connection. */
  async forgetConnection(configId: string): Promise<void> {
    await this.schemas.forget(configId)
  }

  handlers(): Handlers {
    const { mgr, safety } = this
    return {
      collectionStats: (connId, db, coll) => collectionStats(mgr.get(connId), db, coll),
      schemaRun: async (connId, db, coll, req, runId) => this.schemas.run(mgr.get(connId), db, coll, req, runId, await this.maxTimeMS(connId)),
      schemaProgress: (runId) => this.schemas.progress(runId),
      schemaStop: (runId) => this.schemas.stop(runId),
      schemaSnapshots: (connId, db, coll) => this.schemas.snapshots(mgr.config(connId).id, db, coll),
      schemaSaveSnapshot: (connId, db, coll, name, source, report) => this.schemas.saveSnapshot(mgr.config(connId).id, db, coll, name, source, report),
      schemaDeleteSnapshot: (connId, db, coll, id) => this.schemas.deleteSnapshot(mgr.config(connId).id, db, coll, id),
      fieldNotes: (connId, db, coll) => this.schemas.notes(mgr.config(connId).id, db, coll),
      setFieldNote: (connId, db, coll, path, note) => this.schemas.setNote(mgr.config(connId).id, db, coll, path, note),
      allUsers: (connId) => users.listAllUsers(mgr.get(connId)),
      roleHolders: (connId, role) => users.whoHasRole(mgr.get(connId), role),
      userRights: (connId, db, user) => users.userRights(mgr.get(connId), db, user),
      copyRoles: (connId, from, to, mode) => users.copyRoles(mgr.get(connId), from, to, mode),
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
