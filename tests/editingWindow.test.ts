import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement, ReactNode } from 'react'
import { Binary, Int32, ObjectId } from 'bson'
import type { Doc, SaveDocumentRequest } from '@shared/api'
import { convertValue, editText } from '@shared/bsonValue'
import { newConnectionConfig } from '@shared/connection'
import { decodeIpc, encodeIpc } from '@shared/ipcCodec'
import { button, elements, mount, mountElement, press, textOf } from './helpers/hooks'
import type { Mounted } from './helpers/hooks'

/** Editing in the window with a stubbed main process, without a browser (see helpers/hooks.ts). */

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
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (o: { count: number }) => {
    const items = Array.from({ length: o.count }, (_, index) => ({ index, key: index, start: index * 30, end: (index + 1) * 30, size: 30 }))
    return { getVirtualItems: () => items, getTotalSize: () => items.at(-1)?.end ?? 0, measure: () => {}, measureElement: () => {}, scrollToIndex: () => {} }
  }
}))

interface Tab {
  id: string
  kind: string
  coll: string
  docs: Doc[] | null
  sortText: string
  readOnly: boolean
  init?: unknown
}
interface Toast {
  text: string
  times: number
  action?: { label: string; onClick: () => void }
}
interface State {
  tabs: Tab[]
  toasts: Toast[]
  closedTabs: { tabs: { tab: { coll?: string; init?: unknown } }[] }[]
}
interface Store {
  useStore: { getState: () => State; setState: (s: object | ((s: State) => object)) => void }
  openCollectionTab: (connId: string, db: string, coll: string, isView: boolean) => string
  openToolTab: (t: object) => string
  patchTab: (id: string, p: object) => void
  closeTabs: (ids: string[]) => void
  toast: (text: string, kind: string, action?: Toast['action']) => void
}
interface Dialogs {
  saveInPlace: (tabId: string, target: { doc: Doc }, path: string, text: string) => Promise<unknown>
  editDocumentDialog: (tab: Tab, i: number) => Promise<void>
  editValueDialog: (tab: Tab, i: number, path: string) => void
  insertDocumentDialog: (tab: Tab, text?: string) => void
  fieldOpDialog: (tab: Tab, kind: string, path: string, i?: number) => void
}
interface CellEditing {
  edit: { text: string; path: string; box: boolean } | null
  row: number
  start: (i: number, path: string, initial: string, isText: boolean) => void
  finish: (text: string | null) => void
  expand: () => void
}

const renderer = <T>(path: string): Promise<T> => import(/* @vite-ignore */ `../src/renderer/src/${path}`) as Promise<T>
const calls: { method: string; args: unknown[] }[] = []
let answer: (method: string, args: unknown[]) => unknown = () => null

let S: Store
let D: Dialogs
let refreshPage: (id: string) => Promise<void>
let toggleSort: (id: string, field: string, add: boolean) => void
let reopenClosedTabs: () => Promise<void>
let duplicateTab: (t: Tab) => void
let useCellEdit: (tab: Tab, shown: (row: number, path: string) => boolean) => CellEditing
let useKeepInit: (id: string, parts: object) => void
let ModalHost: () => ReactElement<{ children: ReactElement<{ children: ReactElement<Record<string, unknown>> }>[] }>
let QueryTab: (p: { tab: Tab }) => ReactElement
let FindBar: (p: object) => ReactElement
let undo: { doneToast: (tab: Tab, text: string, undo: object) => void }
let html: (el: ReactElement) => string
let h: typeof import('react').createElement

beforeAll(async () => {
  const l = { addEventListener: () => {}, removeEventListener: () => {} }
  const memory = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => void memory.set(k, v), removeItem: (k: string) => void memory.delete(k) })
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('document', { ...l, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, activeElement: null, body: null, hidden: false, documentElement: { dataset: {}, style: {} } })
  vi.stubGlobal('window', {
    ...l,
    innerWidth: 1400,
    innerHeight: 900,
    matchMedia: () => ({ matches: false, ...l }),
    localStorage: globalThis.localStorage,
    bridge: {
      platform: 'win32',
      on: () => {},
      invoke: async (method: string, text: string) => {
        const args = decodeIpc(text) as unknown[]
        calls.push({ method, args })
        try {
          return { ok: true, value: encodeIpc(await answer(method, args)) }
        } catch (e) {
          return { ok: false, error: (e as Error).message }
        }
      }
    }
  })
  S = await renderer('state/store.ts')
  D = await renderer('components/editing/dialogs.tsx')
  ;({ refreshPage, toggleSort } = await renderer<{ refreshPage: typeof refreshPage; toggleSort: typeof toggleSort }>('state/queryActions.ts'))
  ;({ reopenClosedTabs, duplicateTab } = await renderer<{ reopenClosedTabs: typeof reopenClosedTabs; duplicateTab: typeof duplicateTab }>('state/tabs.ts'))
  ;({ useCellEdit } = await renderer<{ useCellEdit: typeof useCellEdit }>('components/views/cellEdit.tsx'))
  ;({ useKeepInit } = await renderer<{ useKeepInit: typeof useKeepInit }>('state/keepInit.ts'))
  ;({ ModalHost } = await renderer<{ ModalHost: typeof ModalHost }>('components/Modal.tsx'))
  ;({ QueryTab } = await renderer<{ QueryTab: typeof QueryTab }>('components/QueryTab.tsx'))
  ;({ FindBar } = await renderer<{ FindBar: typeof FindBar }>('components/views/FindBar.tsx'))
  undo = await renderer('components/editing/undo.tsx')
  h = (await import('react')).createElement
  html = (await import('react-dom/server')).renderToStaticMarkup
}, 120_000)

const oid = (n: number): ObjectId => new ObjectId(n.toString(16).padStart(24, '0'))
const [ada, bob, neu] = [{ _id: oid(1), name: 'Ada' }, { _id: oid(2), name: 'Bob' }, { _id: oid(3), name: 'New' }]
const tabOf = (id: string): Tab => S.useStore.getState().tabs.find((t) => t.id === id)!
const newTab = (docs: Doc[], p: object = {}): string => {
  const id = S.openCollectionTab('c1', 'shop', 'users', false)
  S.patchTab(id, { docs, applied: { filter: {}, skip: 0, limit: 0 }, page: 0, loading: false, ...p })
  return id
}
const dialogs = (): ReactElement<Record<string, unknown>>[] => ModalHost().props.children.map((d) => d.props.children)
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 5))
const saves = (): [string, SaveDocumentRequest][] => calls.filter((c) => c.method === 'saveDocument').map((c) => [String(c.args[3]), c.args[4] as SaveDocumentRequest])
const saved = (doc: Doc): object => ({ state: 'saved', doc, issues: [], undo: { recorded: 0 } })

beforeEach(() => {
  calls.length = 0
  answer = () => null
  for (const d of dialogs()) ((d.props.close ?? d.props.onDone) as (v: null) => void)(null)
  S.useStore.setState({
    toasts: [],
    tabs: [],
    closedTabs: [],
    connections: [{ ...newConnectionConfig(), id: 'k1', name: 'Local' }],
    live: { c1: { connId: 'c1', configId: 'k1', name: 'Local' } }
  })
})

describe('a value edited in its cell', () => {
  let id: string
  let view: Mounted<CellEditing>
  /** A view that shows `name` of every document of the page. */
  const open = (docs: Doc[]): void => {
    id = newTab(docs)
    view = mount(() => useCellEdit(tabOf(id), (row, path) => path in tabOf(id).docs![row]))
  }
  const page = async (docs: Doc[]): Promise<void> => {
    const rest = answer
    answer = (m, a) => (m === 'find' ? { docs, issues: {}, ms: 1 } : rest(m, a))
    await refreshPage(id)
    answer = rest
    view.update()
  }
  const type = (text: string): void => void (view.out.edit!.text = text)

  it('is written to the document it was opened on, with the old value from then', async () => {
    open([ada, bob])
    view.out.start(1, 'name', 'Bob', true)
    type('Robert')
    await page([neu, ada, { ...bob, name: 'Bobby' }])
    expect([view.out.row, view.out.edit?.text]).toEqual([2, 'Robert'])
    answer = (m) => (m === 'saveDocument' ? saved({ ...bob, name: 'Robert' }) : null)
    view.out.finish('Robert')
    await settle()
    expect(saves()).toMatchObject([[String(bob._id), { path: 'name', base: { v: 'Bob' }, next: { v: 'Robert' } }]])
    expect(tabOf(id).docs!.map((d) => d.name)).toEqual(['New', 'Ada', 'Robert'])
  })

  it('stays on the screen when the document left the page, and can still be saved', async () => {
    open([ada, bob])
    view.out.start(1, 'name', 'Bob', true)
    type('Robert')
    await page([neu, ada])
    expect(view.out.edit).toBeNull()
    expect(dialogs()).toHaveLength(1)
    const box = mountElement(dialogs()[0])
    expect(html(dialogs()[0])).toContain('Robert')
    answer = (m) => (m === 'saveDocument' ? { state: 'conflict', current: null, issues: [], changed: ['name'] } : null)
    press(box.out, 'Save to this document')
    await settle()
    expect(saves()[0][0]).toBe(String(bob._id))
    // Deleted: said, and the text can only be copied now.
    expect(textOf(elements(box.out).find((e) => e.props.role === 'alert'))).toContain('deleted')
    expect(button(box.out, 'Save to this document')).toBeUndefined()
    expect(button(box.out, 'Copy')).toBeDefined()
    expect(dialogs()).toHaveLength(1)
  })

  it('keeps the text when the document turns out to be deleted', async () => {
    open([ada, bob])
    view.out.start(1, 'name', 'Bob', true)
    answer = (m) => (m === 'saveDocument' ? { state: 'conflict', current: null, issues: [], changed: ['name'] } : null)
    view.out.finish('Robert')
    await settle()
    expect(dialogs()[0].props).toMatchObject({ typed: 'Robert', why: expect.stringContaining('deleted') })
  })

  it('keeps the text when saving fails, says why, and can save it later', async () => {
    const n = { _id: oid(1), qty: new Int32(5) }
    open([n])
    // Not a number: nothing is sent.
    view.out.start(0, 'qty', '5', false)
    view.out.finish('5o')
    await settle()
    expect(saves()).toEqual([])
    expect(dialogs()[0].props).toMatchObject({ typed: '5o', why: expect.stringMatching(/./) })
    const box = mountElement(dialogs()[0])
    const why = (): string => textOf(elements(box.out).find((e) => e.props.role === 'alert'))
    ;(elements(box.out).find((e) => e.type === 'textarea')!.props.onChange as (e: object) => void)({ target: { value: '50' } })
    // Refused by the server, then the connection is lost, then it works.
    for (const reason of ['Document failed validation', 'connection timed out']) {
      answer = (m) => {
        if (m === 'saveDocument') throw new Error(reason)
        return null
      }
      press(box.out, 'Save to this document')
      await settle()
      expect(why()).toContain(reason)
    }
    answer = (m) => (m === 'saveDocument' ? saved({ ...n, qty: new Int32(50) }) : null)
    press(box.out, 'Save to this document')
    await settle()
    expect(dialogs()).toHaveLength(0)
    expect(Number(tabOf(id).docs![0].qty)).toBe(50)
    // The dialog has said it all.
    expect(S.useStore.getState().toasts).toEqual([])
  })

  it('does not come back with the text when the user kept the other value', async () => {
    open([bob])
    view.out.start(0, 'name', 'Bob', true)
    answer = (m) => (m === 'saveDocument' ? { state: 'conflict', current: { ...bob, name: 'Bobby' }, issues: [], changed: ['name'] } : null)
    view.out.finish('Robert')
    await settle()
    ;(dialogs()[0].props.onDone as (v: boolean) => void)(false)
    await settle()
    expect(dialogs()).toHaveLength(0)
  })

  it('closes quietly when nothing was typed, and speaks up when the view goes away with typed text', async () => {
    open([ada, bob])
    view.out.start(1, 'name', 'Bob', true)
    await page([neu, ada])
    expect([view.out.edit, dialogs().length]).toEqual([null, 0])
    view.out.start(1, 'name', 'Ada', true)
    type('Adele')
    view.unmount()
    expect(dialogs()[0].props).toMatchObject({ typed: 'Adele' })
  })

  it('in the large text box it belongs to its document too', async () => {
    const long = { _id: oid(2), name: 'two\nlines' }
    open([ada, long])
    view.out.start(1, 'name', 'two\nlines', true)
    expect([view.out.edit!.box, dialogs().length]).toEqual([true, 1])
    await page([neu, ada])
    // The page has it no more; the box stays open and knows where to write.
    expect(dialogs()).toHaveLength(1)
    answer = (m) => (m === 'saveDocument' ? saved({ ...long, name: 'three\nlines' }) : null)
    ;(dialogs()[0].props.close as (v: string) => void)('three\nlines')
    await settle()
    expect(saves()).toMatchObject([[String(long._id), { base: { v: 'two\nlines' }, next: { v: 'three\nlines' } }]])
    expect(view.out.edit).toBeNull()
  })

  it('goes back from the text box to the cell with what was typed, and the box asks before it drops text', async () => {
    open([ada, bob])
    view.out.start(1, 'name', 'Bob', true)
    type('Rob')
    view.out.expand()
    const dirty = (): unknown => elements(box.out)[0].props.dirty
    const box = mountElement(dialogs()[0])
    expect(dirty()).toBe(true)
    ;(elements(box.out).find((e) => e.type === 'textarea')!.props.onChange as (e: object) => void)({ target: { value: 'Bob' } })
    expect(dirty()).toBe(false)
    ;(dialogs()[0].props.close as (v: null) => void)(null)
    await settle()
    expect(view.out.edit).toMatchObject({ box: false, text: 'Rob' })
  })

  it('asks again when the value changes once more during the question', async () => {
    const id2 = newTab([bob])
    const states = ['Bobby', 'Bert']
    answer = (m) => (m === 'saveDocument' ? (states.length ? { state: 'conflict', current: { ...bob, name: states.shift() }, issues: [], changed: ['name'] } : saved({ ...bob, name: 'Robert' })) : null)
    const done = D.saveInPlace(id2, { doc: bob }, 'name', 'Robert')
    for (const shown of ['Bobby', 'Bert']) {
      await settle()
      expect(html(dialogs()[0])).toContain(shown)
      ;(dialogs()[0].props.onDone as (v: boolean) => void)(true)
    }
    expect(await done).toBe('saved')
    expect(saves().map(([, r]) => r.base.v)).toEqual(['Bob', 'Bobby', 'Bert'])
  })
})

describe('Edit Document after somebody else changed it', () => {
  it('names what would be lost and offers to overwrite the whole document', async () => {
    const doc = { _id: oid(1), name: 'Ada', price: new Int32(1) }
    const now = { _id: oid(1), name: 'Ada', price: new Int32(99), paid: true }
    const id = newTab([doc])
    const conflict = { state: 'conflict', current: now, issues: [], version: 'v2', changed: ['price', 'paid'] }
    answer = (m, a) => {
      if (m === 'openDocument') return { doc, issues: [], version: 'v1' }
      if (m !== 'saveDocument') return null
      const r = a[4] as SaveDocumentRequest
      return r.version === 'v2' ? saved(r.next.v as Doc) : r.force ? { ...conflict, lost: ['price'] } : conflict
    }
    await D.editDocumentDialog(tabOf(id), 0)
    const box = mountElement(dialogs()[0])
    const editor = elements(box.out).find((e) => e.props.label === 'Document')!
    ;(editor.props.onChange as (t: string) => void)((editor.props.value as string).replace(/price: [^\n]*1\)?/, 'price: 5'))
    press(box.out, 'Update')
    await settle()
    expect(button(box.out, 'Overwrite the whole document')).toBeUndefined()
    press(box.out, 'Save my changes too')
    await settle()
    const text = textOf(elements(box.out).find((e) => e.props.role === 'alert'))
    expect(text).toContain('Both of you changed price')
    expect(text).toContain('(price, paid)')
    press(box.out, 'Overwrite the whole document')
    await settle()
    expect(saves().map(([, r]) => [r.version, !!r.force])).toEqual([['v1', false], ['v1', true], ['v2', false]])
    expect(saves()[2][1]).toMatchObject({ base: { v: { paid: true } }, next: { v: { name: 'Ada' } } })
    expect(Number((saves()[2][1].next.v as Doc).price)).toBe(5)
    expect((saves()[2][1].next.v as Doc).paid).toBeUndefined()
    expect(dialogs()).toHaveLength(0)
  })
})

describe('dialogs', () => {
  it('Insert leaves only what is not added yet in the text', async () => {
    const id = newTab([])
    answer = (m) => {
      if (m === 'insertDocuments') throw new Error('2 of 4 documents were added. Document 3 was refused, and the ones after it were not tried: E11000')
      return m === 'find' ? { docs: [], issues: {}, ms: 1 } : null
    }
    D.insertDocumentDialog(tabOf(id), '[{k: 1}, {k: 2}, {k: 3}, {k: 4}]')
    const box = mountElement(dialogs()[0])
    press(box.out, 'Add Document')
    await settle()
    const editor = elements(box.out).find((e) => e.props.label === 'New document')!
    expect((editor.props.value as string).replace(/\s/g, '')).toBe('[{k:3},{k:4}]')
    // The editor reports the new text itself; the message has to survive that.
    ;(editor.props.onChange as (t: string) => void)(editor.props.value as string)
    expect(elements(box.out).map((e) => (String(e.props.className).startsWith('notice error') ? textOf(e) : '')).join('')).toContain('The text now has only the 2 documents not added yet.')
    expect(calls.some((c) => c.method === 'find')).toBe(true)
  })

  it('Edit Value converts when the type was chosen first, in the byte order that is shown', () => {
    const old = new Binary(Uint8Array.from({ length: 16 }, (_, i) => i + 1), 3)
    expect(convertValue(old, 'string', 'java')).toBe(editText(old, 'java'))
    const id = newTab([{ _id: oid(1), n: new Int32(42) }])
    D.editValueDialog(tabOf(id), 0, 'n')
    const box = mountElement(dialogs()[0])
    const field = (): { type: string; text: string } => elements(box.out).find((e) => e.props.onSubmit && 'text' in e.props)!.props as never
    ;(elements(box.out).find((e) => Array.isArray(e.props.children) === false && 'value' in e.props && e.props.value === 'int')!.props.onChange as (t: string) => void)('string')
    expect(field()).toMatchObject({ type: 'string', text: '' })
    press(box.out, 'Only change type (Convert)')
    expect(field()).toMatchObject({ type: 'string', text: '42' })
  })

  it('refuses a field operation on a column whose name has a dot, for every way to it', () => {
    const id = newTab([{ _id: oid(1), a: { b: 1 } }, { _id: oid(2), 'a.b': 1, a: { b: 2 } }])
    for (const kind of ['rename', 'remove']) D.fieldOpDialog(tabOf(id), kind, 'a.b')
    expect(dialogs()).toHaveLength(0)
    expect(S.useStore.getState().toasts[0].text).toContain('name contains a dot')
    // From a cell of the first document it opens; the wider scopes are checked when it runs.
    D.fieldOpDialog(tabOf(id), 'remove', 'a.b', 0)
    const box = mountElement(dialogs()[0])
    const scope = elements(box.out).find((e) => 'hasDoc' in e.props)!
    ;(scope.props.onChange as (k: string) => void)('all')
    press(box.out, 'Remove Field')
    expect(calls).toEqual([])
    expect(dialogs()).toHaveLength(1)
  })

  it('the Undo question says how many changed and how many cannot be checked', async () => {
    const id = newTab([ada])
    const issue = (unchecked?: boolean): object => ({ id: 1, coll: 'shop.users', docId: 1, reason: 'x', ...(unchecked ? { unchecked } : {}) })
    answer = (m) =>
      m === 'changesRestorePlan'
        ? { records: 9, documents: 9, actions: { replace: 9, reinsert: 0, remove: 0 }, conflicts: [issue(), issue(), issue(true)], skipped: [] }
        : m === 'changesRestore'
          ? { restored: 8, conflicts: [issue()], failed: [], skipped: [], batchIds: [] }
          : m === 'find'
            ? { docs: [], issues: {}, ms: 1 }
            : null
    undo.doneToast(tabOf(id), '9 documents modified', { batchId: 'b', recorded: 9 })
    S.useStore.getState().toasts[0].action!.onClick()
    await settle()
    const text = html(dialogs()[0]).replace(/<[^>]*>/g, '')
    expect(text).toContain('9 documents of Local · shop.users')
    expect(text).toContain('2 documents were changed again or deleted since')
    expect(text).toContain('1 document cannot be checked')
    ;(dialogs()[0].props.onDone as (v: boolean) => void)(true)
    await settle()
    expect(S.useStore.getState().toasts.map((t) => t.text).join(' ')).toContain('Not undone for 1 document')
  })
})

describe('restoring over newer changes', () => {
  it('asks again with the new numbers when more changed during the question', async () => {
    const id = newTab([ada])
    const issue = { id: 1, coll: 'shop.users', docId: 1, reason: 'x' }
    const plan = (n: number): object => ({ records: 9, documents: 9, actions: { replace: 9, reinsert: 0, remove: 0 }, conflicts: Array(n).fill(issue), skipped: [], state: `s${n}` })
    const result = { restored: 0, conflicts: [], failed: [], skipped: [], batchIds: [] }
    answer = (m, a) => {
      if (m === 'changesRestorePlan') return plan(1)
      if (m === 'changesRestore') return a[3] === 's3' ? { ...result, restored: 9 } : { ...result, changed: plan(3) }
      return m === 'find' ? { docs: [], issues: {}, ms: 1 } : null
    }
    undo.doneToast(tabOf(id), '9 documents modified', { batchId: 'b', recorded: 9 })
    S.useStore.getState().toasts[0].action!.onClick()
    const shown = (): string => html(dialogs()[0]).replace(/<[^>]*>/g, '')
    await settle()
    expect(shown()).toContain('1 document was changed again')
    expect(shown()).not.toContain('while this question was open')
    ;(dialogs()[0].props.onDone as (v: boolean) => void)(true)
    await settle()
    expect(shown()).toContain('3 documents were changed again')
    expect(shown()).toContain('while this question was open')
    ;(dialogs()[0].props.onDone as (v: boolean) => void)(true)
    await settle()
    expect(dialogs()).toHaveLength(0)
    expect(calls.filter((c) => c.method === 'changesRestore').map((c) => c.args.slice(2))).toEqual([[true, 's1'], [true, 's3']])
    expect(S.useStore.getState().toasts.at(-1)!.text).toBe('Undone: 9 documents restored')
  })
})

describe('messages', () => {
  it('with an action are never put together; others are counted', () => {
    const undone: string[] = []
    for (const n of ['first', 'second']) S.toast('Field qty updated', 'success', { label: 'Undo', onClick: () => undone.push(n) })
    S.toast('Field qty updated', 'success')
    S.toast('Field qty updated', 'success')
    const { toasts } = S.useStore.getState()
    expect(toasts.map((t) => t.times)).toEqual([1, 1, 2])
    toasts.forEach((t) => t.action?.onClick())
    expect(undone).toEqual(['first', 'second'])
  })
})

describe('fields named like a built-in', () => {
  it('sort, have a width and are not shown as sorted', () => {
    const id = newTab([{ _id: 1, a: 1, constructor: 'x' }], { applied: { filter: {}, sort: { a: 1 }, skip: 0, limit: 0 }, view: 'table', layout: { widths: { a: 200 } } })
    const out = html(h(QueryTab, { tab: tabOf(id) }))
    expect(/<th[^>]*title="constructor"[^>]*>/.exec(out)?.[0]).toContain('aria-sort="none"')
    expect(out).not.toMatch(/style="[^"]*(NaN|function|native)/)
    toggleSort(id, 'constructor', false)
    expect(tabOf(id).sortText).toContain('constructor')
  })
})

describe('closed and copied tabs', () => {
  it('a locked tab comes back locked, an open one open', async () => {
    const [locked, free] = [newTab([]), newTab([])]
    S.patchTab(locked, { readOnly: true, coll: 'locked' })
    S.closeTabs([locked, free])
    answer = (m) => (m === 'find' ? { docs: [], issues: {}, ms: 1 } : null)
    await reopenClosedTabs()
    expect(S.useStore.getState().tabs.map((t) => [t.coll, t.readOnly])).toEqual([['locked', true], ['users', false]])
  })

  it('tabs closed while the connection opens stay on the list', async () => {
    const other = newTab([])
    S.patchTab(other, { coll: 'other' })
    const id = newTab([])
    S.closeTabs([id])
    S.useStore.setState({ live: {} })
    answer = (m) => {
      if (m !== 'connect') return null
      S.useStore.setState({ live: { c1: { connId: 'c1', configId: 'k1', name: 'Local' } } })
      S.closeTabs([other])
      return { connId: 'c2', serverVersion: '8', topology: 'x' }
    }
    await reopenClosedTabs()
    expect(S.useStore.getState().tabs.map((t) => t.coll)).toEqual(['users'])
    expect(S.useStore.getState().closedTabs.map((b) => b.tabs.map((t) => t.tab.coll))).toEqual([['other']])
  })

  it('a tool keeps what was typed right before it was closed or duplicated', () => {
    const id = S.openToolTab({ kind: 'sql', connId: 'c1', db: 'shop', coll: 'users', title: 'SQL', icon: 'sql' })
    let sql = 'SELECT 1'
    const view = mount(() => useKeepInit(id, { sql }))
    duplicateTab(tabOf(id))
    expect(S.useStore.getState().tabs.map((t) => t.init)).toEqual([{ sql }, { sql }])
    sql = 'SELECT 2'
    view.update()
    S.closeTabs([id])
    view.unmount()
    expect(S.useStore.getState().closedTabs[0].tabs[0].tab.init).toEqual({ sql: 'SELECT 2' })
  })
})

describe('find in results', () => {
  it('searches when the typing stops, or at once with Enter', () => {
    vi.useFakeTimers()
    try {
      const found: { text: string; at: number }[] = []
      let find = { text: '', at: 0 }
      const bar = mount((): ReactNode => FindBar({ find, count: 3, onClose: () => {}, onChange: (f: typeof find) => (found.push(f), (find = f)) }))
      const type = (value: string): void => (elements(bar.out).find((e) => e.type === 'input')!.props.onChange as (e: object) => void)({ target: { value } })
      const key = (k: string): void => (elements(bar.out)[0].props.onKeyDown as (e: object) => void)({ key: k, nativeEvent: { key: k }, preventDefault: () => {}, stopPropagation: () => {} })
      type('a')
      type('ab')
      vi.advanceTimersByTime(100)
      expect(found).toEqual([])
      vi.advanceTimersByTime(100)
      expect(found).toEqual([{ text: 'ab', at: 0 }])
      bar.update()
      type('abc')
      key('Enter')
      expect(found.at(-1)).toEqual({ text: 'abc', at: 0 })
      bar.update()
      key('Enter')
      expect(found.at(-1)).toEqual({ text: 'abc', at: 1 })
      vi.advanceTimersByTime(500)
      expect(found).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })
})
