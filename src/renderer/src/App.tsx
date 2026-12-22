import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { COMMAND_IDS } from '@shared/commands'
import { newConnectionConfig } from '@shared/connection'
import { clampRatio, shownOn, SPLIT_MIN_WIDTH, SPLIT_RATIO, tabsOn } from '@shared/tabGroups'
import { valueColorsCss } from '@shared/valueColors'
import { onEvent } from './lib/api'
import { installCommandDispatcher, runCommand, shortcutLabel, useCommandHandlers, useShortcut, withShortcut } from './lib/commands'
import type { CommandId } from './lib/commands'
import { ISSUES_URL, openInBrowser, README_URL } from './lib/help'
import { initSession } from './lib/session'
import { splitterProps } from './lib/splitter'
import { loadMarks } from './state/marks'
import { activateTab, connect, connName, disconnect, guardWrite, isSplitShown, loadInitial, reloadConnections, tabLayout, toast, updateJob, useStore } from './state/store'
import type { AnyTab } from './state/store'
import { useFolds } from './state/folds'
import {
  duplicateTab,
  focusOtherSide,
  joinTabGroups,
  moveToOtherSide,
  panelId,
  reopenClosedTabs,
  requestCloseAll,
  requestCloseOthers,
  requestCloseTab,
  switchTab,
  tabElementId,
  tabLabel,
  unsavedScripts
} from './state/tabs'
import { currentTarget } from './state/target'
import { AssistantPanel, useAssistant } from './components/ai/AssistantPanel'
import { useClipboardConnections } from './components/connections/clipboardConnection'
import { editConnection } from './components/connections/ConnectionEditor'
import { openConnectionManager } from './components/connections/ConnectionManager'
import { ConnectProgressHost } from './components/connections/ConnectProgress'
import { ContextMenuHost, showMenuAt } from './components/ContextMenu'
import { ErrorBoundary } from './components/ErrorBoundary'
import { Icon } from './components/Icon'
import { McpApprovalHost } from './components/mcp/McpApproval'
import { ModalHost } from './components/Modal'
import { PlaygroundView } from './components/playground/PlaygroundView'
import { ProfilerView } from './components/profiler/ProfilerView'
import { QueryTab } from './components/QueryTab'
import { openQuickOpen } from './components/QuickOpen'
import { openSettings } from './components/SettingsDialog'
import { focusSidebar, Sidebar } from './components/Sidebar'
import { Welcome } from './components/start/Welcome'
import { renameTabDialog, SplitDropZones, TabStrip } from './components/tabs/TabStrip'
import { watchTaskWrites } from './components/tasks/treeRefresh'
import { watchSensitive } from './components/sensitive/Sensitive'
import { Toasts } from './components/Toasts'
import { openToolsMenu, toolCommands, TOOLS_BUTTON_ID } from './components/tools/collectionTools'
import { ToolView } from './components/tools/ToolView'
import { JobsPanel } from './components/transfer/JobsPanel'
import { openExportDialog, openImportDialog, openTabExport } from './components/transfer/TransferDialogs'
import { UpdateNotice } from './components/UpdateNotice'

/** The startup Connection Manager opens once per launch (effects run twice in development). */
let startupManagerShown = false

function useTheme(): void {
  const theme = useStore((s) => s.settings.theme)
  const valueColors = useStore((s) => s.settings.valueColors)
  useEffect(() => {
    if (theme === 'system') document.documentElement.removeAttribute('data-theme')
    else document.documentElement.setAttribute('data-theme', theme)
  }, [theme])
  useEffect(() => {
    // Settings → Browsing data → Value colours: overrides of the --t-* theme tokens.
    let el = document.getElementById('value-colors') as HTMLStyleElement | null
    if (!el) {
      el = document.createElement('style')
      el.id = 'value-colors'
      document.head.appendChild(el)
    }
    el.textContent = valueColorsCss(valueColors ?? {})
  }, [valueColors])
}

function startImport(): void {
  const t = currentTarget()
  if (!t) return toast('Connect to a server first', 'info')
  if (guardWrite(t.connId, 'Imports')) void openImportDialog({ connId: t.connId, db: t.db, collection: t.coll })
}

function startExport(): void {
  const t = currentTarget()
  if (!t) return toast('Connect to a server first', 'info')
  if (!t.db) return toast('Select a database or collection in the tree to export', 'info')
  // The active collection tab offers its query result, page and selection too.
  const tab = activeTab()
  if (tab?.kind === 'query' && tab.connId === t.connId && tab.db === t.db && tab.coll === t.coll) return void openTabExport(tab)
  void openExportDialog({ connId: t.connId, db: t.db, collections: t.coll ? [t.coll] : undefined })
}

function activeTab(): AnyTab | undefined {
  const s = useStore.getState()
  return s.tabs.find((t) => t.id === s.activeTab)
}

/** Runs `act` on the active tab; without one the key goes on (for example to the window menu). */
const onActiveTab = (act: (t: AnyTab) => void) => (): boolean | void => {
  const t = activeTab()
  if (!t) return false
  act(t)
}

/** App-wide keyboard commands (Settings → Shortcuts → Application / Tools / Tabs). */
function useAppCommands(): void {
  useEffect(() => {
    return installCommandDispatcher()
  }, [])
  useCommandHandlers(true, {
    ...toolCommands(),
    'app.connectionManager': () => void openConnectionManager(),
    'app.newConnection': () =>
      void editConnection(newConnectionConfig(), (c) => void reloadConnections().then(() => connect(c.id))).then((c) => {
        if (c) void reloadConnections()
      }),
    'app.preferences': () => void openSettings(),
    'app.shortcuts': () => void openSettings('keyboard'),
    'app.quickOpen': () => openQuickOpen(),
    'app.import': () => startImport(),
    'app.export': () => startExport(),
    'app.toggleAssistant': () => useAssistant.getState().toggle(),
    'app.toggleSidebar': () => useFolds.getState().toggle('sidebar'),
    'app.focusTree': () => focusSidebar('tree'),
    'app.filterTree': () => focusSidebar('filter'),
    'tab.close': onActiveTab((t) => requestCloseTab(t.id)),
    'tab.next': () => switchTab(1),
    'tab.previous': () => switchTab(-1),
    'tab.duplicate': onActiveTab(duplicateTab),
    'tab.closeOthers': onActiveTab((t) => requestCloseOthers(t.id)),
    'tab.closeAll': onActiveTab(requestCloseAll),
    'tab.reopenClosed': () => void reopenClosedTabs(),
    'tab.rename': onActiveTab((t) => void renameTabDialog(t)),
    'tab.split': onActiveTab((t) => moveToOtherSide(t.id)),
    'tab.otherSide': () => focusOtherSide(),
    'tab.join': () => {
      if (!useStore.getState().rightTabs.length) return false
      joinTabGroups()
    }
  })
}

/** Tools that only read: no read-only banner. Query tabs show their own lock. */
const READ_TOOLS = new Set(['query', 'queries', 'schema', 'search', 'server', 'collstats', 'searchindexes'])

function ReadOnlyBanner({ kind }: { kind: AnyTab['kind'] }): ReactElement {
  const scripted = kind === 'shell' || kind === 'playground'
  return (
    <div className="ro-banner">
      <Icon name="lock" size={13} />
      <span>
        {scripted
          ? 'Read-only connection: write commands and driver write methods are refused in this session. For a hard guarantee, connect with a database user that only has read roles.'
          : 'Read-only connection: changes are blocked. Turn off "Read-only" in the connection settings to make changes.'}
      </span>
    </div>
  )
}

type PanePlace = 'left' | 'right' | null

/**
 * One tab's content. Memoized: store updates replace only the changed tab object, so other tabs skip re-rendering.
 * All panes stay in the page, side by side in one grid: a tab that is hidden or moves to the other group keeps its
 * state (shell sessions, scroll positions, unsaved editors).
 */
const TabPane = memo(function TabPane({ tab: t, place }: { tab: AnyTab; place: PanePlace }): ReactElement {
  const banner = useStore((s) => !!s.live[t.connId]?.readOnly) && !READ_TOOLS.has(t.kind)
  // Clicking or tabbing into a group makes its tab the active one.
  const focus = (): void => {
    if (place && useStore.getState().activeTab !== t.id) activateTab(t.id)
  }
  return (
    <div
      className="tab-pane"
      id={panelId(t.id)}
      role="tabpanel"
      aria-labelledby={tabElementId(t.id)}
      tabIndex={-1}
      style={place ? { gridColumn: place === 'left' ? 1 : 3 } : { display: 'none' }}
      onMouseDownCapture={focus}
      onFocusCapture={focus}
    >
      {banner && <ReadOnlyBanner kind={t.kind} />}
      <div className="tab-pane-body">
        <ErrorBoundary label={tabLabel(t)}>
          {t.kind === 'query' ? <QueryTab tab={t} /> : t.kind === 'profiler' ? <ProfilerView tab={t} /> : t.kind === 'playground' ? <PlaygroundView tab={t} /> : <ToolView tab={t} />}
        </ErrorBoundary>
      </div>
    </div>
  )
})

const LS_RATIO = 'shardwise.tabSplit'

/** Tab strips and views: one group, or two side by side in a wide window. */
function TabArea(): ReactElement {
  const tabs = useStore((s) => s.tabs)
  const rightTabs = useStore((s) => s.rightTabs)
  const activeId = useStore((s) => s.activeTab)
  const recentTabs = useStore((s) => s.recentTabs)
  const split = useStore(isSplitShown)
  const [ratio, setRatio] = useState(() => clampRatio(Number(localStorageGet(LS_RATIO) ?? SPLIT_RATIO.start)))
  const [dragging, setDragging] = useState(false)
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const measure = (): void => {
      const wide = window.innerWidth >= SPLIT_MIN_WIDTH
      if (useStore.getState().wide !== wide) useStore.setState({ wide })
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])

  const { left, right, leftShown, rightShown } = useMemo(() => {
    const l = tabLayout({ tabs, rightTabs, activeTab: activeId, recentTabs })
    if (!split) return { left: tabs, right: [], leftShown: activeId, rightShown: null }
    const on = (side: 'left' | 'right'): AnyTab[] => {
      const ids = new Set(tabsOn(l, side))
      return tabs.filter((t) => ids.has(t.id))
    }
    return { left: on('left'), right: on('right'), leftShown: shownOn(l, 'left'), rightShown: shownOn(l, 'right') }
  }, [tabs, rightTabs, activeId, recentTabs, split])

  const save = (r: number): void => {
    setRatio(r)
    localStorageSet(LS_RATIO, String(r))
  }
  const startDrag = (e: React.MouseEvent): void => {
    e.preventDefault()
    const r = box.current?.getBoundingClientRect()
    if (!r) return
    setDragging(true)
    let last = ratio
    const move = (ev: MouseEvent): void => {
      last = clampRatio((ev.clientX - r.left) / r.width)
      setRatio(last)
    }
    const up = (): void => {
      setDragging(false)
      save(last)
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  return (
    <div
      ref={box}
      className={`content ${split ? 'split' : ''} ${dragging ? 'resizing' : ''}`}
      style={split ? { gridTemplateColumns: `minmax(0, ${ratio}fr) 5px minmax(0, ${1 - ratio}fr)` } : undefined}
    >
      {tabs.length > 0 && <TabStrip side="left" tabs={left} shown={leftShown} />}
      {split && <TabStrip side="right" tabs={right} shown={rightShown} />}
      {split && (
        <div
          className={`splitter split-resizer ${dragging ? 'dragging' : ''}`}
          title="Drag to resize, double-click for equal halves"
          onMouseDown={startDrag}
          onDoubleClick={() => save(SPLIT_RATIO.start)}
          {...splitterProps({ label: 'Size of the left tab group', value: ratio, min: SPLIT_RATIO.min, max: SPLIT_RATIO.max, step: 0.02, between: 'columns', onChange: save })}
        />
      )}
      {tabs.map((t) => (
        <TabPane key={t.id} tab={t} place={t.id === leftShown ? 'left' : t.id === rightShown ? 'right' : null} />
      ))}
      {!activeId && <Welcome />}
      <SplitDropZones />
    </div>
  )
}

function StatusBar(): ReactElement {
  const tab = useStore((s) => s.tabs.find((t) => t.id === s.activeTab))
  const split = useStore(isSplitShown)
  const live = useStore((s) => s.live)
  const conn = tab ? live[tab.connId] : undefined
  const open = Object.keys(live).length
  return (
    <div className="statusbar">
      <JobsPanel />
      <span>{open === 0 ? 'Not connected' : open === 1 ? '1 connection' : `${open} connections`}</span>
      {/* With two groups on screen it has to be said which tab the rest is about. */}
      {split && tab && <span className="ellipsis">{tabLabel(tab)}</span>}
      {conn && (
        <>
          <span className="ellipsis">
            {conn.name} · MongoDB {conn.serverVersion}
          </span>
          <span className="ellipsis">{conn.topology}</span>
        </>
      )}
      <span className="spacer" />
      <UpdateNotice />
      {conn?.readOnly && tab?.kind !== 'query' && (
        <span className="row" style={{ gap: 4 }}>
          <Icon name="lock" size={12} /> read-only connection
        </span>
      )}
      {tab?.kind === 'query' && tab.readOnly && (
        <span className="row" style={{ gap: 4 }}>
          <Icon name="lock" size={12} /> read-only
        </span>
      )}
    </div>
  )
}

const SIDEBAR_W = { min: 180, max: 600, start: 280 }
const clampSidebar = (w: number): number => Math.max(SIDEBAR_W.min, Math.min(SIDEBAR_W.max, w || SIDEBAR_W.start))

/** The same entries as the window's Help menu, which is hidden on Windows and Linux until Alt is pressed. */
function openHelpMenu(e: React.MouseEvent<HTMLButtonElement>): void {
  const r = e.currentTarget.getBoundingClientRect()
  showMenuAt(
    r.right - 220,
    r.bottom + 4,
    [
      { label: 'Keyboard shortcuts', icon: 'key', shortcut: shortcutLabel('app.shortcuts') || undefined, onClick: () => void openSettings('keyboard') },
      { separator: true },
      { label: 'Read me (opens the browser)', icon: 'link', onClick: () => openInBrowser(README_URL) },
      { label: 'Report a problem (opens the browser)', icon: 'link', onClick: () => openInBrowser(ISSUES_URL) }
    ],
    e.detail === 0
  )
}

export function App(): ReactElement {
  useTheme()
  const [sidebarW, setSidebarW] = useState(() => clampSidebar(Number(localStorageGet('sidebarW'))))
  const [dragging, setDragging] = useState(false)
  const connected = useStore((s) => Object.keys(s.live).length > 0)
  const assistantOpen = useAssistant((s) => s.open)
  const sidebarFolded = useFolds((s) => s.sidebar)
  useAppCommands()
  useClipboardConnections()
  useShortcut('app.connectionManager')

  useEffect(() => {
    void loadMarks()
    loadInitial()
      .then(() => initSession())
      .then(() => {
        // Settings → Workspace: start in the Connection Manager unless tabs came back or a restore offer is shown.
        const s = useStore.getState()
        if (startupManagerShown || !s.settings.connectionManagerOnStart || s.tabs.length || s.pendingSession || document.querySelector('.modal')) return
        startupManagerShown = true
        void openConnectionManager()
      })
      .catch((e) => toast(String(e), 'error'))
    const offJob = onEvent('job:progress', updateJob)
    const offTasks = watchTaskWrites()
    const offSensitive = watchSensitive()
    const offLost = onEvent('connection:lost', ({ connId, error }) => {
      const tabs = useStore.getState().tabs.filter((t) => t.connId === connId).length
      toast(`Connection ${connName(connId)} lost: ${error}`, 'error', tabs ? { label: 'Reopen its tabs', onClick: () => void reopenClosedTabs() } : undefined)
      void disconnect(connId)
    })
    const offMenu = onEvent('menu:command', ({ id }) => {
      if (COMMAND_IDS.has(id)) runCommand(id as CommandId)
    })
    // Closing the window with unsaved scripts: the main process then asks (see 'will-prevent-unload').
    const beforeUnload = (e: BeforeUnloadEvent): void => {
      if (unsavedScripts(useStore.getState().tabs).length) e.preventDefault()
    }
    window.addEventListener('beforeunload', beforeUnload)
    // Keyboard shortcuts: lib/commands.ts (installed by useAppCommands); tabs register their own commands.
    return () => {
      offJob()
      offTasks()
      offSensitive()
      offLost()
      offMenu()
      window.removeEventListener('beforeunload', beforeUnload)
    }
  }, [])

  const saveSidebar = (w: number): void => {
    setSidebarW(w)
    localStorageSet('sidebarW', String(w))
  }
  const startDrag = (e: React.MouseEvent): void => {
    e.preventDefault()
    setDragging(true)
    const move = (ev: MouseEvent): void => setSidebarW(clampSidebar(ev.clientX))
    const up = (ev: MouseEvent): void => {
      setDragging(false)
      saveSidebar(clampSidebar(ev.clientX))
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  return (
    <div className="app">
      <div className="toolbar" role="toolbar" aria-label="Main">
        <div className="brand">
          <Icon name="leaf" size={18} /> Shardwise
        </div>
        <button className="btn ghost" onClick={() => openConnectionManager()} title={withShortcut('Open the Connection Manager', 'app.connectionManager')}>
          <Icon name="plug" /> Connect
        </button>
        <span className="sep" />
        <button className="btn ghost" disabled={!connected} onClick={startImport} title={withShortcut('Import into the selected database or collection', 'app.import')}>
          <Icon name="import" /> Import
        </button>
        <button className="btn ghost" disabled={!connected} onClick={startExport} title={withShortcut('Export the selected database or collection', 'app.export')}>
          <Icon name="export" /> Export
        </button>
        <button
          id={TOOLS_BUTTON_ID}
          className="btn ghost"
          disabled={!connected}
          aria-haspopup="menu"
          onClick={(e) => openToolsMenu(e.currentTarget, currentTarget(), e.detail === 0)}
          title={withShortcut('Indexes, schema, validation, compare, masking and more for the selected collection', 'tool.menu')}
        >
          <Icon name="builder" /> Tools <Icon name="chevronDown" size={12} />
        </button>
        <span className="spacer" />
        <button className={`btn ghost ${assistantOpen ? 'active' : ''}`} aria-pressed={assistantOpen} title={withShortcut('AI assistant', 'app.toggleAssistant')} onClick={() => useAssistant.getState().toggle()}>
          <Icon name="sparkle" /> Assistant
        </button>
        <button className="btn ghost" aria-haspopup="menu" title="Shortcuts, read me, report a problem" onClick={openHelpMenu}>
          Help
        </button>
        <button className="btn ghost icon" title="Settings" aria-label="Settings" onClick={() => openSettings()}>
          <Icon name="settings" />
        </button>
      </div>
      <div className="main">
        {sidebarFolded ? (
          <button className="fold-strip left" title={withShortcut('Show the connections', 'app.toggleSidebar')} onClick={() => useFolds.getState().setFolded('sidebar', false)}>
            <Icon name="panelRight" size={14} />
            <span className="fold-label">Connections</span>
          </button>
        ) : (
          <>
            <div className="sidebar" style={{ width: sidebarW }}>
              <Sidebar />
            </div>
            <div
              className={`splitter ${dragging ? 'dragging' : ''}`}
              onMouseDown={startDrag}
              {...splitterProps({ label: 'Width of the connections', value: sidebarW, min: SIDEBAR_W.min, max: SIDEBAR_W.max, step: 20, between: 'columns', onChange: saveSidebar })}
            />
          </>
        )}
        <TabArea />
        {assistantOpen && <AssistantPanel />}
      </div>
      <StatusBar />
      <Toasts />
      <ConnectProgressHost />
      <ModalHost />
      <McpApprovalHost />
      <ContextMenuHost />
    </div>
  )
}

function localStorageGet(k: string): string | null {
  try {
    return localStorage.getItem(k)
  } catch {
    return null
  }
}

function localStorageSet(k: string, v: string): void {
  try {
    localStorage.setItem(k, v)
  } catch {
    // Non-essential UI preference.
  }
}
