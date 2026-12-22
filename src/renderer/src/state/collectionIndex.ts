import { create } from 'zustand'
import type { CollectionInfo } from '@shared/api'
import { emptyListState, ListLoader } from '@shared/listLoader'
import type { ListState } from '@shared/listLoader'
import { api } from '../lib/api'
import { dbKey, useStore } from './store'

/**
 * Collection names of databases that were never opened in the tree, for the tree filter and "Go to collection".
 * Names only: no counts are asked for, and the tree itself does not change.
 */
export const useCollectionIndex = create<ListState<CollectionInfo[]>>(() => emptyListState())

const loader = new ListLoader<CollectionInfo[]>(
  (key) => {
    const slash = key.indexOf('/')
    return api.listCollections(key.slice(0, slash), key.slice(slash + 1))
  },
  (s) => useCollectionIndex.setState(s)
)

/** Load what the tree does not have yet, a few databases at a time. */
export function searchAllDatabases(retryFailed = false): void {
  const { live, collections } = useStore.getState()
  const missing = Object.values(live).flatMap((l) => (l.databases ?? []).map((d) => dbKey(l.connId, d.name)).filter((k) => !collections[k]))
  loader.want(missing, retryFailed)
}

export const stopSearch = (): void => loader.stop()

/** "shop", or "shop on Local" with several connections open. */
export function databaseLabel(key: string): string {
  const { live } = useStore.getState()
  const slash = key.indexOf('/')
  const db = key.slice(slash + 1)
  return Object.keys(live).length > 1 ? `${db} on ${live[key.slice(0, slash)]?.name ?? 'a closed connection'}` : db
}
