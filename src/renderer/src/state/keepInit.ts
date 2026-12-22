import { useEffect } from 'react'
import { isToolTab, patchToolTab, useStore } from './store'

/**
 * Keeps what is typed in a tool (pipeline, SQL) in its tab, so that a restored session, "Reopen closed tab" and
 * "Duplicate" bring it back. `parts` is merged into the tab's `init`; null keeps nothing yet.
 */
export function useKeepInit(tabId: string, parts: Record<string, unknown> | null): void {
  const json = parts && JSON.stringify(parts)
  useEffect(() => {
    if (!json) return
    const t = setTimeout(() => {
      const tab = useStore.getState().tabs.find((x) => x.id === tabId)
      if (!tab || !isToolTab(tab)) return
      const init = { ...(tab.init as object | undefined), ...(JSON.parse(json) as object) }
      if (JSON.stringify(init) !== JSON.stringify(tab.init)) patchToolTab(tabId, { init })
    }, 300)
    return () => clearTimeout(t)
  }, [tabId, json])
}
