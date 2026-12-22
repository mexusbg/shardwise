import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { Binary, Int32, ObjectId } from 'bson'
import { newConnectionConfig } from '@shared/connection'

/**
 * Renders the query tab to HTML without a browser (see navRender.test.ts) and checks names, states and roles. Effects
 * do not run here.
 */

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

// Without a layout no row would be drawn: here all are.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (o: { count: number; estimateSize: (i: number) => number }) => {
    const items = Array.from({ length: o.count }, (_, index) => ({ index, key: index, start: index * o.estimateSize(index), end: (index + 1) * o.estimateSize(index), size: o.estimateSize(index) }))
    return { getVirtualItems: () => items, getTotalSize: () => items.at(-1)?.end ?? 0, measure: () => {}, measureElement: () => {}, scrollToIndex: () => {} }
  }
}))

interface Tab {
  id: string
}
interface Store {
  useStore: { getState: () => { tabs: Tab[]; live: object }; setState: (s: object) => void }
  openCollectionTab: (connId: string, db: string, coll: string, isView: boolean) => string
  patchTab: (id: string, p: object) => void
}
const renderer = <T>(path: string): Promise<T> => import(/* @vite-ignore */ `../src/renderer/src/${path}`) as Promise<T>

let store: Store
let html: (el: ReactElement) => string
let QueryTab: (p: { tab: Tab }) => ReactElement
let h: typeof import('react').createElement
let id: string

const docs = [
  { _id: new ObjectId('650000000000000000000001'), name: 'Ada', age: new Int32(36), address: { city: 'London' }, key: new Binary(new Uint8Array(16), 4) },
  { _id: new ObjectId('650000000000000000000002'), name: 'Bob', age: new Int32(41), address: { city: 'Sofia' } }
]

beforeAll(async () => {
  const listeners = { addEventListener: () => {}, removeEventListener: () => {} }
  const memory = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => void memory.set(k, v), removeItem: (k: string) => void memory.delete(k) })
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('document', { ...listeners, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, activeElement: null, body: null, hidden: false, documentElement: { dataset: {}, style: {} } })
  vi.stubGlobal('window', { ...listeners, innerWidth: 1400, innerHeight: 900, matchMedia: () => ({ matches: false, ...listeners }), bridge: { invoke: () => new Promise(() => {}), on: () => {}, platform: 'win32' }, localStorage: globalThis.localStorage })
  store = await renderer<Store>('state/store.ts')
  QueryTab = (await renderer<{ QueryTab: typeof QueryTab }>('components/QueryTab.tsx')).QueryTab
  h = (await import('react')).createElement
  const { renderToStaticMarkup } = await import('react-dom/server')
  html = renderToStaticMarkup
  store.useStore.setState({ connections: [{ ...newConnectionConfig(), id: 'k1', name: 'Local' }], live: { c1: { connId: 'c1', configId: 'k1', name: 'Local' } } })
  id = store.openCollectionTab('c1', 'shop', 'users', false)
}, 120_000)

const render = (p: object = {}): string => {
  store.patchTab(id, { docs, applied: { filter: {}, skip: 0, limit: 0 }, view: 'table', selection: [], page: 0, count: null, vqbOpen: false, loading: false, error: undefined, layout: undefined, find: undefined, ...p })
  return html(h(QueryTab, { tab: store.useStore.getState().tabs.find((t) => t.id === id)! }))
}
const count = (s: string, re: RegExp): number => [...s.matchAll(re)].length
/** Buttons, selects and inputs that say nothing to a screen reader. */
const unnamed = (out: string): string[] => [
  ...[...out.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs)].filter(([, attrs, body]) => !/aria-label="[^"]+"/.test(attrs) && !body.replace(/<[^>]*>/g, '').trim()).map((m) => m[0]),
  ...[...out.matchAll(/<(?:select|input)\b[^>]*>/g)].map((m) => m[0]).filter((el) => {
    const own = /\sid="([^"]+)"/.exec(el)?.[1]
    return !/aria-label="[^"]+"/.test(el) && !(own && out.includes(`for="${own}"`)) && !new RegExp(`<label[^>]*>(?:(?!</label>).)*${el.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 's').test(out)
  })
]

describe('query tab', () => {
  it('gives every control a name, in all views and with the Filter Builder open', () => {
    const rule = (id: string, p: object): object => ({ kind: 'rule', id, enabled: true, field: 'a', op: 'eq', valueType: 'string', value: '', value2: '', caseInsensitive: false, ...p })
    const vqb = {
      ...(store.useStore.getState().tabs[0] as unknown as { vqb: object }).vqb,
      root: {
        kind: 'group', id: 'r', enabled: true, op: 'and',
        children: [
          rule('1', {}), rule('2', { op: 'size' }), rule('3', { op: 'mod' }), rule('4', { op: 'near' }), rule('5', { op: 'withinShape' }), rule('6', { op: 'in' }), rule('7', { op: 'type', value: 'string' }), rule('8', { op: 'text' }),
          rule('9', { op: 'gt', valueType: 'date' }), { kind: 'group', id: 'g', enabled: true, op: 'elemMatch', field: 'items', children: [rule('10', { op: 'range_gte_lt', valueType: 'int' })] }
        ]
      },
      projection: [{ id: 'p', enabled: true, field: 'a', mode: 'slice', slice: '5' }],
      sort: [{ id: 's', enabled: true, field: 'a', dir: 1 }]
    }
    for (const p of [{ view: 'table' }, { view: 'list' }, { view: 'json' }, { view: 'code' }, { vqbOpen: true, vqb }, { find: { text: 'x', at: 0 } }]) expect(unnamed(render(p)), JSON.stringify(Object.keys(p))).toEqual([])
  })

  it('has one primary Run, also with the Filter Builder open', () => {
    const out = render({ vqbOpen: true })
    expect(count(out, /class="btn (?:small )?primary/g)).toBe(1)
    expect(out).toContain('role="separator"')
    expect(out).toContain('aria-label="Width of the Filter Builder"')
  })

  it('offers Edit and Show only for a selected document', () => {
    const edit = (out: string): string => /<button[^>]*aria-label="Edit the selected document as JSON"[^>]*>/.exec(out)![0]
    expect(edit(render())).toContain('disabled')
    expect(edit(render())).toContain('Select a document')
    expect(edit(render({ selection: [1] }))).not.toContain('disabled')
    expect(edit(render({ docs: docs.slice(0, 1) }))).not.toContain('disabled')
  })

  it('names the columns and their order', () => {
    const out = render({ applied: { filter: {}, sort: { age: -1 }, skip: 0, limit: 0 } })
    expect(out).toContain('role="grid"')
    expect(out).toContain('aria-rowcount="3"')
    expect(out).toMatch(/aria-sort="descending"[^>]*title="age"/)
    expect(out).toMatch(/aria-sort="none"[^>]*title="name"/)
  })

  it('arranges the columns: nested fields, pinned first, hidden ones left out', () => {
    const names = (out: string): string[] => [...out.matchAll(/role="columnheader"[^>]*title="([^"]+)"/g)].map((m) => m[1])
    expect(names(render())).toEqual(['_id', 'name', 'age', 'address', 'key'])
    expect(names(render({ layout: { flat: true, pinned: ['name'], hidden: ['key'] } }))).toEqual(['name', '_id', 'age', 'address.city'])
  })

  it('draws the cells: numbers to the right, missing fields, matches of a search and the selection', () => {
    const out = render({ selection: [1], find: { text: 'ada', at: 0 } })
    expect(count(out, /role="row"/g)).toBe(3)
    expect(count(out, /role="gridcell"/g)).toBe(10)
    expect(out).toMatch(/<td[^>]*class="[^"]*\bnum\b[^"]*"[^>]*>(?:<[^>]*>)*36/)
    expect(count(out, /find-at/g)).toBe(1)
    expect(count(out, /aria-selected="true"/g)).toBe(1)
    expect(out).toContain('00000000-0000-0000-0000-000000000000')
    expect(out).toContain('1 of 1')
  })

  it('draws the table with more columns than fit, and values that are no documents', () => {
    const wide = Object.fromEntries(Array.from({ length: 90 }, (_, i) => [`f${i}`, i]))
    expect(count(render({ docs: [wide], layout: { pinned: ['f3'] } }), /role="gridcell"/g)).toBe(90)
    expect(count(render({ docs: [{ _id: 1, a: 'x' }, { _id: 2 }], tablePath: ['a'] }), /role="gridcell"/g)).toBeGreaterThan(0)
    store.patchTab(id, { tablePath: [] })
  })

  it('draws the list with the match of a search', () => {
    const out = render({ view: 'list', find: { text: 'sofia', at: 0 } })
    expect(count(out, /role="group" aria-label="Document \d/g)).toBe(2)
    expect(out).toContain('1 of 1')
  })

  it('says why there is nothing to see', () => {
    expect(render({ docs: [], applied: { filter: { a: 1 }, skip: 0, limit: 0 } })).toContain('Clear the filter')
    const empty = render({ docs: [] })
    expect(empty).toContain('users has no documents.')
    expect(empty).not.toContain('Clear the filter')
  })

  it('explains a query that ran into its time limit and offers a longer one', () => {
    const out = render({ docs: undefined, error: { part: 'run', message: 'The query took longer than its limit.', timedOut: true } })
    expect(out).toContain('role="alert"')
    expect(out).toMatch(/<button[^>]*>[^<]*(5 minutes|without)/i)
  })
})

describe('menu of a value', () => {
  interface Item {
    label?: string
    disabled?: boolean
    submenu?: Item[]
  }
  let docMenu: (tab: Tab, i: number, path: string) => Item[]
  beforeAll(async () => {
    docMenu = (await renderer<{ docMenu: typeof docMenu }>('components/views/common.tsx')).docMenu
  })
  const menu = (path: string, doc: object, p: object = {}): Item[] => {
    store.patchTab(id, { docs: [doc], selection: [0], ...p })
    return docMenu(store.useStore.getState().tabs.find((t) => t.id === id)!, 0, path)
  }
  const labels = (items: Item[]): (string | undefined)[] => items.flatMap((i) => [i.label, ...(i.submenu ? labels(i.submenu) : [])])
  const doc = { _id: docs[0]._id, customerId: new ObjectId(), name: 'Ada', refs: [new ObjectId()] }

  it('follows ids, also inside arrays, and finds what refers to the document', () => {
    for (const path of ['customerId', 'refs', 'refs.0']) expect(labels(menu(path, doc)), path).toContain('Follow Reference')
    expect(labels(menu('name', doc))).not.toContain('Follow Reference')
    expect(labels(menu('name', doc))).toContain('Find Documents That Refer to This One…')
    expect(labels(menu('customerId', doc))).toContain('Copy ObjectId Date')
  })

  it('offers no edit on a read-only connection or of the _id', () => {
    const change = (items: Item[]): Item => items.find((i) => i.label === 'Change Value or Type…')!
    expect(change(menu('name', doc)).disabled).toBe(false)
    expect(change(menu('_id', doc)).disabled).toBe(true)
    store.useStore.setState({ live: { c1: { connId: 'c1', configId: 'k1', name: 'Local', readOnly: true } } })
    const items = menu('name', doc)
    for (const label of ['Change Value or Type…', 'Rename…', 'Remove…', 'Add Field…', 'Edit as JSON…', 'New Document…', 'Duplicate…', 'Delete Document…', 'Delete All Matching…']) expect(items.find((i) => i.label === label)?.disabled, label).toBe(true)
    store.useStore.setState({ live: { c1: { connId: 'c1', configId: 'k1', name: 'Local' } } })
  })
})

describe('other views and dialogs', () => {
  it('pipeline editor: takes over the index hint', async () => {
    const { AggregationView } = await renderer<{ AggregationView: (p: { tab: object }) => ReactElement }>('components/aggregation/AggregationView.tsx')
    const out = html(h(AggregationView, { tab: { id: 'agg', type: 'tool', kind: 'aggregation', connId: 'c1', db: 'shop', coll: 'users', title: 't', init: { pipeline: '[]', hint: 'age_1' } } }))
    expect(out).toContain('value="age_1"')
  })

  it('reference dialogs open and say what they look for', async () => {
    const { followReference, findReferrersDialog } = await renderer<{ followReference: (t: Tab, path: string, v: unknown, choose: boolean) => Promise<void>; findReferrersDialog: (t: Tab, id: unknown) => void }>('components/references/references.tsx')
    const { ModalHost } = await renderer<{ ModalHost: () => ReactElement }>('components/Modal.tsx')
    store.useStore.setState({ collections: { 'c1/shop': [{ name: 'users', type: 'collection' }] } })
    const tab = store.useStore.getState().tabs.find((t) => t.id === id)!
    void followReference(tab, 'customerId', docs[0]._id, true)
    findReferrersDialog(tab, docs[0]._id)
    await Promise.resolve()
    await Promise.resolve()
    const out = html(h(ModalHost))
    expect(count(out, /role="dialog"/g)).toBe(2)
    expect(out).toContain('650000000000000000000001')
    expect(out).toContain('customerId')
    expect(unnamed(out)).toEqual([])
  })
})
