import type { CollectionInfo } from '@shared/api'
import { TOOL_NAMES } from '@shared/toolNames'
import { api } from '../../lib/api'
import {
  connName,
  dbKey,
  errorText,
  isConnReadOnly,
  openAggregationTab,
  openCompareTab,
  openCollectionTab,
  openMigrationTab,
  openSearchTab,
  refreshCollections,
  refreshConnection,
  refreshDatabases,
  reloadConnections,
  toast,
  toggleExpanded,
  useStore,
  useTreeClipboard
} from '../../state/store'
import type { LiveConn, TreeClipboard } from '../../state/store'
import { requestDisconnect } from '../../state/tabs'
import type { MenuItem } from '../ContextMenu'
import { promptDialog } from '../Modal'
import { openCreateCollectionDialog, openCreateViewDialog } from '../objects/CreateCollectionDialog'
import { editConnection } from '../connections/ConnectionEditor'
import { markDialog } from '../objects/MarkDialog'
import { memberDialog } from '../objects/MemberDialog'
import { markRenamed } from '../../state/marks'
import { openPasteDialog } from '../copy/PasteDialog'
import { openInMongosh } from '../shell/openInMongosh'
import { toolItem } from '../tools/collectionTools'
import type { ToolId } from '../tools/collectionTools'
import { openExportDialog, openImportDialog } from '../transfer/TransferDialogs'
import { dropCollections, dropDatabases, SYSTEM_DBS } from './dropDialogs'
import { canEmpty, emptyCollectionsDialog } from './emptyDialog'

const nameRule = (v: string): string | null => {
  if (!v.trim()) return 'Name is required'
  if (/[$\0]/.test(v)) return 'Name cannot contain $ or null characters'
  return null
}

const dbNameRule = (v: string): string | null => {
  if (!v.trim()) return 'Name is required'
  if (/[/\\. "$*<>:|?]/.test(v)) return 'Database names cannot contain /\\. "$*<>:|?'
  return null
}

const SEPARATOR: MenuItem = { separator: true }

async function addCollection(connId: string, db: string): Promise<void> {
  if (!(await openCreateCollectionDialog({ connId, db }))) return
  await refreshCollections(connId, db)
  toggleExpanded(dbKey(connId, db), true)
}

async function addView(connId: string, db: string, source: string): Promise<void> {
  const name = await openCreateViewDialog({ connId, db, source })
  if (!name) return
  await refreshCollections(connId, db)
  toast(`View ${name} created`, 'success')
}

async function addDatabase(connId: string): Promise<void> {
  const db = await promptDialog({ title: 'Add database', label: 'Database name', validate: dbNameRule, confirmLabel: 'Next' })
  if (!db) return
  if (!(await openCreateCollectionDialog({ connId, db, newDatabase: true }))) return
  await refreshDatabases(connId)
  await refreshCollections(connId, db)
  toggleExpanded(dbKey(connId, db), true)
}

async function renameCollection(connId: string, db: string, name: string): Promise<void> {
  const next = await promptDialog({ title: 'Rename collection', label: `New name for ${db}.${name}`, initial: name, validate: nameRule, confirmLabel: 'Rename' })
  if (!next || next === name) return
  try {
    await api.renameCollection(connId, db, name, next)
    await markRenamed(connId, db, name, next).catch(() => toast('The colour and note stay with the old name.', 'info'))
    await refreshCollections(connId, db)
  } catch (e) {
    toast(errorText(e), 'error')
  }
}

// ---------------------------------------------------------------------------
// Copy and paste
// ---------------------------------------------------------------------------

function copyToClipboard(item: TreeClipboard): void {
  useTreeClipboard.setState({ item })
  const what = item.kind === 'database' ? (item.dbs && item.dbs.length > 1 ? `${item.dbs.length} databases` : `database ${item.db}`) : item.colls.length > 1 ? `${item.colls.length} collections` : `${item.db}.${item.colls[0]}`
  toast(`Copied ${what}. Right-click a ${item.kind === 'database' ? 'server' : 'database'} and choose Paste.`, 'success')
}

/** Several databases are pasted one after the other, each with its own dialog; cancelling one stops the rest. */
async function paste(item: TreeClipboard, connId: string, db?: string): Promise<void> {
  if (item.kind !== 'database' || !item.dbs || item.dbs.length < 2) {
    await openPasteDialog({ source: item, target: { connId, db } })
    return
  }
  for (const [i, name] of item.dbs.entries()) {
    const job = await openPasteDialog({ source: { kind: 'database', connId: item.connId, db: name }, target: { connId } })
    if (job) continue
    if (i) toast(`Stopped after ${i} of ${item.dbs.length} databases. Not copied: ${item.dbs.slice(i).join(', ')}.`)
    return
  }
}

function pasteItem(connId: string, db?: string): MenuItem {
  const item = useTreeClipboard.getState().item
  const several = item?.kind === 'database' && (item.dbs?.length ?? 0) > 1
  const label = !item ? 'Paste' : several ? `Paste ${item.dbs!.length} databases…` : item.kind === 'database' ? `Paste database "${item.db}"…` : `Paste ${item.colls.length > 1 ? `${item.colls.length} collections` : `collection "${item.colls[0]}"`}…`
  const problem = !item
    ? 'Copy a collection or database first'
    : item.kind === 'collection' && !db
      ? 'Collections are pasted into a database'
      : several && db
        ? 'Several databases are pasted onto a server'
        : isConnReadOnly(connId)
          ? `${connName(connId)} is a read-only connection`
          : null
  return { label, icon: 'paste', disabled: !!problem, hint: problem ?? undefined, onClick: () => item && void paste(item, connId, db) }
}

// ---------------------------------------------------------------------------
// Menus: the usual actions first, tools and transfers in submenus, dropping last
// ---------------------------------------------------------------------------

const readOnlyHint = (ro: boolean): string | undefined => (ro ? 'Read-only connection' : undefined)

export function connMenu(l: LiveConn): MenuItem[] {
  const ro = !!l.readOnly
  const t = { connId: l.connId }
  const tool = (id: ToolId, label?: string): MenuItem => toolItem(id, t, { label })
  return [
    tool('shell', 'Open shell'),
    { label: 'Open in mongosh', icon: 'terminal', onClick: () => void openInMongosh(l.connId) },
    tool('playground', 'Open playground'),
    { label: 'Find in databases…', icon: 'search', onClick: () => void openSearchTab(l.connId) },
    { label: 'Server tools', icon: 'builder', submenu: [tool('users'), tool('server'), tool('profiler'), tool('tasks'), tool('queries')] },
    {
      label: 'Connect to one member…',
      icon: 'plug',
      disabled: !l.topology.startsWith('Replica set'),
      hint: l.topology.startsWith('Replica set') ? undefined : 'Not a replica set',
      onClick: () => void memberDialog(l.connId)
    },
    SEPARATOR,
    { label: 'Add database…', icon: 'plus', disabled: ro, hint: readOnlyHint(ro), onClick: () => addDatabase(l.connId) },
    pasteItem(l.connId),
    { label: 'Import…', icon: 'import', disabled: ro, hint: readOnlyHint(ro), onClick: () => openImportDialog({ connId: l.connId }) },
    SEPARATOR,
    { label: 'Refresh', icon: 'refresh', onClick: () => refreshConnection(l.connId) },
    {
      label: 'Edit connection…',
      icon: 'edit',
      onClick: async () => {
        const cfg = useStore.getState().connections.find((c) => c.id === l.configId)
        if (cfg && (await editConnection(cfg))) await reloadConnections()
      }
    },
    { label: 'Disconnect', icon: 'unplug', onClick: () => void requestDisconnect(l.connId) }
  ]
}

export function dbMenu(connId: string, db: string): MenuItem[] {
  const ro = isConnReadOnly(connId)
  const t = { connId, db }
  const tool = (id: ToolId, label?: string): MenuItem => toolItem(id, t, { label })
  const system = SYSTEM_DBS.includes(db)
  return [
    tool('shell', 'Open shell'),
    tool('playground', 'Open playground'),
    tool('sql'),
    tool('search', 'Find in database…'),
    SEPARATOR,
    { label: 'Add collection…', icon: 'plus', disabled: ro, hint: readOnlyHint(ro), onClick: () => addCollection(connId, db) },
    { label: 'Copy database', icon: 'copy', onClick: () => copyToClipboard({ kind: 'database', connId, db }) },
    pasteItem(connId, db),
    { label: 'Compare database…', icon: 'compare', onClick: () => openCompareTab(connId, db) },
    SEPARATOR,
    {
      label: 'Import and export',
      icon: 'import',
      submenu: [
        { label: 'Export collections…', icon: 'export', onClick: () => openExportDialog({ connId, db }) },
        { label: 'Import…', icon: 'import', disabled: ro, hint: readOnlyHint(ro), onClick: () => openImportDialog({ connId, db }) },
        SEPARATOR,
        { label: `${TOOL_NAMES.toSql}…`, icon: 'sql', onClick: () => openMigrationTab(connId, db, { direction: 'toSql' }) },
        { label: `${TOOL_NAMES.fromSql}…`, icon: 'sql', disabled: ro, hint: readOnlyHint(ro), onClick: () => openMigrationTab(connId, db, { direction: 'fromSql' }) }
      ]
    },
    {
      label: 'Database tools',
      icon: 'builder',
      submenu: [tool('collstats'), tool('history'), tool('gridfs'), tool('functions'), tool('profiler'), tool('users'), SEPARATOR, { label: 'Open in mongosh', icon: 'terminal', onClick: () => void openInMongosh(connId, db) }]
    },
    SEPARATOR,
    { label: 'Refresh', icon: 'refresh', onClick: () => refreshCollections(connId, db) },
    { label: 'Copy name', icon: 'copy', onClick: () => api.copyText(db, 'app') },
    { label: 'Colour and note…', icon: 'bookmark', onClick: () => markDialog(connId, db) },
    SEPARATOR,
    { label: 'Drop database…', icon: 'trash', danger: true, disabled: ro || system, hint: system ? 'The server needs this database' : readOnlyHint(ro), onClick: () => void dropDatabases(connId, [db]) }
  ]
}

export function collMenu(connId: string, db: string, c: CollectionInfo): MenuItem[] {
  const ro = isConnReadOnly(connId)
  const isView = c.type === 'view'
  const t = { connId, db, coll: c.name, isView }
  const tool = (id: ToolId): MenuItem => toolItem(id, t)
  const viewHint = isView ? 'Not available for views' : readOnlyHint(ro)
  return [
    { label: 'Open', icon: 'table', shortcut: 'Enter', onClick: () => openCollectionTab(connId, db, c.name, isView) },
    tool('aggregation'),
    ...(isView ? [{ label: 'Edit view…', icon: 'view', onClick: () => openAggregationTab(connId, db, c.name, { view: c.name }) } as MenuItem] : []),
    tool('indexes'),
    tool('schema'),
    {
      label: 'More tools',
      icon: 'builder',
      submenu: [tool('collstats'), tool('searchindexes'), tool('validation'), tool('mapreduce'), tool('compare'), tool('masking'), tool('reschema'), SEPARATOR, tool('history'), tool('sql'), tool('queries')]
    },
    SEPARATOR,
    { label: 'Create view…', icon: 'view', disabled: ro, hint: readOnlyHint(ro), onClick: () => void addView(connId, db, c.name) },
    { label: 'Copy collection', icon: 'copy', onClick: () => copyToClipboard({ kind: 'collection', connId, db, colls: [c.name] }) },
    pasteItem(connId, db),
    { label: 'Export…', icon: 'export', onClick: () => openExportDialog({ connId, db, collections: [c.name] }) },
    { label: 'Import into…', icon: 'import', disabled: isView || ro, hint: viewHint, onClick: () => openImportDialog({ connId, db, collection: c.name }) },
    { label: `${TOOL_NAMES.toSql}…`, icon: 'sql', disabled: isView, hint: isView ? viewHint : undefined, onClick: () => openMigrationTab(connId, db, { direction: 'toSql', collections: [c.name] }) },
    SEPARATOR,
    { label: 'Copy name', icon: 'copy', onClick: () => api.copyText(c.name, 'app') },
    { label: 'Colour and note…', icon: 'bookmark', onClick: () => markDialog(connId, db, c.name) },
    { label: 'Rename…', icon: 'edit', disabled: isView || ro, hint: viewHint, onClick: () => void renameCollection(connId, db, c.name) },
    SEPARATOR,
    ...(isView
      ? []
      : [
          {
            label: 'Delete all documents…',
            icon: 'trash',
            danger: true,
            disabled: ro || !canEmpty(c),
            hint: ro ? readOnlyHint(ro) : canEmpty(c) ? undefined : 'The server needs this collection',
            onClick: () => emptyCollectionsDialog(connId, db, [c.name])
          }
        ]),
    { label: isView ? 'Drop view…' : 'Drop collection…', icon: 'trash', danger: true, disabled: ro, hint: readOnlyHint(ro), onClick: () => void dropCollections(connId, db, [c]) }
  ]
}

/** Menu for several collections of one database selected together. */
export function multiCollMenu(connId: string, db: string, colls: CollectionInfo[]): MenuItem[] {
  const ro = isConnReadOnly(connId)
  const names = colls.map((c) => c.name)
  const n = names.length
  const tables = colls.filter((c) => c.type !== 'view').map((c) => c.name)
  const toEmpty = colls.filter(canEmpty).map((c) => c.name)
  return [
    { label: `Open ${n} collections`, icon: 'table', onClick: () => colls.forEach((c) => openCollectionTab(connId, db, c.name, c.type === 'view')) },
    SEPARATOR,
    { label: `Copy ${n} collections`, icon: 'copy', onClick: () => copyToClipboard({ kind: 'collection', connId, db, colls: names }) },
    pasteItem(connId, db),
    SEPARATOR,
    { label: `Export ${n} collections…`, icon: 'export', onClick: () => openExportDialog({ connId, db, collections: names }) },
    { label: `${TOOL_NAMES.toSql}…`, icon: 'sql', disabled: !tables.length, onClick: () => openMigrationTab(connId, db, { direction: 'toSql', collections: tables }) },
    SEPARATOR,
    { label: 'Copy names', icon: 'copy', onClick: () => api.copyText(names.join('\n'), 'app') },
    {
      label: `Delete all documents of ${toEmpty.length} collections…`,
      icon: 'trash',
      danger: true,
      disabled: ro || !toEmpty.length,
      hint: ro ? readOnlyHint(ro) : toEmpty.length ? undefined : 'Views hold no documents',
      onClick: () => emptyCollectionsDialog(connId, db, toEmpty)
    },
    { label: `Drop ${n} collections…`, icon: 'trash', danger: true, disabled: ro, hint: readOnlyHint(ro), onClick: () => void dropCollections(connId, db, colls) }
  ]
}

/** Menu for several databases of one connection selected together. */
export function multiDbMenu(connId: string, dbs: string[]): MenuItem[] {
  const ro = isConnReadOnly(connId)
  const n = dbs.length
  const system = dbs.filter((d) => SYSTEM_DBS.includes(d))
  return [
    { label: `Copy ${n} databases`, icon: 'copy', onClick: () => copyToClipboard({ kind: 'database', connId, db: dbs[0], dbs }) },
    { label: 'Copy names', icon: 'copy', onClick: () => api.copyText(dbs.join('\n'), 'app') },
    { label: 'Refresh', icon: 'refresh', onClick: () => dbs.forEach((d) => void refreshCollections(connId, d)) },
    SEPARATOR,
    {
      label: `Drop ${n} databases…`,
      icon: 'trash',
      danger: true,
      disabled: ro || system.length > 0,
      hint: system.length ? `The server needs ${system.join(', ')}` : readOnlyHint(ro),
      onClick: () => void dropDatabases(connId, dbs)
    }
  ]
}
