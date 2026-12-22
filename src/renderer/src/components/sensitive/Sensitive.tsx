import { useCallback, useId, useMemo } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { create } from 'zustand'
import { hideValues, withoutQuotedValues } from '@shared/sensitive'
import type { DataOrigin } from '@shared/sensitive'
import { setTextOrigin } from '../../lib/api'
import { setErrorFilter, toast, useStore } from '../../state/store'
import type { AnyTab, QueryTab } from '../../state/store'
import { Icon } from '../Icon'
import './sensitive.css'

/**
 * Sensitive-data mode in the window. Values stay hidden until the user shows them, per tab (`scope` = tab id) and only
 * until the app closes. This is about people looking at the screen; what may leave the app is decided in the main process.
 */
export const useRevealed = create<Record<string, boolean>>(() => ({}))

type Stores = Pick<ReturnType<typeof useStore.getState>, 'live' | 'connections'>

/** Mode of every connection opened so far: a tab can still show documents after its connection was lost. */
const known = new Map<string, { configId: string; sensitive: boolean }>()

/** `connId`: an open connection, or the id of a saved one (query library). */
function isOn(s: Stores, connId: string): boolean {
  const configId = s.live[connId]?.configId ?? known.get(connId)?.configId ?? connId
  const c = s.connections.find((x) => x.id === configId)
  return c ? !!c.sensitive : !!known.get(connId)?.sensitive
}

useStore.subscribe((s, before) => {
  if (s.live === before.live && s.connections === before.connections) return
  for (const l of Object.values(s.live)) known.set(l.connId, { configId: l.configId, sensitive: isOn(s, l.connId) })
})

/** One connection, or all whose values are shown together (comparisons): one with the mode is enough. */
type ConnIds = string | readonly string[]
const list = (c: ConnIds): readonly string[] => (typeof c === 'string' ? [c] : c)

export const isConnSensitive = (connId: string): boolean => isOn(useStore.getState(), connId)

export function useSensitive(connId: ConnIds, scope: string): { sensitive: boolean; hidden: boolean } {
  const sensitive = useStore((s) => list(connId).some((c) => isOn(s, c)))
  const shown = useRevealed((s) => !!s[scope])
  return { sensitive, hidden: sensitive && !shown }
}

/** Scope of a dialog: that of the tab it belongs to, otherwise its own, so every opening starts covered. */
export function useDialogScope(scope?: string): string {
  const own = `dialog${useId()}`
  return scope ?? own
}

/** The tab to hand to TableView, ListView and JsonView: while values are hidden, a locked copy without them. */
export function useShownTab(tab: QueryTab, scope = tab.id): QueryTab {
  const { hidden } = useSensitive(tab.connId, scope)
  return useMemo(() => (hidden ? { ...tab, docs: tab.docs && hideValues(tab.docs), issues: undefined, readOnly: true, valuesHidden: true } : tab), [tab, hidden])
}

/** For error messages: the server quotes values in them, so those are taken out while values are hidden. */
export function useShownError(connId: ConnIds, scope: string): (text: string) => string {
  const { hidden } = useSensitive(connId, scope)
  return useCallback((text) => (hidden ? withoutQuotedValues(text) : text), [hidden])
}

/**
 * For the panel of background jobs, which belongs to no tab: messages of jobs of a sensitive connection never show the
 * values the server quotes. A job that does not name its connection counts as one while a sensitive connection is open.
 */
export function useJobText(): (connId: string | undefined, text: string) => string {
  const live = useStore((s) => s.live)
  const connections = useStore((s) => s.connections)
  return useCallback(
    (connId, text) => ((connId ? [connId] : Object.keys(live)).some((c) => isOn({ live, connections }, c)) ? withoutQuotedValues(text) : text),
    [live, connections]
  )
}

/** Line above results: says that values are hidden and shows or hides them. Nothing on other connections. */
export function SensitiveBar({ connId, scope }: { connId: ConnIds; scope: string }): ReactElement | null {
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
export function SensitiveCover({ connId, scope, children }: { connId: ConnIds; scope: string; children: ReactNode }): ReactElement {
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
  setErrorFilter((text) => {
    const { activeTab } = useStore.getState()
    return blocked() && !(activeTab && useRevealed.getState()[activeTab]) ? withoutQuotedValues(text) : text
  })
  document.addEventListener('copy', onCopy, true)
  document.addEventListener('cut', onCopy, true)
  document.addEventListener('dragstart', onDrag, true)
  return () => {
    setTextOrigin(() => undefined)
    setErrorFilter((text) => text)
    document.removeEventListener('copy', onCopy, true)
    document.removeEventListener('cut', onCopy, true)
    document.removeEventListener('dragstart', onDrag, true)
  }
}
