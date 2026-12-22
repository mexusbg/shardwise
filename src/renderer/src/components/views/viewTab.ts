import { useMemo, useState } from 'react'
import type { TableLayout } from '@shared/tableLayout'
import { rememberLayout } from '../../lib/tableLayouts'
import { getTab, patchTab, useStore } from '../../state/store'
import type { QueryTab } from '../../state/store'

/** What a result view changes in its tab. */
export type ViewPatch = Partial<Pick<QueryTab, 'selection' | 'tablePath' | 'layout' | 'find'>>

/**
 * The tab a result view shows and how to change it. Results of aggregations, SQL and scripts come as a stand-in that
 * is no tab of the window: selection, open level, layout and find are kept here for them.
 */
export function useViewTab(given: QueryTab): [QueryTab, (p: ViewPatch) => void] {
  const [own, setOwn] = useState<{ docs: QueryTab['docs']; p: ViewPatch }>({ docs: given.docs, p: {} })
  const { id, docs } = given
  const real = useMemo(() => !!getTab(id), [id])
  const patch = useMemo(() => {
    if (!real)
      return (p: ViewPatch): void =>
        // The place in the old documents means nothing in the new ones.
        setOwn((o) => ({ docs, p: { ...(o.docs === docs ? o.p : { layout: o.p.layout, find: o.p.find }), ...p } }))
    return (p: ViewPatch): void => {
      patchTab(id, p)
      if (p.layout) saveLayout(id, p.layout)
    }
  }, [real, id, docs])
  if (real) return [given, patch]
  const p = own.docs === docs ? own.p : { layout: own.p.layout, find: own.p.find }
  return [{ ...given, ...p }, patch]
}

function saveLayout(tabId: string, layout: TableLayout): void {
  const t = getTab(tabId)
  const configId = t && useStore.getState().live[t.connId]?.configId
  if (t && configId) rememberLayout(configId, t.db, t.coll, layout)
}
