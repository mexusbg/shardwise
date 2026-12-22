import { addRecent, parseRecents } from '@shared/recents'
import type { RecentCollection } from '@shared/recents'

/** Collections opened lately, kept in this window's localStorage (a UI convenience, not synced). */
const KEY = 'shardwise.recentCollections'

export function recentCollections(): RecentCollection[] {
  try {
    return parseRecents(localStorage.getItem(KEY))
  } catch {
    return []
  }
}

export function noteRecentCollection(r: RecentCollection): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(addRecent(recentCollections(), r)))
  } catch {
    // Storage full or unavailable: the start screen shows no recent collections.
  }
}
