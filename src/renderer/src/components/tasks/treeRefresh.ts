import type { TasksEvents } from '@shared/tasksApi'
import { dbKey, refreshCollections, refreshDatabases, useStore } from '../../state/store'
import { onTasksChanged } from './tasksClient'

type Wrote = NonNullable<TasksEvents['tasks:changed']['wrote']>

/** What the tree has to read again after a run: open connections, and of their databases those that were opened. */
export function staleInTree(wrote: Wrote, s: Pick<ReturnType<typeof useStore.getState>, 'live' | 'collections'>): { connId: string; dbs: string[] }[] {
  return Object.values(s.live).flatMap((l) => {
    const mine = wrote.filter((w) => w.configId === l.configId)
    if (!mine.length) return []
    const names = new Set([...(l.databases ?? []).map((d) => d.name), ...mine.flatMap((w) => (w.db ? [w.db] : []))])
    const all = mine.some((w) => w.db === null)
    return [{ connId: l.connId, dbs: [...names].filter((db) => s.collections[dbKey(l.connId, db)] && (all || mine.some((w) => w.db === db))) }]
  })
}

/** A task run that ended shows its new collections in the tree, also when its schedule started it. */
export const watchTaskWrites = (): (() => void) =>
  onTasksChanged((e) => {
    if (!e.wrote) return
    for (const { connId, dbs } of staleInTree(e.wrote, useStore.getState())) {
      void refreshDatabases(connId)
      for (const db of dbs) void refreshCollections(connId, db)
    }
  })
