import type { ReactElement } from 'react'
import { TOOL_NAMES } from '@shared/toolNames'
import { shortcutLabel, withShortcut } from '../../lib/commands'
import type { CommandHandlers, CommandId } from '../../lib/commands'
import {
  connName,
  isConnReadOnly,
  openAggregationTab,
  openCollectionHistoryTab,
  openCompareTab,
  openMapreduceTab,
  openFunctionsTab,
  openSearchindexesTab,
  openCollstatsTab,
  openGridFsTab,
  openIndexesTab,
  openMaskingTab,
  openPlaygroundTab,
  openProfilerTab,
  openQueryManagerTab,
  openReschemaTab,
  openSchemaTab,
  openSearchTab,
  openServerStatusTab,
  openShellTab,
  openSqlTab,
  openTasksTab,
  openUsersTab,
  openValidationTab,
  toast
} from '../../state/store'
import { currentTarget, firstUserDb } from '../../state/target'
import type { Target } from '../../state/target'
import { showMenuAt } from '../ContextMenu'
import type { MenuItem } from '../ContextMenu'
import { Icon } from '../Icon'

/**
 * Every tool in one list: the tree menus, the Tools button, the shortcuts and (through CollectionToolsButton) the
 * collection tab are built from it, so a tool has one name, one icon and one rule for when it can be used.
 */
export type ToolId =
  | 'aggregation' | 'indexes' | 'schema' | 'validation' | 'sql' | 'compare' | 'masking' | 'reschema' | 'history'
  | 'collstats' | 'searchindexes' | 'functions' | 'mapreduce' | 'search' | 'gridfs' | 'shell' | 'playground'
  | 'users' | 'server' | 'profiler' | 'tasks' | 'queries'

interface Tool {
  icon: string
  command: CommandId
  /** What has to be chosen to use it. */
  needs: 'collection' | 'database' | 'server'
  /** Does not work on views / writes and so not on read-only connections. */
  noViews?: boolean
  writes?: boolean
  open: (t: Target & { db: string; coll: string }) => void
}

const TOOLS: Record<ToolId, Tool> = {
  aggregation: { icon: 'aggregate', command: 'tool.aggregation', needs: 'collection', open: (t) => openAggregationTab(t.connId, t.db, t.coll) },
  indexes: { icon: 'key', command: 'tool.indexes', needs: 'collection', noViews: true, open: (t) => openIndexesTab(t.connId, t.db, t.coll) },
  schema: { icon: 'schema', command: 'tool.schema', needs: 'collection', open: (t) => openSchemaTab(t.connId, t.db, t.coll) },
  validation: { icon: 'shield', command: 'tool.validation', needs: 'collection', noViews: true, open: (t) => openValidationTab(t.connId, t.db, t.coll) },
  collstats: { icon: 'count', command: 'tool.collstats', needs: 'database', open: (t) => openCollstatsTab(t.connId, t.db, t.isView ? undefined : t.coll || undefined) },
  searchindexes: { icon: 'search', command: 'tool.searchindexes', needs: 'collection', noViews: true, open: (t) => openSearchindexesTab(t.connId, t.db, t.coll) },
  functions: { icon: 'code', command: 'tool.functions', needs: 'database', open: (t) => openFunctionsTab(t.connId, t.db) },
  mapreduce: { icon: 'code', command: 'tool.mapreduce', needs: 'collection', noViews: true, open: (t) => openMapreduceTab(t.connId, t.db, t.coll) },
  compare: { icon: 'compare', command: 'tool.compare', needs: 'collection', open: (t) => openCompareTab(t.connId, t.db, t.coll) },
  masking: { icon: 'mask', command: 'tool.masking', needs: 'collection', open: (t) => openMaskingTab(t.connId, t.db, t.coll) },
  reschema: { icon: 'reschema', command: 'tool.reschema', needs: 'collection', noViews: true, writes: true, open: (t) => openReschemaTab(t.connId, t.db, t.coll) },
  history: { icon: 'history', command: 'tool.history', needs: 'database', open: (t) => openCollectionHistoryTab(t.connId, t.db, t.coll || undefined) },
  sql: { icon: 'sql', command: 'app.openSql', needs: 'database', open: (t) => openSqlTab(t.connId, t.db, t.coll || undefined) },
  search: { icon: 'search', command: 'app.findInDatabase', needs: 'database', open: (t) => openSearchTab(t.connId, t.db) },
  gridfs: { icon: 'files', command: 'tool.gridfs', needs: 'database', open: (t) => openGridFsTab(t.connId, t.db) },
  shell: { icon: 'terminal', command: 'app.openShell', needs: 'server', open: (t) => openShellTab(t.connId, t.db || firstUserDb(t.connId)) },
  playground: { icon: 'code', command: 'app.openPlayground', needs: 'server', open: (t) => openPlaygroundTab(t.connId, t.db || firstUserDb(t.connId)) },
  users: { icon: 'users', command: 'tool.users', needs: 'server', open: (t) => openUsersTab(t.connId, t.db || 'admin') },
  server: { icon: 'activity', command: 'tool.server', needs: 'server', open: (t) => openServerStatusTab(t.connId) },
  profiler: { icon: 'gauge', command: 'tool.profiler', needs: 'server', open: (t) => openProfilerTab(t.connId, t.db || 'admin') },
  tasks: { icon: 'tasks', command: 'tool.tasks', needs: 'server', open: (t) => openTasksTab(t.connId) },
  queries: { icon: 'history', command: 'tool.queries', needs: 'server', open: (t) => openQueryManagerTab(t.connId, t.db, t.coll || undefined) }
}

/** Why the tool cannot be used on this target, or null. */
export function toolProblem(id: ToolId, t: Target | null): string | null {
  const tool = TOOLS[id]
  if (!t) return 'Connect to a server first'
  if (tool.needs === 'collection' && !t.coll) return 'Select a collection in the tree first'
  if (tool.needs === 'database' && !t.db) return 'Select a database in the tree first'
  if (tool.noViews && t.isView) return 'Not available for views'
  if (tool.writes && isConnReadOnly(t.connId)) return `${connName(t.connId)} is a read-only connection`
  return null
}

export function openTool(id: ToolId, t: Target | null = currentTarget()): void {
  const problem = toolProblem(id, t)
  if (problem || !t) return toast(problem ?? 'Connect to a server first')
  TOOLS[id].open({ ...t, db: t.db ?? '', coll: t.coll ?? '' })
}

/** Menu item for a tool; `keys` shows its shortcut (only where the shortcut would act on the same target). */
export function toolItem(id: ToolId, t: Target | null, o: { label?: string; keys?: boolean } = {}): MenuItem {
  const problem = toolProblem(id, t)
  return {
    label: o.label ?? TOOL_NAMES[id],
    icon: TOOLS[id].icon,
    disabled: !!problem,
    hint: problem ?? undefined,
    shortcut: o.keys ? shortcutLabel(TOOLS[id].command) || undefined : undefined,
    onClick: () => openTool(id, t)
  }
}

const SEPARATOR: MenuItem = { separator: true }

/** The tools for one collection or view. */
export const collectionToolItems = (t: Target | null, keys = false): MenuItem[] => {
  const item = (id: ToolId): MenuItem => toolItem(id, t, { keys })
  return [item('aggregation'), item('indexes'), item('schema'), item('validation'), item('collstats'), item('searchindexes'), item('mapreduce'), SEPARATOR, item('compare'), item('masking'), item('reschema'), SEPARATOR, item('history'), item('sql')]
}

/** Everything the Tools button offers: the collection's tools, then those of its database and server. */
export function allToolItems(t: Target | null): MenuItem[] {
  const item = (id: ToolId): MenuItem => toolItem(id, t, { keys: true })
  return [
    ...collectionToolItems(t, true),
    SEPARATOR,
    { label: t?.db ? `Database ${t.db}` : 'Database', icon: 'database', submenu: [item('search'), item('gridfs'), item('functions')] },
    { label: t ? `Server ${connName(t.connId)}` : 'Server', icon: 'server', submenu: [item('shell'), item('playground'), SEPARATOR, item('users'), item('server'), item('profiler'), item('tasks'), item('queries')] }
  ]
}

/** Opens the Tools menu below an element, else near the top of the window. */
export function openToolsMenu(anchor?: Element | null, t: Target | null = currentTarget(), keyboard = false): void {
  const r = anchor?.getBoundingClientRect()
  showMenuAt(r?.left ?? window.innerWidth / 2 - 120, (r?.bottom ?? 60) + 4, allToolItems(t), keyboard)
}

export const TOOLS_BUTTON_ID = 'tools-button'

/** Shortcuts of the tools (Settings → Shortcuts → Tools). */
export function toolCommands(): CommandHandlers {
  const out: CommandHandlers = { 'tool.menu': () => openToolsMenu(document.getElementById(TOOLS_BUTTON_ID), currentTarget(), true) }
  for (const id of Object.keys(TOOLS) as ToolId[]) out[TOOLS[id].command] = () => openTool(id)
  return out
}

/**
 * "Tools" button for a view of one collection (for example the collection tab's toolbar): the same menu as in the
 * window toolbar, but for the collection given here whatever is selected in the tree.
 */
export function CollectionToolsButton({ target, className = 'btn ghost small' }: { target: Target; className?: string }): ReactElement {
  return (
    <button className={className} aria-haspopup="menu" title={`Tools for ${target.coll ?? target.db ?? 'this server'}`} onClick={(e) => openToolsMenu(e.currentTarget, target, e.detail === 0)}>
      <Icon name="builder" size={13} /> Tools <Icon name="chevronDown" size={11} />
    </button>
  )
}
