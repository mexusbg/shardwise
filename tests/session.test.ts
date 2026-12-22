import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SavedSession, SavedTab } from '@shared/api'
import type { ClosedBatch } from '@shared/closedTabs'
import { newConnectionConfig } from '@shared/connection'
import { decodeIpc, encodeIpc } from '@shared/ipcCodec'

/** Tabs over restarts and lost connections, with the real store and a stubbed main process (no browser). */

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

interface Tab {
  id: string
  kind: string
  title: string
  code: string
  dirty: boolean
}
interface State {
  tabs: Tab[]
  live: Record<string, object>
  closedTabs: ClosedBatch[]
  pendingSession: SavedSession | null
  toasts: { text: string; action?: { label: string; onClick: () => void } }[]
}
interface Store {
  useStore: { getState: () => State; setState: (s: object) => void }
  openPlaygroundTab: (connId: string, db: string, init?: object) => string
  closeTabs: (ids: string[]) => void
  disconnect: (connId: string, lost?: boolean) => Promise<void>
}
const renderer = <T>(path: string): Promise<T> => import(/* @vite-ignore */ `../src/renderer/src/${path}`) as Promise<T>

let store: Store
let session: { restoreSession: (s: SavedSession) => Promise<void>; trackSession: () => () => void }
let tabs: { reopenClosedTabs: () => Promise<void>; unsavedWork: () => boolean }
let connect: () => Promise<unknown>
const saved: SavedSession[] = []

beforeAll(async () => {
  const listeners = { addEventListener: () => {}, removeEventListener: () => {} }
  const memory = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => void memory.set(k, v), removeItem: (k: string) => void memory.delete(k) })
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('document', { ...listeners, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, activeElement: null, body: null, hidden: false, documentElement: { dataset: {}, style: {} } })
  vi.stubGlobal('window', {
    ...listeners,
    innerWidth: 1400,
    innerHeight: 900,
    matchMedia: () => ({ matches: false, ...listeners }),
    localStorage: globalThis.localStorage,
    bridge: {
      platform: 'win32',
      on: () => {},
      invoke: async (method: string, text: never) => {
        const args = decodeIpc(text) as unknown[]
        try {
          if (method === 'saveSession') saved.push(args[0] as SavedSession)
          return { ok: true, value: encodeIpc(method === 'connect' ? await connect() : method === 'listDatabases' ? [] : null) }
        } catch (e) {
          return { ok: false, error: (e as Error).message }
        }
      }
    }
  })
  store = await renderer('state/store.ts')
  session = await renderer('lib/session.ts')
  tabs = await renderer('state/tabs.ts')
}, 120_000)

const refused = (): Promise<never> => Promise.reject(new Error('no route'))
beforeEach(() => {
  saved.length = 0
  connect = refused
  store.useStore.setState({
    connections: [{ ...newConnectionConfig(), id: 'k1', name: 'Local' }, { ...newConnectionConfig(), id: 'k2', name: 'VPN' }],
    live: { c1: { connId: 'c1', configId: 'k1', name: 'Local' } },
    tabs: [], rightTabs: [], activeTab: null, recentTabs: [], closedTabs: [], pendingSession: null, toasts: []
  })
})

const s = (): State => store.useStore.getState()
const script = (configId: string, title: string, code: string, dirty = true): SavedTab => ({ kind: 'playground', configId, db: 'x', title, code, language: 'javascript', ...(dirty ? { dirty } : {}) })
const profiler = (configId: string): SavedTab => ({ kind: 'profiler', configId, db: 'x' })
const after = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const codes = (l: SavedTab[] = []): string[] => l.map((t) => (t.kind === 'playground' ? t.code : t.kind))

describe('tabs of a connection that cannot be opened at the start', () => {
  it('stay in the saved session until they are open again', async () => {
    const stop = session.trackSession()
    try {
      await session.restoreSession({ savedAt: new Date(), active: 0, tabs: [script('k2', 'Playground 1', 'unsaved work'), profiler('k1'), profiler('deleted')] })
      expect(s().tabs.map((t) => t.kind)).toEqual(['profiler'])
      expect(tabs.unsavedWork()).toBe(true)
      await after(1700)
      expect(codes(saved.at(-1)?.tabs)).toEqual(['profiler', 'unsaved work'])
      expect(saved.at(-1)!.active).toBe(0)

      const again = s().toasts.find((t) => t.text.startsWith('2 tabs could not be restored'))!.action!
      expect(again.label).toBe('Try again')
      again.onClick()
      await after(50)
      expect(s().closedTabs).toHaveLength(1)

      // Other tabs closed since are not what "Try again" means.
      store.closeTabs([store.openPlaygroundTab('c1', 'x', { code: 'other' })])
      connect = () => Promise.resolve({ connId: 'c2', serverVersion: '8.0', topology: 'single' })
      again.onClick()
      await after(50)
      expect(s().tabs.map((t) => t.code ?? t.kind)).toEqual(['unsaved work', 'profiler'])
      expect(s().tabs[0]).toMatchObject({ title: 'Playground 1', dirty: true })
      expect(s().closedTabs.map((b) => codes(b.tabs.map((t) => t.tab)))).toEqual([['other']])
      store.closeTabs(s().tabs.map((t) => t.id))
      await after(1700)
      expect(saved.at(-1)!.tabs).toEqual([])
    } finally {
      stop()
    }
  })

  it('are not overwritten in the file while the connection is still being opened', async () => {
    let fail!: () => void
    connect = () => new Promise((_, no) => (fail = () => no(new Error('no route'))))
    const stop = session.trackSession()
    try {
      const done = session.restoreSession({ savedAt: new Date(), active: 0, tabs: [script('k2', 'Playground 1', 'unsaved work')] })
      store.openPlaygroundTab('c1', 'x', { code: 'new' })
      await after(1700)
      expect(saved).toEqual([])
      fail()
      await done
      await after(1700)
      expect(codes(saved.at(-1)?.tabs)).toEqual(['new', 'unsaved work'])
    } finally {
      stop()
    }
  })

  it('does not drop tabs that are closed while a connection is being opened', async () => {
    store.useStore.setState({ closedTabs: [{ tabs: [{ tab: script('k2', 'A', 'a'), index: 0 }], active: 0 }] })
    let go!: () => void
    connect = () => new Promise((yes) => (go = () => yes({ connId: 'c2', serverVersion: '8.0', topology: 'single' })))
    const done = tabs.reopenClosedTabs()
    store.closeTabs([store.openPlaygroundTab('c1', 'x', { code: 'b' })])
    await after(10)
    go()
    await done
    expect(s().tabs.map((t) => t.code)).toEqual(['a'])
    expect(s().closedTabs.map((b) => codes(b.tabs.map((t) => t.tab)))).toEqual([['b']])
  })
})

describe('a lost connection', () => {
  it('keeps unsaved scripts in the session and in the warning before quitting', async () => {
    const stop = session.trackSession()
    try {
      store.openPlaygroundTab('c1', 'x', { code: 'typed', dirty: true })
      await store.disconnect('c1', true)
      expect(s().tabs).toEqual([])
      expect(tabs.unsavedWork()).toBe(true)
      await after(1700)
      expect(codes(saved.at(-1)?.tabs)).toEqual(['typed'])
    } finally {
      stop()
    }
  })

  it('is no reason to warn when nothing was unsaved, or when the user disconnected', async () => {
    store.openPlaygroundTab('c1', 'x', { code: 'saved' })
    await store.disconnect('c1', true)
    expect(tabs.unsavedWork()).toBe(false)
    store.useStore.setState({ live: { c1: { connId: 'c1', configId: 'k1', name: 'Local' } } })
    store.openPlaygroundTab('c1', 'x', { code: 'given up', dirty: true })
    await store.disconnect('c1')
    expect(tabs.unsavedWork()).toBe(false)
  })
})

describe('titles of scripts, which name their drafts', () => {
  const title = (init?: object): string => {
    const id = store.openPlaygroundTab('c1', 'x', init)
    return s().tabs.find((t) => t.id === id)!.title
  }
  it('are never given twice, also not one of a session that is still to be restored', async () => {
    const first = Number(/\d+$/.exec(title())![0])
    const pending = { savedAt: new Date(), active: 0, tabs: [script('k1', `Playground ${first + 1}`, 'old')] }
    store.useStore.setState({ pendingSession: pending })
    expect(title()).toBe(`Playground ${first + 2}`)
    expect([title({ title: 'Report' }), title({ title: 'Report' })]).toEqual(['Report', 'Report (2)'])
    // Files have no draft.
    expect([title({ title: 'a.js', filePath: 'C:/a.js' }), title({ title: 'a.js', filePath: 'C:/b/a.js' })]).toEqual(['a.js', 'a.js'])
    // The restored one keeps its title, and so its draft.
    await session.restoreSession(pending)
    expect(s().tabs.at(-1)).toMatchObject({ title: `Playground ${first + 1}`, code: 'old' })
  })

  it('stay the same when a tab is reopened', async () => {
    store.closeTabs([store.openPlaygroundTab('c1', 'x', { title: 'Mine' })])
    expect(title({ title: 'Mine' })).toBe('Mine (2)')
    await tabs.reopenClosedTabs()
    expect(s().tabs.map((t) => t.title).sort()).toEqual(['Mine', 'Mine (2)'])
  })
})

it('a session that was not answered yet stays in the file behind the new tabs', async () => {
  const stop = session.trackSession()
  try {
    store.useStore.setState({ pendingSession: { savedAt: new Date(), active: 0, tabs: [script('k1', 'Old', 'old work')] } })
    store.openPlaygroundTab('c1', 'x', { code: 'new work' })
    await after(1700)
    expect(codes(saved.at(-1)?.tabs)).toEqual(['new work', 'old work'])
    expect(saved.at(-1)!.active).toBe(0)
    store.useStore.setState({ pendingSession: null })
    await after(1700)
    expect(codes(saved.at(-1)?.tabs)).toEqual(['new work'])
  } finally {
    stop()
  }
})

it('a new try to connect takes the message of the failed one away', async () => {
  const p = await renderer<{ startAttempt: (id: string, name: string) => string; failAttempt: (id: string, error: string) => void; useConnectAttempts: { getState: () => { list: { id: string }[] } } }>('state/connectProgress.ts')
  const other = p.startAttempt('k1', 'Local')
  p.failAttempt(other, 'no route')
  p.failAttempt(p.startAttempt('k2', 'VPN'), 'no route')
  const again = p.startAttempt('k2', 'VPN')
  expect(p.useConnectAttempts.getState().list.map((a) => a.id)).toEqual([other, again])
})
