import { create } from 'zustand'
import type { TableLayout } from '@shared/tableLayout'
import type { DocIssue } from '@shared/docIssues'
import type { QueryHint } from '@shared/api'
import type {
  AppSettings,
  CollectionInfo,
  DatabaseInfo,
  DefaultQueryScope,
  Doc,
  JobProgress,
  SavedSession,
  PlaygroundLanguage,
  PlaygroundLog,
  PlaygroundResult
} from '@shared/api'
import type { ConnectionConfig } from '@shared/connection'
import { askSecrets } from '../components/connections/askSecrets'
import { confirmServers } from '../components/connections/confirmShared'
import { endAttempt, failAttempt, startAttempt, stepAttempt } from './connectProgress'
import { flushPending } from './pendingInit'
import { saveTab } from './savedTabs'
import { newGroup } from '@shared/vqb/types'
import type { Group, ProjectionItem, SortItem } from '@shared/vqb/types'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { activate, addTab, removeTabs, shownOn } from '@shared/tabGroups'
import type { TabLayout } from '@shared/tabGroups'
import { pushClosed } from '@shared/closedTabs'
import type { ClosedBatch } from '@shared/closedTabs'
import { freeTitle, takenTitles } from '@shared/scriptTitles'
import { toolTitle } from '@shared/toolNames'
import { effectiveCollation, formatCollation } from '@shared/collation'
import { applyDateSettings } from '../lib/datetime'
import { applyUiSettings } from '../lib/uiPrefs'
import { rememberedLayout } from '../lib/tableLayouts'
import { rememberedView } from '../lib/viewMemory'
import { noteConnectionUse } from '../lib/connectionUsage'
import { noteRecentCollection } from '../lib/recents'
import { api } from '../lib/api'

export interface LiveConn {
  connId: string
  configId: string
  /** host:port when only this member of the replica set was opened (see connectMember). */
  member?: string
  name: string
  color?: string
  serverVersion: string
  topology: string
  databases?: DatabaseInfo[]
  loading?: boolean
  error?: string
  /** The saved connection is read-only: every write is refused (here and in the main process). */
  readOnly?: boolean
}

export type ViewMode = 'table' | 'list' | 'json' | 'explain' | 'code'

export interface VqbState {
  root: Group
  projection: ProjectionItem[]
  sort: SortItem[]
  useQuery: boolean
  useProjection: boolean
  useSort: boolean
  /** Set when the query text cannot be shown in the builder. */
  unsupported?: string
  /** Rule id with an invalid value. */
  errorRuleId?: string
  errorMessage?: string
}

export interface AppliedQuery {
  filter: Doc
  projection: Doc | null
  sort: Doc | null
  skip: number
  limit: number
  /** null = none. */
  collation: Doc | null
  hint?: QueryHint | null
}

export type ExplainVerbosity = 'queryPlanner' | 'executionStats' | 'allPlansExecution'

export interface ExplainState {
  loading: boolean
  verbosity: ExplainVerbosity
  result?: Doc
  error?: string
  /** Ended by the time limit. */
  timedOut?: boolean
  startedAt?: number
  /** The query that was explained. */
  query?: AppliedQuery
}

interface TabBase {
  id: string
  /** Name given by the user ("Rename tab"); without one the tab shows its collection or tool. */
  label?: string
}

export interface QueryTab extends TabBase {
  kind: 'query'
  connId: string
  db: string
  coll: string
  isView: boolean
  /** Set on the stand-in for a pipeline result: the collection its documents can be edited in, or why they cannot. */
  resultOf?: { coll: string } | { why: string }
  queryText: string
  projectionText: string
  sortText: string
  skipText: string
  limitText: string
  /** Collation as shell text (`{ locale: 'bg', strength: 2 }`); empty = none. */
  collationText: string
  /** Index hint: a name, or keys / `{ $natural: 1 }` as a document; empty = none (src/shared/hint.ts). */
  hintText: string
  /** Time limit in ms the user chose for this tab after a query ran into one; 0 = none. */
  timeLimitMS?: number
  pageSize: number
  page: number
  docs: Doc[] | null
  /** What the documents cannot show exactly, by position in `docs`. */
  issues?: Record<number, DocIssue[]>
  hasMore: boolean
  loading: boolean
  /** When the query, count or explain that is running now was started. */
  runStartedAt?: number
  /** The last run was stopped by the user after this many ms; the documents shown are older. */
  stoppedAfterMS?: number
  error?: { part: 'query' | 'projection' | 'sort' | 'collation' | 'hint' | 'run'; message: string; timedOut?: boolean }
  ms?: number
  count?: number | null
  counting?: boolean
  applied?: AppliedQuery
  view: ViewMode
  tablePath: string[]
  /** Columns of the table view as the user arranged them; remembered per connection and collection. */
  layout?: TableLayout
  /** Find in the shown documents; undefined = closed. */
  find?: { text: string; matchCase?: boolean; at: number }
  readOnly: boolean
  /** Set on the copy shown while values are hidden (sensitive-data mode): `docs` holds placeholders, never act on them. */
  valuesHidden?: true
  vqbOpen: boolean
  vqb: VqbState
  selection: number[]
  /** Bumped to make views re-render after in-place edits. */
  rev: number
  /** Scope of the saved default query applied when the tab opened. */
  defaultScope?: DefaultQueryScope
  explain?: ExplainState
  /** Number of query values auto-cast to ObjectId / Date on the last run. */
  casts?: number
  /** Set on restored tabs: the tab neither loads the default query nor runs on open. */
  noAutoLoad?: boolean
}

/** Query Profiler / current operations for one database. */
export interface ProfilerTab extends TabBase {
  kind: 'profiler'
  connId: string
  db: string
}

/** JS / TS / Mongoose playground bound to a connection and database. */
export interface PlaygroundTab extends TabBase {
  kind: 'playground'
  connId: string
  db: string
  title: string
  code: string
  language: PlaygroundLanguage
  filePath?: string
  dirty: boolean
  running: boolean
  runId?: string
  logs: PlaygroundLog[]
  result?: PlaygroundResult
  view: ViewMode
}

/** Phase 2 tools. Each view keeps its own working state while the tab stays mounted. */
export type ToolKind = 'aggregation' | 'indexes' | 'shell' | 'queries' | 'schema' | 'sql' | 'users' | 'compare' | 'migration' | 'masking' | 'reschema' | 'history' | 'tasks' | 'gridfs' | 'search' | 'server' | 'collstats' | 'validation' | 'searchindexes' | 'functions' | 'mapreduce'

export interface ToolTab extends TabBase {
  kind: ToolKind
  connId: string
  db: string
  coll?: string
  title: string
  icon: string
  /** Initial content passed by whoever opened the tab (e.g. a pipeline from a query tab). */
  init?: unknown
}

export type AnyTab = QueryTab | ProfilerTab | PlaygroundTab | ToolTab

const TOOL_KINDS: string[] = ['aggregation', 'indexes', 'shell', 'queries', 'schema', 'sql', 'users', 'compare', 'migration', 'masking', 'reschema', 'history', 'tasks', 'gridfs', 'search', 'server', 'collstats', 'searchindexes', 'functions', 'mapreduce', 'validation']
export const isToolTab = (t: AnyTab): t is ToolTab => TOOL_KINDS.includes(t.kind)

export interface ToastAction {
  label: string
  onClick: () => void
}

export interface Toast {
  id: number
  kind: 'info' | 'success' | 'error'
  text: string
  action?: ToastAction
  /** How often the same message came while it was shown. */
  times: number
}

interface State {
  settings: AppSettings
  connections: ConnectionConfig[]
  live: Record<string, LiveConn>
  expanded: Record<string, boolean>
  collections: Record<string, CollectionInfo[] | undefined>
  counts: Record<string, number | undefined>
  tabs: AnyTab[]
  /** The tab with the focus: shortcuts, status bar, tree and assistant act on it. With two groups the other one shows a tab too. */
  activeTab: string | null
  /** Tabs of the right group; empty = one group. */
  rightTabs: string[]
  /** Used tabs, most recent first. */
  recentTabs: string[]
  /** The window is wide enough to show two groups side by side. */
  wide: boolean
  closedTabs: ClosedBatch[]
  toasts: Toast[]
  jobs: Record<string, JobProgress>
  treeSelection: string | null
  /** Collection rows selected together with treeSelection (Ctrl/Shift+click); counts only while it contains treeSelection. */
  treeMulti: string[]
  /** Previous session waiting for the user's restore decision. */
  pendingSession: SavedSession | null
}

export const useStore = create<State>(() => ({
  settings: structuredClone(DEFAULT_SETTINGS),
  connections: [],
  live: {},
  expanded: {},
  collections: {},
  counts: {},
  tabs: [],
  activeTab: null,
  rightTabs: [],
  recentTabs: [],
  wide: true,
  closedTabs: [],
  toasts: [],
  jobs: {},
  treeSelection: null,
  treeMulti: [],
  pendingSession: null
}))

const set = useStore.setState
const get = useStore.getState

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------

let toastSeq = 0

/** Takes values out of error messages while the tab in front hides them (sensitive-data mode). */
let errorFilter = (text: string): string => text
export const setErrorFilter = (fn: typeof errorFilter): void => void (errorFilter = fn)

/**
 * Show a message; returns its id for dismissToast(). Errors stay until they are closed, the others leave by themselves
 * (components/Toasts.tsx). A message that is already shown is counted instead of being shown twice, unless one of them has
 * an action: "Undo" belongs to one change.
 */
export function showToast(o: { text: string; kind?: Toast['kind']; action?: ToastAction }): number {
  const { kind = 'info', action } = o
  const text = kind === 'error' ? errorFilter(o.text) : o.text
  const same = action ? undefined : get().toasts.find((t) => t.kind === kind && t.text === text && !t.action)
  if (same) {
    set((s) => ({ toasts: s.toasts.map((t) => (t.id === same.id ? { ...t, times: t.times + 1 } : t)) }))
    return same.id
  }
  const id = ++toastSeq
  set((s) => ({ toasts: [...s.toasts, { id, kind, text, action, times: 1 }] }))
  return id
}

export function toast(text: string, kind: Toast['kind'] = 'info', action?: ToastAction): void {
  showToast({ text, kind, action })
}

export const dismissToast = (id: number): void => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))

export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

// ---------------------------------------------------------------------------
// Settings & saved connections
// ---------------------------------------------------------------------------

export async function loadInitial(): Promise<void> {
  const [settings, connections, sysDates] = await Promise.all([api.getSettings(), api.listConnections(), api.systemDateFormat().catch(() => null)])
  applyDateSettings(settings, sysDates)
  applyUiSettings(settings)
  set({ settings, connections })
  const secrets = await api.secretStorageStatus().catch(() => null)
  if (secrets && !secrets.secure) {
    toast(
      `Saved passwords are not protected by a system keyring (${secrets.backend}). Install and unlock a keyring such as GNOME Keyring or KWallet to encrypt them.`,
      'error'
    )
  }
}

export async function saveSettings(s: Partial<AppSettings>): Promise<void> {
  const settings = await api.saveSettings(s)
  applyDateSettings(settings)
  applyUiSettings(settings)
  set({ settings })
}

/** Star (favourite) or unstar a saved connection; starred ones are listed first. */
export async function toggleStarred(id: string): Promise<void> {
  const c = get().connections.find((x) => x.id === id)
  if (!c) return
  try {
    await api.setConnectionStarred(id, !c.starred)
    await reloadConnections()
  } catch (e) {
    toast(errorText(e), 'error')
  }
}

export async function reloadConnections(): Promise<void> {
  const connections = await api.listConnections()
  const before = get().connections
  // Open connections follow edits that apply without reconnecting (the main process does the same).
  set((s) => ({
    connections,
    live: Object.fromEntries(
      Object.entries(s.live).map(([id, l]) => {
        const c = connections.find((x) => x.id === l.configId)
        return [id, c ? { ...l, name: l.member ? memberName(c.name, l.member) : c.name, color: c.color, readOnly: !!c.readOnly } : l]
      })
    ),
    tabs: s.tabs.map((t) => {
      const l = s.live[t.connId]
      const c = l && connections.find((x) => x.id === l.configId)
      return t.kind === 'query' && c?.readOnly && !t.readOnly ? { ...t, readOnly: true } : t
    })
  }))
  // A changed "Databases to show" list is reflected in the tree right away.
  const dbs = (list: ConnectionConfig[], id: string): string => JSON.stringify(list.find((c) => c.id === id)?.databases ?? null)
  for (const l of Object.values(get().live)) if (dbs(before, l.configId) !== dbs(connections, l.configId)) void refreshDatabases(l.connId)
}

/** Saved settings of an open connection. */
export function connConfig(connId: string): ConnectionConfig | undefined {
  const l = get().live[connId]
  return l ? get().connections.find((c) => c.id === l.configId) : undefined
}

export const isConnReadOnly = (connId: string): boolean => !!get().live[connId]?.readOnly

export const READ_ONLY_HINT = 'Turn off "Read-only" in the connection settings to make changes.'

/** False (with a message) when the connection is read-only; use before starting any write. */
export function guardWrite(connId: string, what = 'Changes'): boolean {
  if (!isConnReadOnly(connId)) return true
  toast(`${connName(connId)} is a read-only connection. ${what} are not allowed. ${READ_ONLY_HINT}`, 'error')
  return false
}

// ---------------------------------------------------------------------------
// Live connections & tree
// ---------------------------------------------------------------------------

export const dbKey = (connId: string, db: string): string => `${connId}/${db}`
export const collKey = (connId: string, db: string, coll: string): string => `${connId}/${db}/${coll}`

/** The open connection of a saved one; not one to a single member of its replica set. */
export const liveOf = (configId: string): LiveConn | undefined => Object.values(get().live).find((l) => l.configId === configId && !l.member)

const memberName = (name: string, member: string): string => `${name} · ${member}`

/** Opens one member of a replica set beside the connection to the whole set, or goes to it when it is open. */
export async function connectMember(connId: string, member: string): Promise<void> {
  const from = get().live[connId]
  if (!from) throw new Error('Not connected')
  const existing = Object.values(get().live).find((l) => l.configId === from.configId && l.member === member)
  let id = existing?.connId
  if (!id) {
    const r = await api.connectMember(connId, member)
    id = r.connId
    const saved = get().connections.find((c) => c.id === from.configId)?.name ?? from.name
    const live: LiveConn = { ...from, connId: id, member, name: memberName(saved, member), serverVersion: r.serverVersion, topology: r.topology, databases: undefined, loading: undefined, error: undefined }
    set((s) => ({ live: { ...s.live, [live.connId]: live } }))
  }
  const shown = id
  set((s) => ({ expanded: { ...s.expanded, [shown]: true }, treeSelection: shown, treeMulti: [] }))
  if (!existing) await refreshDatabases(shown)
}

/** Connects in progress, by saved connection: a second click while one is opening waits for it instead. */
const connecting = new Map<string, Promise<string | null>>()

export function connect(configId: string): Promise<string | null> {
  const pending = connecting.get(configId)
  if (pending) return pending
  const p = openConnection(configId).finally(() => connecting.delete(configId))
  connecting.set(configId, p)
  return p
}

async function openConnection(configId: string): Promise<string | null> {
  const cfg = get().connections.find((c) => c.id === configId)
  if (!cfg) return null
  const existing = liveOf(configId)
  if (existing) {
    set((s) => ({ expanded: { ...s.expanded, [existing.connId]: true }, treeSelection: existing.connId }))
    return existing.connId
  }
  if (cfg.unconfirmed) {
    if (!(await confirmServers(cfg))) return null
    await api.connectionTrust(configId)
    await reloadConnections()
  }
  // Connections that do not save their password ask for it now (also when a session is restored).
  const secrets = await askSecrets(cfg)
  if (!secrets) return null
  const attempt = startAttempt(configId, cfg.name, cfg.color)
  // Cancel in the progress dialog ends the attempt at once; the main process closes what it opened so far.
  let cancel!: () => void
  const cancelled = new Promise<null>((resolve) => (cancel = () => resolve(null)))
  cancels.set(attempt, cancel)
  const opening = api.connect(configId, Object.keys(secrets).length ? secrets : undefined, attempt)
  try {
    const r = await Promise.race([opening, cancelled])
    if (!r) {
      // Opened just as Cancel was pressed: close it again.
      void opening.then((late) => api.disconnect(late.connId)).catch(() => {})
      return null
    }
    const live: LiveConn = { connId: r.connId, configId, name: cfg.name, color: cfg.color, serverVersion: r.serverVersion, topology: r.topology, readOnly: !!cfg.readOnly }
    set((s) => ({ live: { ...s.live, [r.connId]: live }, expanded: { ...s.expanded, [r.connId]: true }, treeSelection: r.connId }))
    noteConnectionUse(configId)
    stepAttempt(attempt, { name: 'Databases', state: 'running' })
    await refreshDatabases(r.connId)
    const l = get().live[r.connId]
    stepAttempt(attempt, l?.error ? { name: 'Databases', state: 'failed', detail: l.error } : { name: 'Databases', state: 'ok', detail: `${l?.databases?.length ?? 0} database(s)` })
    endAttempt(attempt)
    return r.connId
  } catch (e) {
    failAttempt(attempt, errorText(e))
    return null
  } finally {
    cancels.delete(attempt)
  }
}

/** Cancel callbacks of the connect attempts in progress. */
const cancels = new Map<string, () => void>()

/** Cancel in the connect progress dialog: stops the attempt and closes the dialog. */
export function cancelConnect(attemptId: string): void {
  cancels.get(attemptId)?.()
  void api.cancelConnect(attemptId).catch(() => {})
  endAttempt(attemptId)
}

/** Expands the tree down to the tab's collection (or database) and selects that row; returns its key. */
export function revealTabInTree(tabId: string | null): string | null {
  const t = get().tabs.find((x) => x.id === tabId)
  if (!t || !get().live[t.connId]) return null
  const db = 'db' in t ? t.db : ''
  const coll = 'coll' in t ? t.coll : undefined
  const dk = db ? dbKey(t.connId, db) : ''
  if (coll && !get().collections[dk]) void refreshCollections(t.connId, db)
  const key = coll ? collKey(t.connId, db, coll) : dk || t.connId
  set((s) => ({ expanded: { ...s.expanded, [t.connId]: true, ...(coll ? { [dk]: true } : {}) }, treeSelection: key }))
  return key
}

/** `lost`: the connection broke, the user did not close it. */
export async function disconnect(connId: string, lost = false): Promise<void> {
  await api.disconnect(connId).catch(() => {})
  // Its tabs can be reopened ("Reopen closed tab" connects again).
  closeTabs(get().tabs.filter((t) => t.connId === connId).map((t) => t.id), lost)
  set((s) => {
    const live = { ...s.live }
    delete live[connId]
    return { live }
  })
}

function patchLive(connId: string, p: Partial<LiveConn>): void {
  set((s) => (s.live[connId] ? { live: { ...s.live, [connId]: { ...s.live[connId], ...p } } } : {}))
}

export async function refreshDatabases(connId: string): Promise<void> {
  patchLive(connId, { loading: true, error: undefined })
  try {
    const databases = await api.listDatabases(connId)
    patchLive(connId, { databases, loading: false })
  } catch (e) {
    patchLive(connId, { loading: false, error: errorText(e) })
  }
}

// Collection counts arrive one by one; they are applied in batches so a database with many
// collections does not re-render the tree once per collection.
let countBuffer: Record<string, number> | null = null
function queueCount(key: string, n: number): void {
  if (!countBuffer) {
    countBuffer = {}
    setTimeout(() => {
      const batch = countBuffer
      countBuffer = null
      set((s) => ({ counts: { ...s.counts, ...batch } }))
    }, 50)
  }
  countBuffer[key] = n
}

export async function refreshCollections(connId: string, db: string): Promise<void> {
  const key = dbKey(connId, db)
  try {
    const list = await api.listCollections(connId, db)
    set((s) => ({ collections: { ...s.collections, [key]: list } }))
    for (const c of list) {
      if (c.type === 'view') continue
      api.estimatedCount(connId, db, c.name).then(
        (n) => queueCount(collKey(connId, db, c.name), n),
        () => {}
      )
    }
  } catch (e) {
    toast(`Could not list collections of ${db}: ${errorText(e)}`, 'error')
  }
}

/** Reads the databases again and the collections of those the tree has listed. */
export async function refreshConnection(connId: string): Promise<void> {
  await refreshDatabases(connId)
  const { live, collections } = get()
  await Promise.all((live[connId]?.databases ?? []).filter((d) => collections[dbKey(connId, d.name)]).map((d) => refreshCollections(connId, d.name)))
}

export function toggleExpanded(key: string, value?: boolean): void {
  set((s) => ({ expanded: { ...s.expanded, [key]: value ?? !s.expanded[key] } }))
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

let tabSeq = 0

/** The tab row as the group model (shared/tabGroups.ts) sees it. */
export const tabLayout = (s: Pick<State, 'tabs' | 'rightTabs' | 'activeTab' | 'recentTabs'>): TabLayout => ({
  order: s.tabs.map((t) => t.id),
  right: s.rightTabs,
  active: s.activeTab,
  recent: s.recentTabs
})

/** Store changes for a new layout of the given tabs. */
export function withLayout(tabs: AnyTab[], l: TabLayout): Pick<State, 'tabs' | 'rightTabs' | 'activeTab' | 'recentTabs'> {
  const byId = new Map(tabs.map((t) => [t.id, t]))
  const sameOrder = tabs.length === l.order.length && tabs.every((t, i) => t.id === l.order[i])
  return { tabs: sameOrder ? tabs : l.order.flatMap((id) => byId.get(id) ?? []), rightTabs: l.right, activeTab: l.active, recentTabs: l.recent }
}

export const activateTab = (id: string): void => set((s) => withLayout(s.tabs, activate(tabLayout(s), id)))

/** The new tab opens in the group with the focus. */
function appendTab(tab: AnyTab): string {
  set((s) => withLayout([...s.tabs, tab], addTab(tabLayout(s), tab.id)))
  return tab.id
}

/** Both groups are on screen (a narrow window shows one, and keeps the split for later). */
export const isSplitShown = (s: Pick<State, 'rightTabs' | 'wide'>): boolean => s.wide && s.rightTabs.length > 0

/** The tab is on screen: the active one, or the one the other group shows. */
export function isTabVisible(s: Pick<State, 'tabs' | 'rightTabs' | 'activeTab' | 'recentTabs' | 'wide'>, id: string): boolean {
  if (s.activeTab === id) return true
  if (!isSplitShown(s)) return false
  const l = tabLayout(s)
  return shownOn(l, 'left') === id || shownOn(l, 'right') === id
}

/**
 * For views that load or refresh only while they can be seen. Shortcuts and focus belong to the tab with the focus
 * instead: `activeTab === tab.id`.
 */
export const useTabVisible = (id: string): boolean => useStore((s) => isTabVisible(s, id))

export function emptyVqb(): VqbState {
  return { root: newGroup('and'), projection: [], sort: [], useQuery: true, useProjection: true, useSort: true }
}

export function openCollectionTab(connId: string, db: string, coll: string, isView = false): string {
  const id = `tab${++tabSeq}`
  const { settings, live } = get()
  const configId = live[connId]?.configId
  const view: ViewMode = (settings.rememberResultView && configId ? rememberedView(configId, db, coll) : null) ?? settings.defaultResultView ?? 'table'
  const cfg = configId ? get().connections.find((c) => c.id === configId) : undefined
  const tab: QueryTab = {
    kind: 'query',
    id,
    connId,
    db,
    coll,
    isView,
    queryText: '',
    projectionText: '',
    sortText: '',
    skipText: '',
    limitText: '',
    // The connection's default collation, else the one from Settings → Browsing data.
    collationText: formatCollation(effectiveCollation(cfg?.overrides?.defaultCollation, settings.defaultCollation)),
    hintText: '',
    pageSize: cfg?.overrides?.pageSize || settings.pageSize || 50,
    page: 0,
    docs: null,
    hasMore: false,
    loading: false,
    view,
    tablePath: [],
    layout: configId ? rememberedLayout(configId, db, coll) : undefined,
    // Tabs of read-only connections start (and stay) locked.
    readOnly: isView || !!live[connId]?.readOnly,
    vqbOpen: settings.filterBuilderOnOpen,
    vqb: emptyVqb(),
    selection: [],
    rev: 0
  }
  if (configId) noteRecentCollection({ configId, db, coll, ...(isView ? { view: true } : {}) })
  return appendTab(tab)
}

/**
 * Closes tabs at once, without asking about unsaved scripts (state/tabs.ts asks). They can be reopened together.
 * `lost`: nobody was asked, so unsaved scripts among them are kept until they are open again.
 */
export function closeTabs(ids: readonly string[], lost = false): void {
  const gone = new Set(ids)
  flushPending(ids)
  set((s) => {
    const closing = s.tabs.flatMap((t, index) => (gone.has(t.id) ? [{ t, index }] : []))
    if (!closing.length) return {}
    const kept = closing.filter(({ t }) => s.live[t.connId])
    const batch: ClosedBatch = {
      tabs: kept.map(({ t, index }) => ({ tab: saveTab(t, s.live[t.connId].configId), index })),
      active: kept.findIndex(({ t }) => t.id === s.activeTab),
      ...(lost && kept.some(({ t }) => t.kind === 'playground' && t.dirty) ? { waiting: true as const } : {})
    }
    return { ...withLayout(s.tabs, removeTabs(tabLayout(s), ids)), closedTabs: pushClosed(s.closedTabs, batch) }
  })
}

export const closeTab = (id: string): void => closeTabs([id])

/** An empty name gives the tab its own name back. */
export function renameTab(id: string, label: string): void {
  const name = label.trim() || undefined
  set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, label: name } : t)) }))
}

export function patchTab(id: string, p: Partial<QueryTab> | ((t: QueryTab) => Partial<QueryTab>)): void {
  set((s) => ({
    tabs: s.tabs.map((t) => (t.id === id && t.kind === 'query' ? { ...t, ...(typeof p === 'function' ? p(t) : p) } : t))
  }))
}

export const getTab = (id: string): QueryTab | undefined => {
  const t = get().tabs.find((x) => x.id === id)
  return t?.kind === 'query' ? t : undefined
}

export function patchPlayground(id: string, p: Partial<PlaygroundTab> | ((t: PlaygroundTab) => Partial<PlaygroundTab>)): void {
  set((s) => ({
    tabs: s.tabs.map((t) => (t.id === id && t.kind === 'playground' ? { ...t, ...(typeof p === 'function' ? p(t) : p) } : t))
  }))
}

export const getPlayground = (id: string): PlaygroundTab | undefined => {
  const t = get().tabs.find((x) => x.id === id)
  return t?.kind === 'playground' ? t : undefined
}

const PLAYGROUND_STARTER = [
  '// Playground: JavaScript / TypeScript with the MongoDB driver and Mongoose.',
  "// Available: db (current database), client, mongoose, ObjectId, ISODate, use('otherDb'), console.log",
  '// mongosh style: db.customers.find({ age: { $gt: 30 } }).limit(5)',
  '// Mongoose: any model name maps to its collection (User -> users), no schema needed:',
  '//   await User.find({ vip: true }).sort({ name: 1 }).limit(10).lean()',
  '// The value of the last expression (or a top-level return) is shown below.',
  '// Top-level statements are awaited in order, as in mongosh.',
  '',
  '// --- Mongoose example: remove the // of the lines below and press Run ---',
  "// const Customer = mongoose.model('Customer', new mongoose.Schema({",
  '//   name: { type: String, required: true },',
  '//   age: Number,',
  '//   vip: { type: Boolean, default: false },',
  '//   tags: [String],',
  '//   createdAt: { type: Date, default: Date.now }',
  "// }), 'customers')                                // third argument: the collection",
  "// await Customer.find({ age: { $gte: 30 } }).select('name age vip').sort({ age: -1 }).limit(10).lean()",
  '// await Customer.updateMany({ age: { $gte: 65 } }, { $set: { vip: true } })   // validated by the schema',
  "// await Customer.aggregate([{ $group: { _id: '$vip', count: { $sum: 1 } } }])",
  '',
  'db.getCollectionNames()',
  ''
].join('\n')

let playgroundSeq = 0
/** `restored`: the tab was open before and keeps its title, by which its draft is kept. */
export function openPlaygroundTab(connId: string, db: string, init?: { code?: string; language?: PlaygroundLanguage; filePath?: string; title?: string; dirty?: boolean; restored?: boolean }): string {
  const id = `tab${++tabSeq}`
  const s = get()
  const open = s.tabs.flatMap((t) => (t.kind === 'playground' && !t.filePath ? [t.title] : []))
  const taken = init?.restored ? new Set(open) : takenTitles(open, s.closedTabs, s.pendingSession)
  let title = init?.title ?? `Playground ${++playgroundSeq}`
  while (init?.title === undefined && taken.has(title)) title = `Playground ${++playgroundSeq}`
  if (!init?.filePath) title = freeTitle(title, taken)
  const tab: PlaygroundTab = {
    kind: 'playground',
    id,
    connId,
    db,
    title,
    code: init?.code ?? PLAYGROUND_STARTER,
    language: init?.language ?? 'javascript',
    filePath: init?.filePath,
    dirty: !!init?.dirty,
    running: false,
    logs: [],
    view: 'table'
  }
  return appendTab(tab)
}

/** Open a tool tab; with `reuse`, focus an existing tab of the same kind and target instead. */
export function openToolTab(t: Omit<ToolTab, 'id'>, reuse = false): string {
  if (reuse) {
    const existing = get().tabs.find((x) => x.kind === t.kind && x.connId === t.connId && x.db === t.db && (x as ToolTab).coll === t.coll)
    if (existing) {
      activateTab(existing.id)
      return existing.id
    }
  }
  return appendTab({ ...t, id: `tab${++tabSeq}` })
}

export function patchToolTab(id: string, p: Partial<Omit<ToolTab, 'id' | 'kind'>>): void {
  set((s) => ({ tabs: s.tabs.map((t) => (t.id === id && isToolTab(t) ? { ...t, ...p } : t)) }))
}

export const openAggregationTab = (connId: string, db: string, coll: string, init?: unknown): string =>
  openToolTab({ kind: 'aggregation', connId, db, coll, title: toolTitle('aggregation', { coll, init }), icon: 'aggregate', init })

export const openIndexesTab = (connId: string, db: string, coll: string): string =>
  openToolTab({ kind: 'indexes', connId, db, coll, title: toolTitle('indexes', { coll }), icon: 'key' }, true)

export const openShellTab = (connId: string, db: string): string => openToolTab({ kind: 'shell', connId, db, title: toolTitle('shell'), icon: 'terminal' })

export const openQueryManagerTab = (connId: string, db = '', coll?: string): string =>
  openToolTab({ kind: 'queries', connId, db, coll, title: toolTitle('queries'), icon: 'history' }, true)

/** `filter`: shell text of a query; only its documents are analysed, in a tab of its own. */
export const openSchemaTab = (connId: string, db: string, coll: string, filter?: string): string =>
  openToolTab({ kind: 'schema', connId, db, coll, title: toolTitle('schema', { coll }), icon: 'schema', ...(filter ? { init: { filter } } : {}) }, !filter)

export const openSqlTab = (connId: string, db: string, coll?: string): string => openToolTab({ kind: 'sql', connId, db, coll, title: toolTitle('sql'), icon: 'sql' })

/** Without a collection: the database against another one. */
export const openCompareTab = (connId: string, db: string, coll?: string): string =>
  openToolTab({ kind: 'compare', connId, db, coll, title: toolTitle('compare', { coll: coll ?? db }), icon: 'compare' })

/** SQL ⇄ MongoDB migration. `init.direction` preselects 'toSql' or 'fromSql'. */
export const openMigrationTab = (connId: string, db: string, init?: { direction: 'toSql' | 'fromSql'; collections?: string[] }): string =>
  openToolTab({ kind: 'migration', connId, db, title: toolTitle('migration', { init }), icon: 'sql', init })

export const openMaskingTab = (connId: string, db: string, coll: string): string =>
  openToolTab({ kind: 'masking', connId, db, coll, title: toolTitle('masking', { coll }), icon: 'mask' })

export const openReschemaTab = (connId: string, db: string, coll: string): string =>
  openToolTab({ kind: 'reschema', connId, db, coll, title: toolTitle('reschema', { coll }), icon: 'reschema' })

export const openCollectionHistoryTab = (connId: string, db: string, coll?: string): string =>
  openToolTab({ kind: 'history', connId, db, coll, title: toolTitle('history', { coll }), icon: 'history' }, true)

export const openTasksTab = (connId: string): string => openToolTab({ kind: 'tasks', connId, db: '', title: toolTitle('tasks'), icon: 'tasks' }, true)

export const openGridFsTab = (connId: string, db: string, bucket?: string): string =>
  openToolTab({ kind: 'gridfs', connId, db, coll: bucket, title: toolTitle('gridfs', { coll: bucket }), icon: 'files' }, true)

/** Without a database the tab starts with all databases of the server. */
export const openSearchTab = (connId: string, db = ''): string => openToolTab({ kind: 'search', connId, db, title: toolTitle('search', { db }), icon: 'search' })

export const openServerStatusTab = (connId: string): string => openToolTab({ kind: 'server', connId, db: 'admin', title: toolTitle('server'), icon: 'activity' }, true)

export const openCollstatsTab = (connId: string, db: string, coll?: string): string => openToolTab({ kind: 'collstats', connId, db, coll, title: toolTitle('collstats', { coll }), icon: 'count' }, true)

export const openSearchindexesTab = (connId: string, db: string, coll: string): string => openToolTab({ kind: 'searchindexes', connId, db, coll, title: toolTitle('searchindexes', { coll }), icon: 'search' }, true)

export const openFunctionsTab = (connId: string, db: string): string => openToolTab({ kind: 'functions', connId, db, title: toolTitle('functions', { db }), icon: 'code' }, true)

export const openMapreduceTab = (connId: string, db: string, coll: string): string => openToolTab({ kind: 'mapreduce', connId, db, coll, title: toolTitle('mapreduce', { coll }), icon: 'code' }, true)

export const openValidationTab = (connId: string, db: string, coll: string): string =>
  openToolTab({ kind: 'validation', connId, db, coll, title: toolTitle('validation', { coll }), icon: 'shield' }, true)

/**
 * Collections / databases copied in the tree, pasted elsewhere (possibly another connection). Several databases copied
 * together: `dbs` has all of them and `db` is the first; the paste dialog is opened once for each, with `db` alone.
 */
export type TreeClipboard = { kind: 'collection'; connId: string; db: string; colls: string[] } | { kind: 'database'; connId: string; db: string; dbs?: string[] }

export const useTreeClipboard = create<{ item: TreeClipboard | null }>(() => ({ item: null }))

export const openUsersTab = (connId: string, db: string): string => openToolTab({ kind: 'users', connId, db, title: toolTitle('users'), icon: 'users' }, true)

export function openProfilerTab(connId: string, db: string): string {
  const existing = get().tabs.find((t) => t.kind === 'profiler' && t.connId === connId && t.db === db)
  if (existing) {
    activateTab(existing.id)
    return existing.id
  }
  return appendTab({ kind: 'profiler', id: `tab${++tabSeq}`, connId, db })
}

export function connName(connId: string): string {
  return get().live[connId]?.name ?? 'disconnected'
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

const AUTO_DISMISS_MS = 8000

export function updateJob(p: JobProgress): void {
  const prev = get().jobs[p.jobId]
  set((s) => ({ jobs: { ...s.jobs, [p.jobId]: p } }))
  // Successful jobs clear themselves; errors, problems and cancellations stay until dismissed.
  if (p.state === 'done' && !p.problems && prev?.state !== 'done') {
    setTimeout(() => {
      if (get().jobs[p.jobId]?.state === 'done') dismissJob(p.jobId)
    }, AUTO_DISMISS_MS)
  }
}

export function dismissJob(id: string): void {
  set((s) => {
    const jobs = { ...s.jobs }
    delete jobs[id]
    return { jobs }
  })
}
