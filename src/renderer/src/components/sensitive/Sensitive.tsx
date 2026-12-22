import { useMemo } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { create } from 'zustand'
import { hideValues } from '@shared/sensitive'
import type { DataOrigin } from '@shared/sensitive'
import { setTextOrigin } from '../../lib/api'
import { toast, useStore } from '../../state/store'
import type { AnyTab, QueryTab } from '../../state/store'
import { Icon } from '../Icon'
import './sensitive.css'

/**
 * Sensitive-data mode in the window. Values stay hidden until the user shows them, per tab (`scope` = tab id) and only
 * until the app closes. This is about people looking at the screen; what may leave the app is decided in the main process.
 */
const useRevealed = create<Record<string, boolean>>(() => ({}))

export const isConnSensitive = (connId: string): boolean => {
  const { live, connections } = useStore.getState()
  return !!connections.find((c) => c.id === live[connId]?.configId)?.sensitive
}

export function useSensitive(connId: string, scope: string): { sensitive: boolean; hidden: boolean } {
  const sensitive = useStore((s) => !!s.connections.find((c) => c.id === s.live[connId]?.configId)?.sensitive)
  const shown = useRevealed((s) => !!s[scope])
  return { sensitive, hidden: sensitive && !shown }
}

/** The tab to hand to TableView, ListView and JsonView: while values are hidden, a locked copy without them. */
export function useShownTab(tab: QueryTab, scope = tab.id): QueryTab {
  const { hidden } = useSensitive(tab.connId, scope)
  return useMemo(() => (hidden ? { ...tab, docs: tab.docs && hideValues(tab.docs), readOnly: true } : tab), [tab, hidden])
}

/** Line above results: says that values are hidden and shows or hides them. Nothing on other connections. */
export function SensitiveBar({ connId, scope }: { connId: string; scope: string }): ReactElement | null {
  const { sensitive, hidden } = useSensitive(connId, scope)
  if (!sensitive) return null
  return (
    <div className="sensitive-bar" role="status">
      <Icon name="shield" size={13} />
      <span>{hidden ? 'Values are hidden: this connection holds sensitive data.' : 'Values are shown. They cannot be copied or exported.'}</span>
      <button className="btn small ghost" onClick={() => useRevealed.setState({ [scope]: hidden })}>
        {hidden ? 'Show values' : 'Hide values'}
      </button>
    </div>
  )
}

/** For output that is not a list of documents (plans, charts, differences): nothing of it is rendered while hidden. */
export function SensitiveCover({ connId, scope, children }: { connId: string; scope: string; children: ReactNode }): ReactElement {
  const { sensitive, hidden } = useSensitive(connId, scope)
  if (!sensitive) return <>{children}</>
  if (!hidden)
    return (
      <>
        <SensitiveBar connId={connId} scope={scope} />
        {children}
      </>
    )
  return (
    <div className="sensitive-cover">
      <Icon name="shield" size={20} />
      <span>Hidden: this connection holds sensitive data.</span>
      <button className="btn small" onClick={() => useRevealed.setState({ [scope]: true })}>
        Show values
      </button>
    </div>
  )
}

/** Connections a tab shows data of. Unknown for comparisons, which have a second one: then nothing may be copied while a sensitive connection is open. */
export function tabOrigin(tab: AnyTab | undefined): DataOrigin | undefined {
  return tab?.connId && tab.kind !== 'compare' && tab.kind !== 'queries' && tab.kind !== 'tasks' ? { connIds: [tab.connId] } : undefined
}

const activeOrigin = (): DataOrigin | undefined => {
  const { tabs, activeTab } = useStore.getState()
  return tabOrigin(tabs.find((t) => t.id === activeTab))
}

/** Text the user may always take: names in the tree, forms of the app. Marked with `data-copy="app"`. */
const isAppText = (n: EventTarget | null): boolean => {
  const el = n instanceof Element ? n : n instanceof Node ? n.parentElement : null
  return !!el?.closest('[data-copy="app"]')
}

/** Tells the main process where copied text comes from, and stops the system's own copy, cut and drag of selected text. */
export function watchSensitive(): () => void {
  setTextOrigin(activeOrigin)
  const blocked = (): boolean => {
    const o = activeOrigin()
    if (o && o !== 'app') return o.connIds.some(isConnSensitive)
    return Object.keys(useStore.getState().live).some(isConnSensitive)
  }
  const onCopy = (e: Event): void => {
    if (!blocked() || isAppText(e.target)) return
    e.preventDefault()
    e.stopImmediatePropagation()
    toast('Not copied: this connection keeps its data private. Turn off "Sensitive data" in the connection settings to allow this.')
  }
  // Tabs and fields are dragged as elements; dragging selected text starts at a text node.
  const onDrag = (e: DragEvent): void => {
    if (e.target instanceof Text && blocked() && !isAppText(e.target)) e.preventDefault()
  }
  document.addEventListener('copy', onCopy, true)
  document.addEventListener('cut', onCopy, true)
  document.addEventListener('dragstart', onDrag, true)
  return () => {
    setTextOrigin(() => undefined)
    document.removeEventListener('copy', onCopy, true)
    document.removeEventListener('cut', onCopy, true)
    document.removeEventListener('dragstart', onDrag, true)
  }
}
