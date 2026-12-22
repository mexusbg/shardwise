import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { collectPaths } from '@shared/docPaths'
import type { TableLayout } from '@shared/tableLayout'
import { collKey, connName, openAggregationTab, openSchemaTab, patchTab, toast, useStore } from '../state/store'
import type { QueryTab as Tab, ViewMode } from '../state/store'
import {
  clearDefaultQuery,
  countDocuments,
  gotoLastPage,
  listDefaultScopes,
  loadDefaultQuery,
  refreshPage,
  runQuery,
  saveDefaultQuery,
  stopQuery,
  syncTextToVqb
} from '../state/queryActions'
import { shortcutLabel, useCommandHandlers, useShortcut, withShortcut } from '../lib/commands'
import type { CommandId } from '../lib/commands'
import { useFolds } from '../state/folds'
import { rememberView } from '../lib/viewMemory'
import { CodeEditor } from './CodeEditor'
import { Icon } from './Icon'
import { showMenu, showMenuAt } from './ContextMenu'
import type { MenuItem } from './ContextMenu'
import { deleteMatching, editDocumentDialog, insertDocumentDialog, pasteDocuments, viewDocumentDialog } from './editing/dialogs'
import { updateDocumentsDialog } from './editing/UpdateDocumentsDialog'
import { deleteDocumentsDialog } from './editing/DeleteDocumentsDialog'
import { TableView } from './views/TableView'
import { ListView } from './views/ListView'
import { JsonView } from './views/JsonView'
import { ExplainView } from './profiler/ExplainView'
import { CodeView, findCodeQuery } from './codegen/CodeView'
import { openAskAi } from './ai/AskAi'
import { explainQueryWithAi, fixQueryWithAi } from './ai/AiActions'
import { QueryHistoryButton } from './history/QueryHistoryButton'
import { VqbPanel } from './vqb/VqbPanel'
import { toggleFilterBuilder } from './vqb/vqbActions'
import { openTabExport } from './transfer/TransferDialogs'
import { CollationButton } from './collation/CollationPicker'
import { openCopyResultDialog } from './copy/CopyResultDialog'
import { CollectionToolsButton } from './tools/collectionTools'
import { HintButton } from './query/HintButton'
import { RunButton } from './query/RunButton'
import { RunNotice } from './query/RunNotice'
import { SensitiveBar, SensitiveCover, useSensitive, useShownTab } from './sensitive/Sensitive'
import { ColumnsPanel } from './views/ColumnsPanel'
import { rememberLayout } from '../lib/tableLayouts'

const PAGE_SIZES = [10, 20, 50, 100, 200, 500, 1000]

function QueryBar({ tab, fields, short }: { tab: Tab; fields: string[]; short: boolean }): ReactElement {
  const run = (): void => void runQuery(tab.id)
  const err = tab.error && tab.error.part !== 'run' ? tab.error : null
  const builderKey = shortcutLabel('query.toggleFilterBuilder')
  const setText = (k: 'queryText' | 'projectionText' | 'sortText', v: string): void => patchTab(tab.id, { [k]: v, error: undefined })
  return (
    <div className={`querybar ${short && !err ? 'short' : ''}`}>
      <div className="qlabel">Query</div>
      <CodeEditor
        label="Query"
        value={tab.queryText}
        onChange={(v) => setText('queryText', v)}
        onSubmit={run}
        submitCommand="query.run"
        enterSubmits
        onBlur={() => syncTextToVqb(tab.id, 'query')}
        placeholder="{ field: 'value' }   — empty matches all documents"
        fields={fields}
        maxHeight={160}
        collapse
        invalid={err?.part === 'query'}
      />
      <div className="row">
        <RunButton tab={tab} />
        <button className={`btn icon ${tab.vqbOpen ? 'active' : ''}`} aria-label={`Filter Builder${builderKey ? ` (${builderKey})` : ''}`} aria-pressed={tab.vqbOpen} title="Toggle Filter Builder" onClick={() => toggleFilterBuilder(tab.id)}>
          <Icon name="builder" />
          <span className="q-word">Builder</span>
        </button>
        <button className="btn icon" aria-label="Ask AI to write the query" title="Ask AI to write the query" onClick={() => openAskAi(tab)}>
          <Icon name="sparkle" />
          <span className="q-word">Ask AI</span>
        </button>
        <QueryHistoryButton tab={tab} />
        <button
          className={`btn icon ${tab.defaultScope ? 'active' : ''}`}
          aria-label={tab.defaultScope ? `Default query, saved for this ${tab.defaultScope}` : 'Default query'}
          aria-haspopup="menu"
          title={tab.defaultScope ? `Default query (saved for this ${tab.defaultScope})` : 'Default query'}
          onClick={(e) => defaultQueryMenu(e, tab)}
        >
          <Icon name="bookmark" />
          <span className="q-word">Default</span>
        </button>
        <CollationButton tab={tab} />
        <HintButton tab={tab} />
      </div>

      <div className="qlabel">Projection</div>
      <div className="qrow2">
        <div className="qfield">
        <CodeEditor
          label="Projection"
          value={tab.projectionText}
          onChange={(v) => setText('projectionText', v)}
          onSubmit={run}
          submitCommand="query.run"
          enterSubmits
          onBlur={() => syncTextToVqb(tab.id, 'projection')}
          placeholder="{ field: 1 }"
          fields={fields}
          maxHeight={90}
        collapse
          invalid={err?.part === 'projection'}
        />
        </div>
        <div className="qfield">
        <div className="qlabel">Sort</div>
        <CodeEditor
          label="Sort"
          value={tab.sortText}
          onChange={(v) => setText('sortText', v)}
          onSubmit={run}
          submitCommand="query.run"
          enterSubmits
          onBlur={() => syncTextToVqb(tab.id, 'sort')}
          placeholder="{ field: -1 }"
          fields={fields}
          maxHeight={90}
        collapse
          invalid={err?.part === 'sort'}
        />
        </div>
        <div className="qfield fixed">
          <label className="qlabel" htmlFor={`${tab.id}-skip`}>
            Skip
          </label>
          <input id={`${tab.id}-skip`} inputMode="numeric" className="input mono" value={tab.skipText} placeholder="0" onChange={(e) => patchTab(tab.id, { skipText: e.target.value.replace(/\D/g, '') })} onKeyDown={(e) => e.key === 'Enter' && run()} />
          <label className="qlabel" htmlFor={`${tab.id}-limit`}>
            Limit
          </label>
          <input id={`${tab.id}-limit`} inputMode="numeric" className="input mono" value={tab.limitText} placeholder="none" onChange={(e) => patchTab(tab.id, { limitText: e.target.value.replace(/\D/g, '') })} onKeyDown={(e) => e.key === 'Enter' && run()} />
        </div>
      </div>
      {err && (
        <div className="qerr" role="alert">
          {err.part}: {err.message}{' '}
          <button className="link" onClick={() => void fixQueryWithAi(tab)} title="Ask the AI to correct the query">
            Fix with AI
          </button>
        </div>
      )}
      {!err && !!tab.casts && (
        <div className="qerr" style={{ color: 'var(--text-3)' }} title="Strings were converted to the type stored in the field (Settings → Browsing data → Match text to ObjectId and Date fields)">
          {tab.casts} value{tab.casts === 1 ? '' : 's'} read as ObjectId or date
        </div>
      )}
    </div>
  )
}

async function defaultQueryMenu(e: React.MouseEvent, tab: Tab): Promise<void> {
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
  const scopes = await listDefaultScopes(tab.id)
  const conn = connName(tab.connId)
  const items: MenuItem[] = [
    { label: `Save as default for collection "${tab.coll}"`, icon: 'bookmark', onClick: () => saveDefaultQuery(tab.id, 'collection') },
    { label: `Save as default for database "${tab.db}"`, onClick: () => saveDefaultQuery(tab.id, 'database') },
    { label: `Save as default for connection "${conn}"`, onClick: () => saveDefaultQuery(tab.id, 'connection') },
    { separator: true },
    {
      label: 'Reset to default query',
      icon: 'refresh',
      disabled: !scopes.length,
      onClick: async () => {
        if (await loadDefaultQuery(tab.id)) void runQuery(tab.id)
      }
    },
    ...(scopes.length ? ([{ separator: true }] as MenuItem[]) : []),
    ...scopes.map(
      (s): MenuItem => ({
        label: `Remove default for this ${s}${s === 'collection' ? '' : s === 'database' ? ` (${tab.db})` : ` (${conn})`}`,
        icon: 'trash',
        danger: true,
        onClick: () => clearDefaultQuery(tab.id, s)
      })
    )
  ]
  showMenuAt(rect.left, rect.bottom + 4, items)
}

function ResultToolbar({ tab }: { tab: Tab }): ReactElement {
  const docs = tab.docs ?? []
  const start = tab.page * tab.pageSize + 1
  const end = tab.page * tab.pageSize + docs.length
  // Re-render when shortcuts change (tooltips below show them).
  useShortcut('query.run')
  const views: [ViewMode, string, string][] = [
    ['table', 'Table View', 'table'],
    ['list', 'List View', 'cards'],
    ['json', 'JSON View', 'json'],
    ['explain', 'Explain Plan', 'gauge'],
    ['code', 'Query Code', 'code']
  ]
  const lastPage = tab.count != null ? Math.max(0, Math.ceil(tab.count / tab.pageSize) - 1) : null
  const connLocked = useStore((s) => !!s.live[tab.connId]?.readOnly)
  const { hidden } = useSensitive(tab.connId, tab.id)
  const readOnly = tab.readOnly || tab.isView || connLocked || hidden
  // Without a filter, skip and limit the size of the collection says how many there are.
  const a = tab.applied
  const whole = !!a && !Object.keys(a.filter).length && !a.skip && !a.limit
  const estimate = useStore((s) => (whole && tab.count == null ? s.counts[collKey(tab.connId, tab.db, tab.coll)] : undefined))
  const about = estimate !== undefined && estimate >= end ? estimate : undefined
  const picked = pickedDoc(tab)
  const showsDocs = docs.length > 0 && (tab.view === 'table' || tab.view === 'list' || tab.view === 'json')
  const columnsBtn = useRef<HTMLButtonElement>(null)
  const [columnsOpen, setColumnsOpen] = useState(false)
  const closeColumns = useCallback(() => setColumnsOpen(false), [])
  return (
    <div className="result-toolbar">
      <div className="segmented small" role="group" aria-label="View">
        {views.map(([v, label, icon]) => (
          <button key={v} className={tab.view === v ? 'on' : ''} aria-pressed={tab.view === v} onClick={() => selectView(tab, v)} title={withShortcut(label, VIEW_COMMANDS[v])}>
            <Icon name={icon} size={13} /> {label.replace(' View', '').replace(' Plan', '').replace('Query ', '')}
          </button>
        ))}
      </div>
      <span style={{ width: 8 }} />
      <button className="btn ghost icon small" aria-label="Refresh" title={withShortcut('Refresh', 'query.refresh')} onClick={() => (tab.applied ? refreshPage(tab.id) : runQuery(tab.id))}>
        <Icon name="refresh" size={14} />
      </button>
      <div className="pager">
        <button className="btn ghost icon small" aria-label="First page" title="First page" disabled={tab.page === 0 || tab.loading} onClick={() => runQuery(tab.id, 0, { keepApplied: true })}>
          <Icon name="first" size={14} />
        </button>
        <button className="btn ghost icon small" aria-label="Previous page" title="Previous page" disabled={tab.page === 0 || tab.loading} onClick={() => runQuery(tab.id, tab.page - 1, { keepApplied: true })}>
          <Icon name="chevronLeft" size={14} />
        </button>
        <select
          className="select small"
          value={tab.pageSize}
          title="Documents per page"
          aria-label="Documents per page"
          onChange={(e) => {
            patchTab(tab.id, { pageSize: Number(e.target.value) })
            if (tab.applied) void runQuery(tab.id, 0, { keepApplied: true })
          }}
        >
          {PAGE_SIZES.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
        <button className="btn ghost icon small" aria-label="Next page" title="Next page" disabled={!tab.hasMore || tab.loading} onClick={() => runQuery(tab.id, tab.page + 1, { keepApplied: true })}>
          <Icon name="chevronRight" size={14} />
        </button>
        <button className="btn ghost icon small" aria-label="Last page" title="Last page" disabled={(!tab.hasMore && lastPage === null) || tab.loading || (lastPage !== null && tab.page >= lastPage)} onClick={() => gotoLastPage(tab.id)}>
          <Icon name="last" size={14} />
        </button>
      </div>
      <span className="muted" style={{ marginLeft: 4 }}>
        {tab.docs ? (docs.length ? `Documents ${start.toLocaleString()} to ${end.toLocaleString()}` : 'No documents') : ''}
        {tab.count != null && ` of ${tab.count.toLocaleString()}`}
        {about !== undefined && docs.length > 0 && <span title="Size of the collection from its statistics; Count gives the exact number"> of about {about.toLocaleString()}</span>}
        {tab.docs && tab.ms !== undefined && (
          <span className="faint" title="Time the server took to return this page">
            {' '}
            · {tab.ms} ms
          </span>
        )}
      </span>
      <button className="btn ghost small" onClick={() => countDocuments(tab.id)} disabled={tab.counting || !tab.applied} title={withShortcut('Count documents matching the query', 'query.count')}>
        <Icon name="count" size={13} /> {tab.counting ? 'Counting…' : 'Count'}
      </button>
      {showsDocs && (
        <button className={`btn ghost small ${tab.find ? 'active' : ''}`} title={withShortcut('Find in the documents of this page', tab.view === 'json' ? 'editor.find' : 'table.find')} onClick={() => patchTab(tab.id, { find: tab.find ? undefined : { text: '', at: 0 } })}>
          <Icon name="search" size={13} /> Find
        </button>
      )}
      {showsDocs && tab.view === 'table' && (
        <>
          <button ref={columnsBtn} className={`btn ghost small columns-btn ${columnsOpen ? 'active' : ''}`} aria-haspopup="dialog" aria-expanded={columnsOpen} title={withShortcut('Choose, arrange and pin columns', 'query.columns')} onClick={() => setColumnsOpen(!columnsOpen)}>
            <Icon name="table" size={13} /> Columns{tab.layout?.hidden?.length ? ` (${tab.layout.hidden.length} hidden)` : ''}
          </button>
          {columnsOpen && <ColumnsPanel tab={tab} onLayout={(l) => setLayout(tab, l)} anchor={columnsBtn.current} close={closeColumns} />}
        </>
      )}
      <span className="spacer" />
      {/* One group, so it wraps to the next line as a whole and keeps its order. */}
      <div className="rt-actions">
        <button className="btn ghost small" title={withShortcut('New document', 'query.insertDocument')} disabled={readOnly} onClick={() => insertDocumentDialog(tab)}>
          <Icon name="plus" size={14} /> Insert
        </button>
        <button className="btn ghost icon small" aria-label="Edit the selected document as JSON" title={picked === null ? 'Select a document to edit it as JSON' : withShortcut('Edit the selected document as JSON', 'query.editJson')} disabled={readOnly || picked === null} onClick={() => picked !== null && void editDocumentDialog(tab, picked)}>
          <Icon name="edit" size={14} />
        </button>
        <button className="btn ghost icon small" aria-label="Show the selected document as JSON" title={picked === null ? 'Select a document to show it as JSON' : withShortcut('Show the selected document as JSON', 'query.showJson')} disabled={picked === null} onClick={() => picked !== null && void viewDocumentDialog(tab, picked)}>
          <Icon name="json" size={14} />
        </button>
        <span className="rt-sep" />
        <button className="btn ghost small" title={withShortcut('Update documents (edit the query and the update)…', 'query.updateDocuments')} disabled={readOnly} onClick={() => updateDocumentsDialog(tab)}>
          <Icon name="update" size={14} /> Update
        </button>
        <button className="btn ghost small" title="Delete documents (edit the query: selection, the tab's query or all)…" disabled={readOnly} onClick={() => deleteDocumentsDialog(tab)}>
          <Icon name="trash" size={14} /> Delete
        </button>
        <span className="rt-sep" />
        <button
          className="btn ghost icon small"
          title="More"
          aria-label="More actions"
          aria-haspopup="menu"
          onClick={(e) =>
            showMenu(e, [
              { label: 'New Document…', icon: 'plus', disabled: readOnly, shortcut: shortcutLabel('query.insertDocument'), onClick: () => insertDocumentDialog(tab) },
              { label: 'Paste as New Document(s)…', disabled: readOnly, onClick: () => pasteDocuments(tab) },
              { label: 'Update Documents…', icon: 'update', disabled: readOnly, shortcut: shortcutLabel('query.updateDocuments'), onClick: () => updateDocumentsDialog(tab) },
              { separator: true },
              { label: 'Open in Pipeline Editor', icon: 'aggregate', shortcut: shortcutLabel('query.openPipeline'), onClick: () => openInPipeline(tab) },
              { label: 'Analyze Schema of This Query', icon: 'schema', shortcut: shortcutLabel('query.openSchema'), onClick: () => openInSchema(tab) },
              { label: 'Explain with AI…', icon: 'sparkle', onClick: () => void explainQueryWithAi(tab) },
              { separator: true },
              { label: 'Export Result…', icon: 'export', shortcut: shortcutLabel('query.export'), onClick: () => void openTabExport(tab) },
              { label: 'Copy Result to a Collection…', icon: 'copy', disabled: !tab.applied, hint: tab.applied ? undefined : 'Run the query first', onClick: () => copyResult(tab) },
              { separator: true },
              { label: 'Time Limit of This Tab', submenu: timeLimitMenu(tab) },
              { separator: true },
              { label: 'Delete All Matching…', icon: 'trash', danger: true, disabled: readOnly, onClick: () => deleteMatching(tab) }
            ])
          }
        >
          <Icon name="more" size={14} />
        </button>
        <button
          className={`btn ghost icon small ${tab.readOnly ? 'active' : ''}`}
          aria-label="Read-only mode"
          aria-pressed={tab.readOnly || tab.isView || connLocked}
          title={tab.isView ? 'Views are read-only' : connLocked ? 'Read-only connection (change it in the connection settings)' : withShortcut(tab.readOnly ? 'Read-only mode on' : 'Read-only mode', 'query.toggleReadOnly')}
          disabled={tab.isView || connLocked}
          onClick={() => patchTab(tab.id, { readOnly: !tab.readOnly })}
        >
          <Icon name={tab.readOnly || tab.isView ? 'lock' : 'unlock'} size={14} />
        </button>
      </div>
    </div>
  )
}

/** The document Edit and Show act on: the first selected one, or the only one there is. */
function pickedDoc(tab: Tab): number | null {
  const n = tab.docs?.length ?? 0
  const first = tab.selection.find((i) => i < n)
  return first ?? (n === 1 ? 0 : null)
}

function setLayout(tab: Tab, layout: TableLayout): void {
  patchTab(tab.id, { layout })
  const configId = useStore.getState().live[tab.connId]?.configId
  if (configId) rememberLayout(configId, tab.db, tab.coll, layout)
}

/** The whole result of the query that ran, written to a collection of this or another connection. */
function copyResult(tab: Tab): void {
  const a = tab.applied
  if (!a) return
  void openCopyResultDialog({ kind: 'find', connId: tab.connId, db: tab.db, coll: tab.coll, filter: a.filter, projection: a.projection, sort: a.sort, skip: a.skip, limit: a.limit, collation: a.collation, hint: a.hint })
}

function timeLimitMenu(tab: Tab): MenuItem[] {
  const limits: [string, number | undefined][] = [
    ['As in the settings', undefined],
    ['30 seconds', 30_000],
    ['5 minutes', 5 * 60_000],
    ['30 minutes', 30 * 60_000],
    ['No limit', 0]
  ]
  return limits.map(([label, timeLimitMS]) => ({ label, checked: tab.timeLimitMS === timeLimitMS, onClick: () => patchTab(tab.id, { timeLimitMS }) }))
}

function selectView(tab: Tab, view: ViewMode): void {
  patchTab(tab.id, { view })
  const configId = useStore.getState().live[tab.connId]?.configId
  if (configId && useStore.getState().settings.rememberResultView) rememberView(configId, tab.db, tab.coll, view)
}

const VIEW_COMMANDS: Record<ViewMode, CommandId> = {
  table: 'query.viewTable',
  list: 'query.viewList',
  json: 'query.viewJson',
  explain: 'query.explain',
  code: 'query.viewCode'
}

function openInPipeline(tab: Tab): void {
  openAggregationTab(tab.connId, tab.db, tab.coll, {
    query: { query: tab.queryText, projection: tab.projectionText, sort: tab.sortText, skip: tab.skipText, limit: tab.limitText },
    collation: tab.collationText.trim() || undefined,
    hint: tab.hintText.trim() || undefined
  })
}

/** Schema of the documents the filter in the query bar finds; without a filter, of the collection. */
function openInSchema(tab: Tab): void {
  const filter = tab.queryText.trim()
  openSchemaTab(tab.connId, tab.db, tab.coll, /^(\{\s*\})?$/.test(filter) ? undefined : filter)
}

/** Keyboard commands of the active collection tab (Settings → Shortcuts → Collection tab). */
function useQueryTabCommands(tab: Tab, root: React.RefObject<HTMLDivElement | null>): void {
  const active = useStore((s) => s.activeTab === tab.id)
  const connLocked = useStore((s) => !!s.live[tab.connId]?.readOnly)
  const { hidden } = useSensitive(tab.connId, tab.id)
  const view = (v: ViewMode) => () => selectView(tab, v)
  useCommandHandlers(active, {
    'query.run': () => void runQuery(tab.id),
    'query.stop': () => {
      if (!tab.loading && !tab.counting && !tab.explain?.loading) return false
      stopQuery(tab.id)
    },
    'query.refresh': () => void (tab.applied ? refreshPage(tab.id) : runQuery(tab.id)),
    'query.count': () => {
      if (!tab.applied || tab.counting) return false
      void countDocuments(tab.id)
    },
    'query.explain': view('explain'),
    'query.viewTable': view('table'),
    'query.viewList': view('list'),
    'query.viewJson': view('json'),
    'query.viewCode': view('code'),
    'query.focusBar': () => {
      const el = root.current?.querySelector<HTMLElement>('.querybar .cm-content')
      if (!el) return false
      el.focus()
    },
    'query.toggleFilterBuilder': () => toggleFilterBuilder(tab.id),
    'query.editJson': () => {
      if (!tab.docs?.length) return false
      const i = pickedDoc(tab)
      if (i === null) return void toast('Select a document first', 'info')
      void editDocumentDialog(tab, i)
    },
    'query.updateDocuments': () => {
      if (tab.readOnly || tab.isView || connLocked || hidden) return false
      updateDocumentsDialog(tab)
    },
    'query.showJson': () => {
      if (!tab.docs?.length) return false
      const i = pickedDoc(tab)
      if (i === null) return void toast('Select a document first', 'info')
      void viewDocumentDialog(tab, i)
    },
    'query.findInResults': () => {
      if (!tab.docs?.length || tab.view === 'explain' || tab.view === 'code') return false
      patchTab(tab.id, { find: tab.find ?? { text: '', at: 0 } })
    },
    'query.columns': () => {
      const el = root.current?.querySelector<HTMLElement>('.columns-btn')
      if (!el) return false
      el.click()
    },
    'query.nextPage': () => {
      if (!tab.hasMore || tab.loading) return false
      void runQuery(tab.id, tab.page + 1, { keepApplied: true })
    },
    'query.previousPage': () => {
      if (tab.page === 0 || tab.loading) return false
      void runQuery(tab.id, tab.page - 1, { keepApplied: true })
    },
    'query.insertDocument': () => {
      if (tab.readOnly || tab.isView || connLocked || hidden) return false
      insertDocumentDialog(tab)
    },
    'query.export': () => void openTabExport(tab),
    'query.toggleReadOnly': () => {
      if (tab.isView || connLocked) return false
      patchTab(tab.id, { readOnly: !tab.readOnly })
    },
    'query.openPipeline': () => openInPipeline(tab),
    'query.openSchema': () => openInSchema(tab)
  })
}

function PathCrumbs({ tab }: { tab: Tab }): ReactElement | null {
  if (tab.view !== 'table' || !tab.tablePath.length) return null
  return (
    <div className="path-crumbs">
      <button className="btn ghost small" onClick={() => patchTab(tab.id, { tablePath: tab.tablePath.slice(0, -1) })} title="Back to parent">
        <Icon name="stepOut" size={13} /> Up
      </button>
      <button onClick={() => patchTab(tab.id, { tablePath: [] })}>{tab.coll}</button>
      {tab.tablePath.map((seg, i) => (
        <span key={i} className="row" style={{ gap: 4 }}>
          <Icon name="chevronRight" size={11} />
          {i === tab.tablePath.length - 1 ? <b>{seg}</b> : <button onClick={() => patchTab(tab.id, { tablePath: tab.tablePath.slice(0, i + 1) })}>{seg}</button>}
        </span>
      ))}
    </div>
  )
}

/** Below this width the Filter Builder goes under the query instead of beside the documents. */
const STACK_BELOW = 860

function useNarrow(el: React.RefObject<HTMLElement | null>, below: number): boolean {
  const [narrow, setNarrow] = useState(false)
  useEffect(() => {
    if (!el.current) return
    const o = new ResizeObserver(([e]) => {
      const w = e.contentRect.width
      // A hidden tab has no width.
      if (w > 0) setNarrow(w < below)
    })
    o.observe(el.current)
    return () => o.disconnect()
  }, [el, below])
  return narrow
}

function NoDocuments({ tab }: { tab: Tab }): ReactElement {
  const filtered = !!Object.keys(tab.applied?.filter ?? {}).length
  const skipped = !!tab.applied?.skip || tab.page > 0
  return (
    <div className="result-empty">
      <div>{filtered ? 'No documents match the query.' : skipped ? 'No documents left after the skipped ones.' : `${tab.coll} has no documents.`}</div>
      {filtered && (
        <button
          className="btn small"
          style={{ marginTop: 10 }}
          onClick={() => {
            patchTab(tab.id, { queryText: '' })
            syncTextToVqb(tab.id, 'query')
            void runQuery(tab.id)
          }}
        >
          Clear the filter
        </button>
      )}
    </div>
  )
}

export function QueryTab({ tab }: { tab: Tab }): ReactElement {
  const live = useStore((s) => s.live[tab.connId])
  const fields = useMemo(() => collectPaths((tab.docs ?? []).slice(0, 200)), [tab.docs])
  const runError = tab.error?.part === 'run'
  const autoRun = useStore((s) => s.settings.runQueryOnOpen)
  const root = useRef<HTMLDivElement>(null)
  useQueryTabCommands(tab, root)
  const shown = useShownTab(tab)
  const folded = useFolds((s) => s.vqb)
  const narrow = useNarrow(root, STACK_BELOW)
  const stacked = narrow && tab.vqbOpen && !folded
  const runKey = useShortcut('query.run')
  useEffect(() => {
    // Opening a collection fills in its default query and, unless turned off in Settings, shows the first page.
    if (tab.docs || tab.applied || tab.loading || tab.noAutoLoad) return
    const run = useStore.getState().settings.runQueryOnOpen
    void loadDefaultQuery(tab.id).finally(() => run && runQuery(tab.id))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id])
  return (
    <div className={`qtab ${stacked ? 'stacked' : ''}`} ref={root}>
      <div className="qtab-main">
        <div className="crumbs">
          <Icon name="server" size={13} style={{ color: live?.color ?? 'var(--leaf)' }} />
          <span>{connName(tab.connId)}</span>
          <Icon name="chevronRight" size={11} />
          <Icon name="database" size={13} />
          <span>{tab.db}</span>
          <Icon name="chevronRight" size={11} />
          <Icon name={tab.isView ? 'view' : 'collection'} size={13} />
          <b>{tab.coll}</b>
          {tab.isView && <span className="badge">view</span>}
          <span className="crumbs-tools">
            <CollectionToolsButton target={{ connId: tab.connId, db: tab.db, coll: tab.coll, isView: tab.isView }} />
          </span>
        </div>
        <QueryBar tab={tab} fields={fields} short={stacked && !tab.skipText && !tab.limitText} />
        <ResultToolbar tab={tab} />
        <PathCrumbs tab={tab} />
        <div className="result-area">
          {tab.loading && <div className="loading-bar" />}
          {!!tab.docs?.length && tab.view !== 'explain' && tab.view !== 'code' && <SensitiveBar connId={tab.connId} scope={tab.id} />}
          {tab.view !== 'explain' && tab.view !== 'code' && <RunNotice tab={tab} />}
          {!tab.docs && !runError && tab.view !== 'explain' && tab.view !== 'code' && (
            <div className="result-empty">
              {tab.loading ? (
                'Running query…'
              ) : (
                <div style={{ textAlign: 'center' }}>
                  <div>{runKey ? `Press Run (${runKey}) to query ${tab.coll}` : `Press Run to query ${tab.coll}`}</div>
                  {!autoRun && <div className="faint" style={{ marginTop: 6, fontSize: 12 }}>Collections open without querying (Settings → Browsing data).</div>}
                </div>
              )}
            </div>
          )}
          {tab.docs && tab.docs.length === 0 && !runError && tab.view !== 'explain' && tab.view !== 'code' && <NoDocuments tab={tab} />}
          {tab.docs && tab.docs.length > 0 && tab.view === 'table' && <TableView tab={shown} />}
          {tab.docs && tab.docs.length > 0 && tab.view === 'list' && <ListView tab={shown} />}
          {tab.docs && tab.docs.length > 0 && tab.view === 'json' && <JsonView tab={shown} />}
          {tab.view === 'explain' && (
            <SensitiveCover connId={tab.connId} scope={tab.id}>
              <ExplainView tab={tab} />
            </SensitiveCover>
          )}
          {tab.view === 'code' && (
            <CodeView
              build={() => findCodeQuery(tab.db, tab.coll, { query: tab.queryText, projection: tab.projectionText, sort: tab.sortText, skip: tab.skipText, limit: tab.limitText, collation: tab.collationText, hint: tab.hintText })}
              deps={[tab.queryText, tab.projectionText, tab.sortText, tab.skipText, tab.limitText, tab.collationText, tab.hintText]}
            />
          )}
        </div>
      </div>
      {tab.vqbOpen && <VqbPanel tab={tab} />}
    </div>
  )
}
