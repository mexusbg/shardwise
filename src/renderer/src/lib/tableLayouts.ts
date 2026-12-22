import { parseLayouts, withLayoutOf } from '@shared/tableLayout'
import type { LayoutMap, TableLayout } from '@shared/tableLayout'
import { viewKey } from '@shared/viewMap'

/** Table layout per connection and collection, kept in this window's localStorage (a UI convenience, not synced). */
const KEY = 'shardwise.tableLayouts'

function read(): LayoutMap {
  try {
    return parseLayouts(localStorage.getItem(KEY))
  } catch {
    return {}
  }
}

export const rememberedLayout = (configId: string, db: string, coll: string): TableLayout | undefined => read()[viewKey(configId, db, coll)]

export function rememberLayout(configId: string, db: string, coll: string, layout: TableLayout): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(withLayoutOf(read(), viewKey(configId, db, coll), layout)))
  } catch {
    // Storage full or unavailable: the layout lasts as long as the tab.
  }
}
