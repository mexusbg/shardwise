import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { DragEvent, KeyboardEvent, MouseEvent, ReactElement } from 'react'
import { create } from 'zustand'
import { ambiguousTabs, isSplit, sideOf, stepTab, tabsOn } from '@shared/tabGroups'
import type { TabSide } from '@shared/tabGroups'
import { shortcutLabel, useShortcut, withShortcut } from '../../lib/commands'
import { activateTab, connName, isSplitShown, renameTab, tabLayout, useStore } from '../../state/store'
import type { AnyTab } from '../../state/store'
import {
  duplicateTab,
  joinTabGroups,
  moveToOtherSide,
  panelId,
  placeTab,
  reopenClosedTabs,
  requestCloseAll,
  requestCloseOthers,
  requestCloseTab,
  splitProblem,
  standardLabel,
  tabElementId,
  tabIcon,
  tabLabel,
  tabPlace
} from '../../state/tabs'
import { useMark } from '../../state/marks'
import { showMenu, showMenuAt } from '../ContextMenu'
import type { MenuItem } from '../ContextMenu'
import { Icon } from '../Icon'
import { promptDialog } from '../Modal'

/** The tab being dragged, for the drop places in the strips and over the views. */
export const useTabDrag = create<{ id: string | null }>(() => ({ id: null }))

export async function renameTabDialog(t: AnyTab): Promise<void> {
  const name = await promptDialog({
    title: 'Rename tab',
    label: `Name (empty: “${standardLabel(t)}”)`,
    initial: t.label ?? '',
    placeholder: standardLabel(t),
    confirmLabel: 'Rename'
  })
  if (name !== null) renameTab(t.id, name)
}

/** The icon, in the colour given to the tab's collection or, without one, its database. */
function TabIcon({ t }: { t: AnyTab }): ReactElement {
  const coll = useMark(t.connId, t.db, 'coll' in t && t.coll ? t.coll : undefined)
  const db = useMark(t.connId, t.db)
  return <Icon name={tabIcon(t)} size={13} style={coll?.color || db?.color ? { color: coll?.color ?? db?.color } : undefined} />
}

function tabMenu(t: AnyTab, side: TabSide): MenuItem[] {
  const s = useStore.getState()
  const active = t.id === s.activeTab
  const split = isSplit(tabLayout(s))
  const problem = splitProblem(t.id)
  const key = (id: Parameters<typeof shortcutLabel>[0]): string | undefined => (active ? shortcutLabel(id) || undefined : undefined)
  const others = tabsOn(tabLayout(s), side).length > 1
  return [
    { label: 'Close', icon: 'close', shortcut: key('tab.close'), onClick: () => requestCloseTab(t.id) },
    { label: 'Close others', disabled: !others, shortcut: key('tab.closeOthers'), onClick: () => requestCloseOthers(t.id) },
    { label: 'Close all', shortcut: shortcutLabel('tab.closeAll') || undefined, onClick: requestCloseAll },
    { label: 'Reopen closed tab', icon: 'history', disabled: !s.closedTabs.length, shortcut: shortcutLabel('tab.reopenClosed') || undefined, onClick: () => void reopenClosedTabs() },
    { separator: true },
    { label: 'Rename…', icon: 'edit', shortcut: key('tab.rename'), onClick: () => void renameTabDialog(t) },
    { label: 'Duplicate', icon: 'duplicate', shortcut: key('tab.duplicate'), onClick: () => duplicateTab(t) },
    { separator: true },
    {
      label: !split ? 'Split right' : side === 'left' ? 'Move to the right group' : 'Move to the left group',
      icon: side === 'left' ? 'panelRight' : 'panelLeft',
      disabled: !!problem,
      hint: problem ?? undefined,
      shortcut: key('tab.split'),
      onClick: () => moveToOtherSide(t.id)
    },
    ...(split ? [{ label: 'Join the groups', icon: 'table', shortcut: shortcutLabel('tab.join') || undefined, onClick: joinTabGroups } as MenuItem] : [])
  ]
}

/**
 * The tabs of one group. Tabs that do not fit scroll sideways: arrows at both ends page through them (disabled at either
 * end), the wheel scrolls them, the list button jumps to any tab, and the shown tab is always scrolled into view.
 */
export function TabStrip({ side, tabs, shown }: { side: TabSide; tabs: AnyTab[]; shown: string | null }): ReactElement {
  const active = useStore((s) => s.activeTab)
  const all = useStore((s) => s.tabs)
  const live = useStore((s) => s.live)
  const split = useStore(isSplitShown)
  const dragged = useTabDrag((s) => s.id)
  const [over, setOver] = useState<string | 'end' | null>(null)
  useShortcut('tab.close')
  const bar = useRef<HTMLDivElement>(null)
  const [edges, setEdges] = useState({ overflow: false, start: true, end: true })
  const twins = ambiguousTabs(all.map((t) => ({ id: t.id, label: tabLabel(t), db: t.db, conn: t.connId })))

  const measure = useCallback((): void => {
    const el = bar.current
    if (!el) return
    const next = { overflow: el.scrollWidth > el.clientWidth + 1, start: el.scrollLeft <= 1, end: el.scrollLeft + el.clientWidth >= el.scrollWidth - 1 }
    setEdges((prev) => (prev.overflow === next.overflow && prev.start === next.start && prev.end === next.end ? prev : next))
  }, [])

  useLayoutEffect(() => {
    const el = bar.current
    if (!el) return
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => {
      ro.disconnect()
    }
  }, [measure])

  useLayoutEffect(() => {
    bar.current?.querySelector('.tab.shown')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    measure()
  }, [shown, tabs.length, measure])

  useEffect(() => {
    if (!dragged) setOver(null)
  }, [dragged])

  const page = (dir: 1 | -1): void => {
    const el = bar.current
    if (el) el.scrollBy({ left: dir * Math.max(120, el.clientWidth * 0.7), behavior: 'smooth' })
  }
  const listTabs = (e: MouseEvent<HTMLButtonElement>): void => {
    const r = e.currentTarget.getBoundingClientRect()
    showMenuAt(
      r.right - 240,
      r.bottom + 2,
      tabs.map((t) => ({ label: `${tabLabel(t)} · ${tabPlace(t, connName(t.connId))}`, icon: tabIcon(t), checked: t.id === shown, onClick: () => activateTab(t.id) })),
      e.detail === 0
    )
  }

  const focusTab = (id: string): void => {
    requestAnimationFrame(() => document.getElementById(tabElementId(id))?.focus())
  }
  const onKeyDown = (e: KeyboardEvent, t: AnyTab): void => {
    if (e.target !== e.currentTarget || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
    const at = tabs.findIndex((x) => x.id === t.id)
    const go = (id: string | null | undefined): void => {
      if (!id) return
      activateTab(id)
      focusTab(id)
    }
    const step = (d: 1 | -1): string | null => (split ? stepTab({ ...tabLayout(useStore.getState()), active: t.id }, d) : (tabs[(at + d + tabs.length) % tabs.length]?.id ?? null))
    const actions: Record<string, () => void> = {
      ArrowRight: () => go(step(1)),
      ArrowLeft: () => go(step(-1)),
      Home: () => go(tabs[0]?.id),
      End: () => go(tabs[tabs.length - 1]?.id),
      Enter: () => document.getElementById(panelId(t.id))?.focus({ preventScroll: true }),
      ' ': () => activateTab(t.id),
      F2: () => void renameTabDialog(t),
      Delete: () => {
        requestCloseTab(t.id)
        requestAnimationFrame(() => {
          const next = useStore.getState().activeTab
          if (next && !document.querySelector('.modal')) focusTab(next)
        })
      }
    }
    if (!actions[e.key]) return
    e.preventDefault()
    e.stopPropagation()
    actions[e.key]()
  }

  const allowDrop = (e: DragEvent, at: string): void => {
    if (!dragged) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    setOver(at)
  }
  const drop = (e: DragEvent, before: string | null): void => {
    if (!dragged) return
    e.preventDefault()
    e.stopPropagation()
    // While one strip shows both groups, a tab dropped before another one joins that one's group.
    const target = split ? side : before ? sideOf(tabLayout(useStore.getState()), before) : sideOf(tabLayout(useStore.getState()), dragged)
    if (before !== dragged) placeTab(dragged, target, before)
    useTabDrag.setState({ id: null })
  }

  return (
    <div className={`tabstrip ${edges.overflow ? 'overflowing' : ''} ${split ? (tabs.some((t) => t.id === active) ? 'has-focus' : 'no-focus') : ''}`} style={{ gridColumn: side === 'left' ? 1 : 3, gridRow: 1 }}>
      {edges.overflow && (
        <button className="tab-scroll" aria-label="Scroll tabs left" title="Show the tabs to the left" disabled={edges.start} onClick={() => page(-1)}>
          <Icon name="chevronLeft" size={14} />
        </button>
      )}
      <div
        ref={bar}
        className={`tabbar ${over === 'end' ? 'drop-end' : ''}`}
        role="tablist"
        aria-label={split ? (side === 'left' ? 'Tabs of the left group' : 'Tabs of the right group') : 'Open tabs'}
        onScroll={measure}
        onWheel={(e) => {
          // A vertical wheel scrolls the tabs sideways.
          if (bar.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) bar.current.scrollLeft += e.deltaY
        }}
        onDragOver={(e) => allowDrop(e, 'end')}
        onDragLeave={() => setOver(null)}
        onDrop={(e) => drop(e, null)}
      >
        {tabs.map((t) => {
          const label = tabLabel(t)
          const twin = twins.get(t.id)
          const detail = twin === 'conn' ? [t.db, connName(t.connId)].filter(Boolean).join(' · ') : t.db
          const unsaved = t.kind === 'playground' && t.dirty
          return (
            <div
              key={t.id}
              id={tabElementId(t.id)}
              role="tab"
              aria-selected={t.id === shown}
              aria-controls={panelId(t.id)}
              aria-label={`${label}, ${tabPlace(t, connName(t.connId))}${unsaved ? ', not saved' : ''}`}
              tabIndex={t.id === shown ? 0 : -1}
              data-tab-id={t.id}
              className={`tab ${t.id === shown ? 'shown' : ''} ${t.id === active ? 'active' : ''} ${over === t.id ? 'drop-before' : ''}`}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.effectAllowed = 'move'
                e.dataTransfer.setData('application/x-shardwise-tab', t.id)
                // Changing the page while the drag starts would cancel it.
                requestAnimationFrame(() => useTabDrag.setState({ id: t.id }))
              }}
              onDragEnd={() => useTabDrag.setState({ id: null })}
              onDragOver={(e) => {
                e.stopPropagation()
                allowDrop(e, t.id)
              }}
              onDrop={(e) => drop(e, t.id)}
              onMouseDown={(e) => {
                if (e.button === 0) activateTab(t.id)
                else if (e.button === 1) e.preventDefault()
              }}
              onAuxClick={(e) => {
                if (e.button === 1) requestCloseTab(t.id)
              }}
              onDoubleClick={() => void renameTabDialog(t)}
              onKeyDown={(e) => onKeyDown(e, t)}
              onContextMenu={(e) => showMenu(e, tabMenu(t, sideOf(tabLayout(useStore.getState()), t.id)))}
              title={`${tabPlace(t, connName(t.connId))} — ${t.kind === 'playground' ? (t.filePath ?? t.title) : t.kind === 'query' ? (t.isView ? 'view' : 'collection') : standardLabel(t)}`}
            >
              <span className="conn-dot" style={{ background: live[t.connId]?.color ?? 'var(--leaf)' }} />
              {live[t.connId]?.readOnly && (
                <span className="ro-lock" title="Read-only connection">
                  <Icon name="lock" size={11} />
                </span>
              )}
              <TabIcon t={t} />
              <span className="ellipsis">
                {label}
                {unsaved && <span title="Not saved"> •</span>}
              </span>
              {detail && (
                <span className="tab-detail ellipsis" style={twin === 'conn' ? { flexShrink: 1 } : undefined}>
                  {detail}
                </span>
              )}
              <button
                className="btn ghost icon small close"
                tabIndex={-1}
                aria-label={`Close ${label}`}
                onMouseDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={() => requestCloseTab(t.id)}
                title={t.id === active ? withShortcut('Close tab', 'tab.close') : 'Close tab'}
              >
                <Icon name="close" size={12} />
              </button>
            </div>
          )
        })}
      </div>
      {edges.overflow && (
        <>
          <button className="tab-scroll" aria-label="Scroll tabs right" title="Show the tabs to the right" disabled={edges.end} onClick={() => page(1)}>
            <Icon name="chevronRight" size={14} />
          </button>
          <button className="tab-scroll list" aria-label="All tabs" aria-haspopup="menu" title={`All ${tabs.length} tabs`} onClick={listTabs}>
            <Icon name="chevronDown" size={14} />
          </button>
        </>
      )}
    </div>
  )
}

/** While a tab is dragged: the halves of the view area it can be dropped on. */
export function SplitDropZones(): ReactElement | null {
  const dragged = useTabDrag((s) => s.id)
  const wide = useStore((s) => s.wide)
  const enough = useStore((s) => s.tabs.length > 1)
  const [over, setOver] = useState<TabSide | null>(null)
  if (!dragged || !wide || !enough) return null
  const zone = (side: TabSide): ReactElement => (
    <div
      className={`split-zone ${side} ${over === side ? 'over' : ''}`}
      onDragOver={(e) => {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        setOver(side)
      }}
      onDragLeave={() => setOver(null)}
      onDrop={(e) => {
        e.preventDefault()
        setOver(null)
        placeTab(dragged, side)
        useTabDrag.setState({ id: null })
      }}
    >
      <span>{side === 'left' ? 'Left group' : 'Right group'}</span>
    </div>
  )
  return (
    <div className="split-zones">
      {zone('left')}
      {zone('right')}
    </div>
  )
}
