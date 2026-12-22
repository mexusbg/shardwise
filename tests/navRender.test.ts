import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { newConnectionConfig } from '@shared/connection'

/**
 * Renders the window's frame (tree, tab strips, views, start screen, dialogs) to HTML without a browser and checks
 * what assistive technology and the end-to-end script rely on. Effects do not run here, so this is about markup only.
 */

// Server rendering reads the initial state of a zustand store; these tests need the current one.
vi.mock('zustand', () => {
  const make = (init: (set: (p: unknown) => void, get: () => unknown, api: unknown) => object): unknown => {
    let state: object = {}
    const subs = new Set<(s: object, prev: object) => void>()
    const api = {
      getState: () => state,
      setState: (p: unknown) => {
        const prev = state
        state = { ...state, ...(typeof p === 'function' ? p(state) : (p as object)) }
        subs.forEach((f) => f(state, prev))
      },
      subscribe: (f: (s: object, prev: object) => void) => (subs.add(f), () => subs.delete(f))
    }
    state = init(api.setState, api.getState, api)
    return Object.assign((pick: (s: object) => unknown = (s) => s) => pick(state), api)
  }
  return { create: (init?: never) => (init ? make(init) : make) }
})

// This folder is type-checked with the main process (no JSX, no DOM), so the renderer is loaded by path and typed here.
interface Store {
  useStore: { getState: () => { activeTab: string | null }; setState: (s: object) => void }
  openSchemaTab: (connId: string, db: string, coll: string) => string
  openIndexesTab: (connId: string, db: string, coll: string) => string
  toast: (text: string, kind: string) => void
}
const renderer = <T>(path: string): Promise<T> => import(/* @vite-ignore */ `../src/renderer/src/${path}`) as Promise<T>

let store: Store
let html: (el: ReactElement) => string
let App: () => ReactElement
let h: typeof import('react').createElement

beforeAll(async () => {
  const listeners = { addEventListener: () => {}, removeEventListener: () => {} }
  const memory = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => void memory.set(k, v), removeItem: (k: string) => void memory.delete(k) })
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('document', { ...listeners, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, activeElement: null, body: null, hidden: false, documentElement: { dataset: {}, style: {} } })
  vi.stubGlobal('window', { ...listeners, innerWidth: 1400, innerHeight: 900, matchMedia: () => ({ matches: false, ...listeners }), bridge: { invoke: () => new Promise(() => {}), on: () => {}, platform: 'win32' }, localStorage: globalThis.localStorage })
  store = await renderer<Store>('state/store.ts')
  App = (await renderer<{ App: () => ReactElement }>('App.tsx')).App
  h = (await import('react')).createElement
  const { renderToStaticMarkup } = await import('react-dom/server')
  html = renderToStaticMarkup
}, 120_000)

const count = (s: string, re: RegExp): number => [...s.matchAll(re)].length

describe('window frame', () => {
  it('first start: how to add a connection, no recent lists', () => {
    const out = html(h(App))
    expect(out).toContain('Add your first MongoDB server')
    expect(out).toContain('New connection…')
    expect(out).not.toContain('Recent collections')
    expect(out).toContain('id="tools-button"')
  })

  it('with saved connections: connect', () => {
    store.useStore.setState({ connections: [{ ...newConnectionConfig(), id: 'k1', name: 'Local' }] })
    const out = html(h(App))
    expect(out).toContain('Connect to one of your servers')
  })

  it('connected: tree with roles and next steps', () => {
    store.useStore.setState({
      live: { c1: { connId: 'c1', configId: 'k1', name: 'Local', serverVersion: '8.0.0', topology: 'Standalone', loading: false, databases: [{ name: 'shop', sizeOnDisk: 1, empty: false }] } } as never,
      expanded: { c1: true, 'c1/shop': true },
      collections: { 'c1/shop': [{ name: 'orders', type: 'collection' }, { name: 'users', type: 'collection' }] } as never
    })
    const out = html(h(App))
    expect(out).toContain('Go to a collection…')
    expect(out).toContain('role="tree"')
    expect(count(out, /role="treeitem"/g)).toBe(4)
    expect(count(out, /aria-expanded="true"/g)).toBeGreaterThanOrEqual(2)
    expect(count(out, /aria-level="3"/g)).toBe(2)
  })

  it('tabs: one group, one shown panel', () => {
    store.openSchemaTab('c1', 'shop', 'orders')
    store.openIndexesTab('c1', 'shop', 'users')
    const out = html(h(App))
    expect(count(out, /role="tablist"/g)).toBe(1)
    expect(count(out, /role="tab"/g)).toBe(2)
    expect(count(out, /role="tab" aria-selected="true"/g)).toBe(1)
    expect(count(out, /role="tabpanel"/g)).toBe(2)
    expect(out).not.toContain('Add your first')
  })

  it('two groups: both strips and panels, a splitter, one tab per strip is shown', async () => {
    const { moveToOtherSide } = await renderer<{ moveToOtherSide: (id: string) => void }>('state/tabs.ts')
    moveToOtherSide(store.useStore.getState().activeTab!)
    const out = html(h(App))
    expect(count(out, /role="tablist"/g)).toBe(2)
    expect(count(out, /role="tab" aria-selected="true"/g)).toBe(2)
    expect(out).toMatch(/role="separator"[^>]*aria-label="Size of the left tab group"|aria-label="Size of the left tab group"[^>]*role="separator"/)
    expect(count(out, /role="tabpanel"[^>]*display:none/g)).toBe(0)
  })

  it('in a narrow window the two groups are shown as one', () => {
    store.useStore.setState({ wide: false })
    const out = html(h(App))
    expect(count(out, /role="tablist"/g)).toBe(1)
    expect(count(out, /role="tabpanel"[^>]*display:none/g)).toBe(1)
    store.useStore.setState({ wide: true })
  })

  it('errors are messages with a close button', () => {
    store.toast('Broken', 'error')
    const out = html(h(App))
    expect(out).toContain('class="toast error"')
    expect(out).toContain('aria-label="Close message"')
  })

  it('the connection editor, the connection list and the settings render with names for their controls', async () => {
    const { editConnection } = await renderer<{ editConnection: (c: object, onConnect?: () => void) => Promise<unknown> }>('components/connections/ConnectionEditor.tsx')
    const { openConnectionManager } = await renderer<{ openConnectionManager: () => Promise<void> }>('components/connections/ConnectionManager.tsx')
    const { openSettings } = await renderer<{ openSettings: () => Promise<void> }>('components/SettingsDialog.tsx')
    void openConnectionManager()
    void editConnection(newConnectionConfig(), () => {})
    void openSettings()
    const out = html(h(App))
    expect(count(out, /role="dialog"/g)).toBe(3)
    expect(out).toMatch(/role="listbox"[^>]*aria-label="Saved connections/)
    expect(count(out, /role="option"/g)).toBe(1)
    expect(out).toContain('aria-label="Purple"')
    expect(out).toContain('Save &amp; connect')
    expect(out).toContain('aria-label="Settings"')
  })

  it('a dialog that deletes focuses Cancel, not the deleting button', async () => {
    const { confirmDialog } = await renderer<{ confirmDialog: (o: object) => Promise<boolean> }>('components/Modal.tsx')
    void confirmDialog({ title: 'Drop collection', message: 'shop.orders', confirmLabel: 'Drop it', danger: true })
    const out = html(h(App))
    const dialog = out.slice(out.indexOf('role="alertdialog"'))
    expect(dialog).toMatch(/<button[^>]*autofocus=""[^>]*>Cancel/i)
    expect(dialog).not.toMatch(/<button[^>]*autofocus=""[^>]*>Drop it/i)
  })
})
