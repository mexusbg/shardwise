import type { SavedTab } from '@shared/api'
import { popClosed, reinsert, replaceClosed, waitingTabs } from '@shared/closedTabs'
import { activate, isSplit, joinGroups, moveTab, otherSide, shownOn, sideOf, stepTab } from '@shared/tabGroups'
import type { TabLayout, TabSide } from '@shared/tabGroups'
import { runningWork, workOfConnection, workOfTabs } from '@shared/tabWork'
import type { TabWork } from '@shared/tabWork'
import { TOOL_NAMES, toolTitle } from '@shared/toolNames'
import { compareApi } from '../components/compare/compareClient'
import { askRunningWork } from '../components/RunningWork'
import { askUnsavedScripts } from '../components/UnsavedScripts'
import { forgetDraft, saveScript } from '../components/playground/saveScript'
import { flushPending } from './pendingInit'
import { runQuery, syncTextToVqb } from './queryActions'
import {
  closeTabs,
  connect,
  disconnect,
  errorText,
  isSplitShown,
  isToolTab,
  liveOf,
  openCollectionTab,
  openPlaygroundTab,
  openProfilerTab,
  openToolTab,
  patchTab,
  renameTab,
  tabLayout,
  toast,
  useStore,
  withLayout
} from './store'
import type { AnyTab, PlaygroundTab, ToolKind } from './store'
import { useTabWork } from './tabWork'

/** Actions on tabs that ask, reconnect or move them; the store itself only adds and removes. */

const get = useStore.getState
const setLayout = (change: (l: TabLayout) => TabLayout): void => useStore.setState((s) => withLayout(s.tabs, change(tabLayout(s))))

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

export const tabIcon = (t: AnyTab): string => (isToolTab(t) ? t.icon : t.kind === 'profiler' ? 'gauge' : t.kind === 'playground' ? 'code' : t.isView ? 'view' : 'collection')

/** The tab's own name, without one given by the user. */
export const standardLabel = (t: AnyTab): string => (t.kind === 'query' ? t.coll : t.kind === 'profiler' ? TOOL_NAMES.profiler : t.title)

export const tabLabel = (t: AnyTab): string => t.label ?? standardLabel(t)

/** "Local › shop.orders": where the tab works. */
export const tabPlace = (t: AnyTab, conn: string): string => {
  const coll = 'coll' in t && t.coll ? t.coll : ''
  return [conn, [t.db, coll].filter(Boolean).join('.')].filter(Boolean).join(' › ')
}

// ---------------------------------------------------------------------------
// Closing
// ---------------------------------------------------------------------------

export const unsavedScripts = (tabs: readonly AnyTab[]): PlaygroundTab[] => tabs.filter((t): t is PlaygroundTab => t.kind === 'playground' && t.dirty)

/** Would closing the window lose unsaved scripts? Counts those that wait for their connection. */
export const unsavedWork = (): boolean => unsavedScripts(get().tabs).length > 0 || waitingTabs(get().closedTabs).some((t) => t.kind === 'playground' && t.dirty)

/** Asks about scripts with unsaved edits among these tabs and saves them if wanted; false = keep everything open. */
async function settleScripts(ids: readonly string[]): Promise<boolean> {
  const scripts = unsavedScripts(get().tabs.filter((t) => ids.includes(t.id)))
  if (!scripts.length) return true
  // The first one is shown, so the question is about something on screen.
  if (!scripts.some((t) => t.id === get().activeTab)) setLayout((l) => activate(l, scripts[0].id))
  const answer = await askUnsavedScripts(scripts)
  if (answer === 'cancel') return false
  for (const t of scripts) {
    if (answer === 'discard') {
      if (!t.filePath) forgetDraft(t.title)
    } else if (!(await saveScript(t.id))) return false
  }
  return true
}

/** Asks about syncs that still run; false = keep everything open. */
async function settleWork(work: TabWork[], closing: 'tab' | 'connection'): Promise<boolean> {
  if (!work.length) return true
  const answer = await askRunningWork(work.map((w) => get().jobs[w.jobId]?.title ?? 'Sync'), closing)
  if (answer !== 'stop') return answer === 'goOn'
  const running = (): TabWork[] => runningWork(work, get().jobs)
  await Promise.all(running().map((w) => compareApi.compareCancel(w.jobId).catch(() => {})))
  // The write in progress ends first, so that the job can still say what it did.
  for (let i = 0; i < 150 && running().length; i++) await new Promise((r) => setTimeout(r, 100))
  return true
}

/** Close tabs; unsaved scripts and running syncs are asked about first. True when they were closed. */
export async function requestCloseTabs(ids: readonly string[]): Promise<boolean> {
  if (!ids.length || !(await settleScripts(ids)) || !(await settleWork(workOfTabs(useTabWork.getState().work, get().jobs, ids), 'tab'))) return false
  closeTabs(ids)
  if (ids.length > 1) toast(`Closed ${ids.length} tabs`, 'info', { label: 'Reopen', onClick: () => void reopenClosedTabs() })
  return true
}

export const requestCloseTab = (id: string): void => void requestCloseTabs([id])

/** Every other tab of the same group. */
export function requestCloseOthers(id: string): void {
  const l = tabLayout(get())
  const side = isSplitShown(get()) ? sideOf(l, id) : null
  void requestCloseTabs(l.order.filter((x) => x !== id && (side === null || sideOf(l, x) === side)))
}

export const requestCloseAll = (): void => void requestCloseTabs(get().tabs.map((t) => t.id))

export async function requestDisconnect(connId: string): Promise<void> {
  if (!(await settleScripts(get().tabs.filter((t) => t.connId === connId).map((t) => t.id)))) return
  if (await settleWork(workOfConnection(useTabWork.getState().work, get().jobs, connId), 'connection')) await disconnect(connId)
}

// ---------------------------------------------------------------------------
// Opening again
// ---------------------------------------------------------------------------

/** Opens a saved tab on a live connection; returns its id. */
export function openSavedTab(t: SavedTab, connId: string): string {
  const id = openSaved(t, connId)
  if (t.label) renameTab(id, t.label)
  return id
}

function openSaved(t: SavedTab, connId: string): string {
  if (t.kind === 'query') {
    const id = openCollectionTab(connId, t.db, t.coll, t.isView)
    // `noAutoLoad` keeps the tab's own default-query loader from replacing the restored text.
    // Sessions saved before collation support keep the tab's default collation.
    const collation = typeof t.query.collation === 'string' ? { collationText: t.query.collation } : {}
    patchTab(id, {
      noAutoLoad: true,
      queryText: t.query.query,
      projectionText: t.query.projection,
      sortText: t.query.sort,
      skipText: t.query.skip,
      limitText: t.query.limit,
      ...collation,
      hintText: t.query.hint ?? '',
      view: (t.view as string) === 'tree' ? 'list' : t.view,
      pageSize: t.pageSize,
      ...(t.readOnly ? { readOnly: true } : {})
    })
    // Show the restored query in the Filter Builder too, so editing there does not replace it.
    syncTextToVqb(id, 'query')
    syncTextToVqb(id, 'projection')
    syncTextToVqb(id, 'sort')
    // Settings → Browsing data → "Run the query when a collection opens" applies to restored tabs too.
    if (get().settings.runQueryOnOpen) void runQuery(id)
    return id
  }
  if (t.kind === 'playground') return openPlaygroundTab(connId, t.db, { code: t.code, language: t.language, filePath: t.filePath, title: t.title, dirty: t.dirty, restored: true })
  if (t.kind === 'profiler') return openProfilerTab(connId, t.db)
  // Titles of older sessions may use a tool's former name.
  return openToolTab({ kind: t.tool as ToolKind, connId, db: t.db, coll: t.coll, title: toolTitle(t.tool, t), icon: t.icon, init: t.init })
}

/** Connects the saved connections these tabs need; ids of live connections by saved id. */
export async function connectFor(tabs: readonly SavedTab[]): Promise<Map<string, string>> {
  const known = new Set(get().connections.map((c) => c.id))
  const out = new Map<string, string>()
  for (const id of new Set(tabs.map((t) => t.configId))) {
    const connId = known.has(id) ? (liveOf(id)?.connId ?? (await connect(id))) : null
    if (connId) out.set(id, connId)
  }
  return out
}

let reopening = false

const tryAgain = { label: 'Try again', onClick: () => void reopenClosedTabs(true) }

/** Says that tabs could not be opened, and offers another try when they wait for their connection. */
export const toastNotRestored = (n: number, waiting: boolean): void => toast(`${n} tab${n === 1 ? '' : 's'} could not be restored (connection unavailable)`, 'error', waiting ? tryAgain : undefined)

/**
 * Bring back the tab(s) closed last, with their queries, at their old places. Connects again if needed.
 * `waiting`: those that could not be opened before, whatever was closed since.
 */
export async function reopenClosedTabs(waiting = false): Promise<void> {
  if (reopening) return
  const { batch } = popClosed(waiting ? get().closedTabs.filter((b) => b.waiting) : get().closedTabs)
  if (!batch) return toast(waiting ? 'These tabs are open again' : 'No closed tab to reopen')
  reopening = true
  try {
    const conns = await connectFor(batch.tabs.map((t) => t.tab))
    const back = batch.tabs.flatMap((t, i) => {
      const connId = conns.get(t.tab.configId)
      return connId ? [{ id: openSavedTab(t.tab, connId), index: t.index, active: i === batch.active }] : []
    })
    if (!back.length) return batch.waiting ? toastNotRestored(batch.tabs.length, true) : toast('The connection of the closed tab is not available', 'error')
    // What could not be opened stays on the list for another try.
    const left = batch.tabs.filter((t) => !conns.has(t.tab.configId))
    useStore.setState((s) => ({
      closedTabs: replaceClosed(s.closedTabs, batch, left),
      ...withLayout(s.tabs, activate({ ...tabLayout(s), order: reinsert(tabLayout(s).order, back) }, (back.find((b) => b.active) ?? back[back.length - 1]).id))
    }))
    if (left.length) toastNotRestored(left.length, !!batch.waiting)
  } catch (e) {
    toast(`Could not reopen: ${errorText(e)}`, 'error')
  } finally {
    reopening = false
  }
}

/** Open the same collection, script or tool again in a new tab. */
export function duplicateTab(tab: AnyTab): void {
  flushPending([tab.id])
  const t = get().tabs.find((x) => x.id === tab.id) ?? tab
  if (t.kind === 'query') {
    const id = openCollectionTab(t.connId, t.db, t.coll, t.isView)
    // `noAutoLoad` keeps the new tab's default-query loader from replacing the copied text.
    patchTab(id, {
      noAutoLoad: true,
      queryText: t.queryText,
      projectionText: t.projectionText,
      sortText: t.sortText,
      skipText: t.skipText,
      limitText: t.limitText,
      collationText: t.collationText,
      hintText: t.hintText,
      pageSize: t.pageSize,
      view: t.view,
      readOnly: t.readOnly
    })
    syncTextToVqb(id, 'query')
    syncTextToVqb(id, 'projection')
    syncTextToVqb(id, 'sort')
    void runQuery(id)
  } else if (t.kind === 'playground') {
    openPlaygroundTab(t.connId, t.db, { code: t.code, language: t.language, title: `${t.title} (copy)`, dirty: t.dirty })
  } else if (t.kind === 'profiler') {
    openProfilerTab(t.connId, t.db)
  } else {
    const { id: _id, label: _label, ...rest } = t
    openToolTab(rest)
  }
}

// ---------------------------------------------------------------------------
// Two groups
// ---------------------------------------------------------------------------

/** Why a tab cannot go to the other side right now, or null. */
export function splitProblem(id: string | null = get().activeTab): string | null {
  const s = get()
  if (!id) return 'Open a tab first'
  if (!s.wide) return 'The window is too narrow for two groups'
  if (!isSplit(tabLayout(s)) && s.tabs.length < 2) return 'Two groups need at least two tabs'
  return null
}

/** Put a tab into a group, before another tab or at the end. */
export const placeTab = (id: string, side: TabSide, before: string | null = null): void => setLayout((l) => moveTab(l, id, side, before))

/** Split the window with this tab on the right, or move it to the other group. */
export function moveToOtherSide(id: string | null = get().activeTab): void {
  const problem = splitProblem(id)
  if (problem || !id) return toast(problem ?? 'Open a tab first')
  placeTab(id, otherSide(sideOf(tabLayout(get()), id)))
}

export const joinTabGroups = (): void => setLayout(joinGroups)

/** Moves the keyboard to the tab shown in the other group. */
export function focusOtherSide(): boolean {
  if (!isSplitShown(get())) return false
  const l = tabLayout(get())
  const id = shownOn(l, otherSide(sideOf(l, l.active)))
  if (!id) return false
  setLayout((x) => activate(x, id))
  focusPanel(id)
  return true
}

export const panelId = (tabId: string): string => `panel-${tabId}`
export const tabElementId = (tabId: string): string => `tab-${tabId}`

export function focusPanel(tabId: string): void {
  requestAnimationFrame(() => document.getElementById(panelId(tabId))?.focus({ preventScroll: true }))
}

/** Next or previous tab of the group with the focus (of all tabs while one group is shown). */
export function switchTab(delta: 1 | -1): boolean {
  const s = get()
  const id = stepTab(tabLayout(s), delta, !isSplitShown(s))
  if (!id) return false
  setLayout((l) => activate(l, id))
  return true
}
