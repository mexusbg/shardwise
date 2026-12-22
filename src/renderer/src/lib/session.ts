import type { SavedSession, SavedTab } from '@shared/api'
import { pushClosed, waitingTabs } from '@shared/closedTabs'
import { activate, otherSide, shownOn, sideOf } from '@shared/tabGroups'
import { api } from './api'
import { saveTab } from '../state/savedTabs'
import { tabLayout, useStore, withLayout } from '../state/store'
import { connectFor, openSavedTab, toastNotRestored } from '../state/tabs'

const SAVE_DELAY_MS = 1500

/** Plain-JSON snapshot of the open tabs, keyed by saved connection (not live connection ids). */
function snapshot(): SavedSession {
  const s = useStore.getState()
  const out: SavedTab[] = []
  const ids: string[] = []
  for (const t of s.tabs) {
    const configId = s.live[t.connId]?.configId
    if (!configId) continue
    out.push(saveTab(t, configId))
    ids.push(t.id)
  }
  // Tabs that wait for their connection come last, so that the numbers below fit the open ones.
  out.push(...waitingTabs(s.closedTabs).filter((t) => s.connections.some((c) => c.id === t.configId)))
  const l = tabLayout(s)
  const right = ids.flatMap((id, i) => (l.right.includes(id) ? [i] : []))
  const split = right.length > 0 && right.length < ids.length
  const other = split ? shownOn(l, otherSide(sideOf(l, l.active))) : null
  return { savedAt: new Date(), tabs: out, active: ids.indexOf(s.activeTab ?? ''), ...(split ? { right, other: ids.indexOf(other ?? '') } : {}) }
}

let timer: ReturnType<typeof setTimeout> | undefined
let lastJson = ''
/** Tabs are being restored, which can take long: until then the file is the only place that has them all. */
let restoring = false

function scheduleSave(): void {
  clearTimeout(timer)
  timer = setTimeout(() => {
    if (restoring) return
    const s = snapshot()
    // Until the user decided whether to restore the last session, its tabs stay in the file behind the open ones.
    const { pendingSession } = useStore.getState()
    if (pendingSession) {
      if (!s.tabs.length) return
      s.tabs.push(...pendingSession.tabs)
    }
    const json = JSON.stringify({ ...s, savedAt: 0 })
    if (json === lastJson) return
    lastJson = json
    void api.saveSession(s).catch(() => {})
  }, SAVE_DELAY_MS)
}

/** Start persisting the tab list (call once after the initial load). */
export function trackSession(): () => void {
  const unsub = useStore.subscribe((state, prev) => {
    if (state.tabs !== prev.tabs || state.activeTab !== prev.activeTab || state.rightTabs !== prev.rightTabs || state.closedTabs !== prev.closedTabs || (state.pendingSession !== prev.pendingSession && state.tabs.length)) scheduleSave()
  })
  return unsub
}

/** Reconnect the saved connections and reopen the tabs. */
export async function restoreSession(session: SavedSession): Promise<void> {
  restoring = true
  try {
    await openSession(session)
  } finally {
    restoring = false
    scheduleSave()
  }
}

async function openSession(session: SavedSession): Promise<void> {
  useStore.setState({ pendingSession: null })
  const conns = await connectFor(session.tabs)
  const opened = session.tabs.map((t) => {
    const connId = conns.get(t.configId)
    return connId ? openSavedTab(t, connId) : ''
  })
  const at = (i: number | undefined): string | null => (i !== undefined && opened[i]) || null
  const right = (Array.isArray(session.right) ? session.right : []).flatMap((i) => at(i) ?? [])
  useStore.setState((s) => {
    let l = tabLayout(s)
    if (right.length && right.length < l.order.length) l = { ...l, right }
    for (const id of [at(session.other), at(session.active)]) if (id) l = activate(l, id)
    return withLayout(s.tabs, l)
  })
  const missing = opened.filter((id) => !id).length
  if (!missing) return
  // Tabs of deleted connections can never be opened again.
  const { connections } = useStore.getState()
  const left = session.tabs.flatMap((tab, index) => (!opened[index] && connections.some((c) => c.id === tab.configId) ? [{ tab, index }] : []))
  const active = left.findIndex((t) => t.index === session.active)
  useStore.setState((s) => ({ closedTabs: pushClosed(s.closedTabs, { tabs: left, active, waiting: true }) }))
  toastNotRestored(missing, left.length > 0)
}

/** Decide what to do with the previous session at startup. */
export async function initSession(): Promise<void> {
  const session = await api.getSession().catch(() => null)
  const { settings } = useStore.getState()
  if (session && session.tabs.length) {
    if (settings.restoreSession === 'always') await restoreSession(session)
    else if (settings.restoreSession !== 'never') useStore.setState({ pendingSession: session })
  }
  trackSession()
}
