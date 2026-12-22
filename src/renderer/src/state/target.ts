import { dbKey, isToolTab, useStore } from './store'
import type { AnyTab } from './store'

export interface Target {
  connId: string
  db?: string
  coll?: string
  isView?: boolean
}

const isView = (connId: string, db: string, coll: string): boolean => useStore.getState().collections[dbKey(connId, db)]?.find((c) => c.name === coll)?.type === 'view'

/** The collection a tab works on; GridFS tabs name a bucket and the Query Library only filters by one. */
export function tabTarget(t: AnyTab): Target {
  const coll = t.kind === 'query' || (isToolTab(t) && t.kind !== 'gridfs' && t.kind !== 'queries') ? t.coll : undefined
  return { connId: t.connId, db: t.db || undefined, coll, isView: t.kind === 'query' ? t.isView : !!coll && isView(t.connId, t.db, coll) }
}

/** Connection / database / collection the toolbar and app commands act on: the tree selection, else the active tab. */
export function currentTarget(): Target | null {
  const s = useStore.getState()
  if (s.treeSelection) {
    const [connId, db, ...rest] = s.treeSelection.split('/')
    const coll = rest.length ? rest.join('/') : undefined
    if (s.live[connId]) return { connId, db, coll, isView: !!coll && isView(connId, db, coll) }
  }
  const tab = s.tabs.find((t) => t.id === s.activeTab)
  if (tab && s.live[tab.connId]) return tabTarget(tab)
  const first = Object.keys(s.live)[0]
  return first ? { connId: first } : null
}

/** A database to open a shell or playground in when only the server is chosen. */
export const firstUserDb = (connId: string): string => useStore.getState().live[connId]?.databases?.find((d) => !['admin', 'local', 'config'].includes(d.name))?.name ?? 'test'
