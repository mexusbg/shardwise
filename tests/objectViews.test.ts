import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { newConnectionConfig } from '@shared/connection'
import { renderer, startRenderer, unnamedControls } from './helpers/renderer'
import type { Rendered } from './helpers/renderer'

/** Markup of the views and dialogs for indexes, collections and other objects. See helpers/renderer.ts for its limits. */
vi.mock('zustand', async () => (await import('./helpers/renderer')).zustandForRender())

type Fn = (...a: never[]) => unknown
interface Store {
  useStore: { getState: () => { tabs: unknown[] }; setState: (s: object) => void }
  [open: string]: unknown
}

let r: Rendered
let store: Store
let App: () => ReactElement

const live = (readOnly: boolean, serverVersion = '8.0.0'): object => ({ c1: { connId: 'c1', configId: 'k1', name: 'Local', serverVersion, topology: 'Standalone', loading: false, readOnly, databases: [{ name: 'shop', sizeOnDisk: 1, empty: false }] } })
const reset = (readOnly = false, version?: string): void =>
  store.useStore.setState({ live: live(readOnly, version), tabs: [], rightTabs: [], recentTabs: [], activeTab: null, connections: [{ ...newConnectionConfig(), id: 'k1', name: 'Local' }], collections: { 'c1/shop': [{ name: 'orders', type: 'collection' }] } })
const page = (): string => r.html(r.h(App))
/** Opens a dialog and gives its markup. */
const dialog = (open: () => unknown): string => {
  void open()
  // Dialogs stay open one above the other here: the last one is the new one.
  const at = [...page().matchAll(/<div[^>]*class="modal[ "]/g)].at(-1)?.index ?? 0
  expect(at).toBeGreaterThan(0)
  return page().slice(at)
}
const button = (html: string, label: string): string => {
  const m = [...html.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map((x) => x[0]).find((b) => b.replace(/<[^>]*>/g, '').trim() === label)
  if (!m) throw new Error(`No button "${label}"`)
  return m.slice(0, m.indexOf('>') + 1)
}

beforeAll(async () => {
  r = await startRenderer()
  store = await renderer<Store>('state/store.ts')
  App = (await renderer<{ App: () => ReactElement }>('App.tsx')).App
}, 120_000)
beforeEach(() => reset())

describe('views', () => {
  it.each([['openIndexesTab'], ['openSchemaTab'], ['openCollstatsTab'], ['openSearchindexesTab'], ['openUsersTab'], ['openServerStatusTab'], ['openFunctionsTab'], ['openMapreduceTab'], ['openSearchTab'], ['openAggregationTab'], ['openValidationTab']])('%s: every control has a name', (open) => {
    ;(store[open] as Fn)(...(['c1', 'shop', 'orders'] as never[]))
    expect(unnamedControls(page())).toEqual([])
  })
  it('nothing can be created on a read-only connection', () => {
    reset(true)
    ;(store.openIndexesTab as Fn)(...(['c1', 'shop', 'orders'] as never[]))
    expect(button(page(), 'Create index…')).toContain('disabled')
    reset(true)
    ;(store.openSearchindexesTab as Fn)(...(['c1', 'shop', 'orders'] as never[]))
    expect(button(page(), 'Create search index…')).toContain('disabled')
  })
})

describe('dialogs', () => {
  const target = { connId: 'c1', db: 'shop', coll: 'orders' }
  it('index: create and change', async () => {
    const { openCreateIndexDialog } = await renderer<{ openCreateIndexDialog: (o: object) => unknown }>('components/indexes/CreateIndexDialog.tsx')
    const create = dialog(() => openCreateIndexDialog({ ...target, keys: [{ field: 'a', kind: '1' }] }))
    expect(unnamedControls(create)).toEqual([])
    expect(create).toContain('Create index on')
    expect(button(create, 'Create index')).not.toContain('disabled')
    const edit = dialog(() => openCreateIndexDialog({ ...target, edit: { name: 'a_1', key: { a: 1 }, type: 'single', v: 2 } }))
    expect(unnamedControls(edit)).toEqual([])
    expect(button(edit, 'Change index')).toContain('disabled')
    expect(edit).toContain('Nothing changed yet')
  })
  it('collection: offers what the server version has', async () => {
    const { openCreateCollectionDialog, openCreateViewDialog } = await renderer<{ openCreateCollectionDialog: (o: object) => unknown; openCreateViewDialog: (o: object) => unknown }>('components/objects/CreateCollectionDialog.tsx')
    const now = dialog(() => openCreateCollectionDialog(target))
    expect(unnamedControls(now)).toEqual([])
    expect(now).not.toContain('Needs MongoDB')
    reset(false, '4.4.2')
    expect(dialog(() => openCreateCollectionDialog(target))).toContain('Needs MongoDB 5.0 or newer, this server has 4.4.2')
    const view = dialog(() => openCreateViewDialog({ ...target, source: 'orders' }))
    expect(unnamedControls(view)).toEqual([])
    expect(view).toContain('orders_view')
  })
  it('users: rights, holders and copying roles', async () => {
    const d = await renderer<Record<string, Fn>>('components/users/RightsDialogs.tsx')
    const user = { user: 'ann', db: 'shop', roles: [{ role: 'read', db: 'shop' }] }
    const copy = dialog(() => d.copyRolesDialog(...([{ connId: 'c1', from: user, local: [user, { user: 'cid', db: 'shop', roles: [] }], me: null }] as never[])))
    expect(unnamedControls(copy)).toEqual([])
    expect(copy).toContain('cid @ shop')
    expect(button(copy, 'Add roles')).toContain('disabled')
    expect(dialog(() => d.showRoleHolders(...(['c1', { role: 'read', db: 'shop' }] as never[])))).toContain('Who has read@shop')
    expect(dialog(() => d.showUserRights(...(['c1', user, ['shop']] as never[])))).toContain('Rights of ann')
  })
  it('colour and note, and one member of a replica set', async () => {
    const m = await renderer<Record<string, Fn>>('components/objects/MarkDialog.tsx')
    const mark = dialog(() => m.markDialog(...(['c1', 'shop', 'orders'] as never[])))
    expect(unnamedControls(mark)).toEqual([])
    expect(mark).toContain('Colour and note of orders')
    expect(mark).toContain('not on the server')
    expect(button(mark, 'Save')).toContain('disabled')
    const d = await renderer<Record<string, Fn>>('components/objects/MemberDialog.tsx')
    expect(dialog(() => d.memberDialog(...(['c1'] as never[])))).toContain('Connect to one member')
  })
  it('delete all documents: names the target and does not focus the delete button', async () => {
    const { emptyCollectionsDialog } = await renderer<{ emptyCollectionsDialog: (c: string, d: string, l: string[]) => unknown }>('components/tree/emptyDialog.tsx')
    const html = dialog(() => emptyCollectionsDialog('c1', 'shop', ['orders', 'users']))
    for (const t of ['Local', 'shop', 'orders', 'users', 'counting…']) expect(html).toContain(t)
    expect(button(html, 'Delete all documents')).not.toMatch(/autofocus/i)
  })
})
