import { readFileSync } from 'fs'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { ObjectId } from 'bson'
import { newConnectionConfig } from '@shared/connection'
import { analyzeSchema } from '@shared/schema'

/**
 * Renders the views that show values, once per state: on a connection with the sensitive-data mode a value is not in the
 * output until "Show values", on another connection nothing changes. Effects do not run here (see platformRender.test.ts),
 * so what a view would load is put into its state by name. A wrong name or a view that no longer shows the value fails,
 * because the value has to be there once it is shown.
 */

let fill: unknown[] = []
vi.mock('react', async (original) => {
  const React = (await original()) as { useState: (init: unknown) => unknown; default: object }
  const useState = (init: unknown): unknown => {
    const next = fill.shift()
    return React.useState(next === undefined ? init : next)
  }
  return { ...React, useState, default: { ...React.default, useState } }
})

// Without a layout no row would be drawn: here all are.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (o: { count: number }) => ({ getVirtualItems: () => Array.from({ length: o.count }, (_, index) => ({ index, key: index, start: index * 20, end: index * 20 + 20, size: 20 })), getTotalSize: () => o.count * 20, measure: () => {}, measureElement: () => {}, scrollToIndex: () => {} })
}))

// The editor draws its text in an effect: here it is in the output, so a text handed to it counts as shown.
vi.mock('../src/renderer/src/components/CodeEditor', async (original) => ({
  ...(await original<object>()),
  CodeEditor: (p: { value: string }) => p.value
}))

// Dialogs are drawn into the page by a portal: here the last one that was opened is kept, to be rendered on its own.
let dialog: ReactElement | null = null
vi.mock('../src/renderer/src/components/Modal', async (original) => ({
  ...(await original<object>()),
  openModal: (render: (close: () => void) => ReactElement) => ((dialog = render(() => {})), new Promise(() => {})),
  Modal: (p: { title: unknown; children: unknown }) => [p.title, p.children]
}))

const renderer = <T>(path: string): Promise<T> => import(/* @vite-ignore */ `../src/renderer/src/${path}`) as Promise<T>
type Loose = Record<string, unknown>
let html: (el: ReactElement) => string
let h: (c: unknown, p: object) => ReactElement
let store: Loose
let revealed: Loose

const SECRET = 'hunter2'
const at = new Date(0)
const id = new ObjectId('650000000000000000000001')
const person = { _id: id, name: SECRET }

beforeAll(async () => {
  const listeners = { addEventListener: () => {}, removeEventListener: () => {} }
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('document', { ...listeners, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, activeElement: null, body: null, hidden: false, documentElement: { dataset: {}, style: {} } })
  vi.stubGlobal('window', { ...listeners, innerWidth: 1400, innerHeight: 900, matchMedia: () => ({ matches: false, ...listeners }), bridge: { invoke: () => new Promise(() => {}), on: () => {}, platform: 'win32' }, localStorage: globalThis.localStorage })
  const React = await import('react')
  html = (await import('react-dom/server')).renderToStaticMarkup
  h = (c, p) => React.createElement(c as never, p)
  store = (await renderer<{ useStore: { getInitialState: () => Loose } }>('state/store')).useStore.getInitialState()
  revealed = (await renderer<{ useRevealed: { getInitialState: () => Loose } }>('components/sensitive/Sensitive')).useRevealed.getInitialState()
  const live = (connId: string, configId: string): object => ({ connId, configId, name: configId, serverVersion: '8.0.0', topology: 'Standalone', databases: [{ name: 'shop' }] })
  Object.assign(store, {
    live: { private: live('private', 'c1'), open: live('open', 'c2') },
    connections: [{ ...newConnectionConfig(), id: 'c1', name: 'c1', sensitive: true }, { ...newConnectionConfig(), id: 'c2', name: 'c2' }]
  })
})

/** Values for the `useState` calls of a component, in the order of its source. */
function states(path: string, component: string, values: Loose): unknown[] {
  const text = readFileSync(`src/renderer/src/components/${path}.tsx`, 'utf8')
  const body = text.slice(text.indexOf(`function ${component}(`))
  const names = [...body.matchAll(/const \[(\w+)(?:, \w+)?\] = useState/g)].map((m) => m[1])
  for (const n of Object.keys(values)) expect(names, `state of ${component}`).toContain(n)
  return names.map((n) => values[n])
}

interface Dialog {
  path: string
  open: (module: Record<string, (...args: never[]) => unknown>, connId: string) => unknown
  /** Component of the dialog whose state is filled, and the state. */
  state?: [component: string, values: Loose]
  keeps?: string
}
interface Case {
  path: string
  component: string
  /** Props for a connection; `t` is the tab whose values can be shown. */
  props: (connId: string) => object
  state?: (connId: string) => Loose
  /** What must stay readable while the values are hidden. */
  keeps?: string
}
const toolTab = (connId: string): object => ({ id: 't', kind: 'x', connId, db: 'shop', coll: 'people' })
const tab = (connId: string): object => ({ tab: toolTab(connId) })
const noop = (): void => {}
const queryTab = (connId: string, view: string): object => ({
  kind: 'query', id: 't', connId, db: 'shop', coll: 'people', isView: true, queryText: '', projectionText: '', sortText: '', skipText: '', limitText: '', collationText: '', hintText: '', pageSize: 50, page: 0,
  docs: [person], hasMore: false, loading: false, view, tablePath: [], readOnly: true, vqbOpen: false, vqb: { match: 'and', conditions: [], projection: [], sort: [] }, selection: [], rev: 0
})
const summary = (connId: string): object => ({
  jobId: 'j', state: 'done', request: { source: { connId: 'open', db: 'shop', coll: 'people' }, target: { connId, db: 'shop', coll: 'copy' }, options: {}, match: [] }, startedAt: at, ms: 1, sourceCount: 1, targetCount: 1, onlySource: 0, onlyTarget: 0, different: 1,
  identical: 0, unpaired: 0, identicalCap: 1, sampled: false, stale: false, settled: {}, outsideFilter: {}, idOnly: 0, orderOnly: 0, changedFields: [], sameCollection: false
})
const record = { id: 1, at, batchId: 'b', db: 'shop', coll: 'people', op: 'update', source: 'query', docId: SECRET, hasBefore: true, hasAfter: true, size: 1 }
const run = { id: 'r', taskId: 'k', trigger: 'manual', status: 'error', startedAt: at, endedAt: at, summary: 'Failed', log: [`Refused: { name: "${SECRET}" }`] }
const find = { kind: 'find', query: `{ name: "${SECRET}" }`, projection: '', sort: '', skip: '', limit: '' }

const partialIndex = { name: 'by_name', key: { name: 1 }, type: 'regular', partialFilterExpression: { name: SECRET } }
const searchIndex = { name: 'default', type: 'search', status: 'READY', queryable: true, definition: { mappings: { dynamic: false }, analyzers: [{ name: SECRET }] } }
const storedFunction = { name: 'greet', code: `function () { return "${SECRET}" }`, isFunction: true }
const task = (connId: string): object => ({ id: 'k', name: 'Nightly', kind: 'script', request: { configId: 'c', db: 'shop', code: `print("${SECRET}")` }, schedule: { kind: 'none' }, enabled: true, catchUp: 'skip', notify: {}, configIds: [connId === 'private' ? 'c1' : 'c2'], running: null })
const viewStages = [{ id: 's1', op: '$match', body: `{ name: "${SECRET}" }`, enabled: true, stored: true }]
const viewTab = (connId: string): object => ({ tab: { ...toolTab(connId), init: { view: 'adults' } } })

const CASES: Record<string, Case> = {
  'validator on the server': {
    path: 'server/ValidationView', component: 'ValidationView', keeps: 'strict', props: tab,
    state: () => ({ saved: { validator: { name: SECRET }, level: 'strict', action: 'error' }, text: `{ name: "${SECRET}" }`, stored: true })
  },
  'pipeline of a view': { path: 'aggregation/AggregationView', component: 'AggregationView', keeps: 'name', props: viewTab, state: () => ({ viewDef: { viewOn: 'people', key: null }, stages: viewStages, selectedId: 's1' }) },
  'pipeline of a view as text': {
    path: 'aggregation/AggregationView', component: 'AggregationView', keeps: 'adults', props: viewTab,
    state: () => ({ viewDef: { viewOn: 'people', key: null }, stages: viewStages, selectedId: 's1', textMode: true, textSrc: `[{ $match: { name: "${SECRET}" } }]` })
  },
  'partial indexes': { path: 'indexes/IndexManagerView', component: 'IndexManagerView', keeps: 'by_name', props: tab, state: () => ({ list: [partialIndex], count: 1 }) },
  'search indexes': { path: 'objects/SearchIndexesView', component: 'SearchIndexesView', keeps: 'default', props: tab, state: () => ({ list: { supported: true, indexes: [searchIndex] }, open: 'default' }) },
  'change of a search index': { path: 'objects/SearchIndexesView', component: 'DefinitionEditor', props: (connId) => ({ connId, scope: 't', db: 'shop', coll: 'people', existing: ['default'], edit: searchIndex, close: noop }) },
  'stored functions': { path: 'objects/FunctionsView', component: 'FunctionsView', keeps: 'greet', props: tab, state: () => ({ list: [storedFunction], open: 'greet' }) },
  'change of a stored function': { path: 'objects/FunctionsView', component: 'FunctionBody', props: (connId) => ({ connId, scope: 't', db: 'shop', edit: storedFunction, close: noop }) },
  'script of a task': { path: 'tasks/TasksView', component: 'TasksView', keeps: 'Nightly', props: tab, state: (connId) => ({ tasks: [task(connId)], selectedId: 'k', runs: [] }) },
  'pipeline and map-reduce results': {
    path: 'aggregation/AggResults', component: 'DocsView', keeps: 'name',
    props: (connId) => ({ scope: 't', tab: queryTab(connId, 'table') })
  },
  'query results: table': { path: 'QueryTab', component: 'QueryTab', keeps: 'name', props: (connId) => ({ tab: queryTab(connId, 'table') }) },
  'query results: list': { path: 'QueryTab', component: 'QueryTab', keeps: 'name', props: (connId) => ({ tab: queryTab(connId, 'list') }) },
  'query results: JSON': { path: 'QueryTab', component: 'QueryTab', keeps: 'name', props: (connId) => ({ tab: queryTab(connId, 'json') }) },
  'message of a failed query': { path: 'query/RunNotice', component: 'RunNotice', props: (connId) => ({ tab: { ...queryTab(connId, 'table'), docs: null, error: { part: 'run', message: `Refused { name: "${SECRET}" }` } } }) },
  schema: {
    path: 'schema/SchemaView', component: 'SchemaView', keeps: 'name', props: tab,
    state: () => ({ result: { report: analyzeSchema([person, person]), total: 2, ms: 1, source: 'all', stopped: false }, selected: 'name' })
  },
  'database search': {
    path: 'search/SearchView', component: 'SearchView', keeps: 'Search', props: tab,
    state: () => ({ run: { id: null, req: { text: SECRET.slice(0, 3), type: 'auto', match: 'contains' }, state: 'done', done: 1, total: 1, current: [], started: 0, results: [{ db: 'shop', coll: 'people', hits: [{ _id: id, matches: [{ path: 'name', value: SECRET, text: SECRET }] }], truncated: false, paths: 1, ms: 1 }] } })
  },
  'change history': {
    path: 'changes/CollectionHistoryView', component: 'CollectionHistoryView', props: tab,
    state: () => ({
      batches: [{ batchId: 'b', at, last: at, db: 'shop', coll: 'people', source: 'query', connName: 'c', ops: { update: 1 }, count: 1, bytes: 1 }], records: new Map([['b', [record]]]), expanded: new Set(['b']), current: { kind: 'record', id: 1, batchId: 'b' },
      detail: { record, before: person, after: person, current: person, changed: [], since: [], revert: [] }
    })
  },
  GridFS: {
    path: 'gridfs/GridFsView', component: 'GridFsView', props: tab,
    state: () => ({ buckets: [{ name: 'people', files: 1, bytes: 1 }], result: { files: [{ _id: id, filename: SECRET, length: 1, chunkSize: 1, uploadDate: at }], total: 1 } })
  },
  'masking and restructure previews': { path: 'masking/common', component: 'PairsPreview', props: (connId) => ({ connId, scope: 't', pairs: [{ before: person, after: {} }], loading: false, error: null, empty: '' }) },
  'job line of masking': { path: 'masking/common', component: 'JobStrip', keeps: 'E11000', props: (connId) => ({ connId, scope: 't', job: { jobId: 'j', title: 'T', done: 0, state: 'error', error: `E11000 dup key: { name: "${SECRET}" }` }, onCancel: noop, onDismiss: noop }) },
  migration: {
    path: 'migration/ToSqlPanel', component: 'ToSqlPanel', keeps: 'people',
    props: (connId) => ({ tab: toolTab(connId), sqlConn: null, hidden: false, onFinished: noop }),
    state: () => ({ colls: ['people'], checked: ['people'], selected: 'people', maps: { people: { coll: 'people', include: true, table: 'people', sampled: 1, fields: [] } }, pane: 'data', preview: { loading: false, value: { dialect: 'postgres', tables: [{ name: 'people', coll: 'people', columns: [] }], ddl: '', rows: [{ table: 'people', columns: ['name'], rows: [[SECRET]] }], autoTypes: {}, warnings: [] } } })
  },
  'validation test': { path: 'server/ValidationView', component: 'ValidationView', props: tab, state: () => ({ saved: { validator: null, level: 'strict', action: 'error' }, test: { error: `Refused { name: "${SECRET}" }` } }) },
  'current operations': {
    path: 'profiler/CurrentOps', component: 'CurrentOps', keeps: 'shop.people', props: (connId) => ({ connId, scope: 't', topology: 'Standalone', active: true }),
    state: () => { const op = { opid: 1, op: 'query', ns: 'shop.people', command: { find: 'people', filter: { name: SECRET } } }; return { ops: [op], selKey: '1', lastSel: op } }
  },
  profiler: {
    path: 'profiler/ProfilerPanel', component: 'ProfilerPanel', keeps: 'shop.people', props: (connId) => ({ connId, scope: 't', db: 'shop', topology: 'Standalone', active: true }),
    state: () => { const e = { op: 'query', ns: 'shop.people', ts: at, millis: 1, command: { find: 'people', filter: { name: SECRET } } }; return { entries: [e], selected: e, status: { level: 1, slowms: 100, sampleRate: 1, filter: { ns: SECRET } } } }
  },
  'custom data of users': { path: 'users/UsersView', component: 'UsersView', keeps: 'ada', props: tab, state: () => ({ users: [{ user: 'ada', db: 'shop', roles: [], customData: { name: SECRET } }] }) },
  'task runs': {
    path: 'tasks/TasksView', component: 'TasksView', keeps: 'Refused', props: tab,
    state: (connId) => ({ tasks: [{ id: 'k', name: 'Nightly', kind: 'script', request: { configId: 'c', db: 'shop', code: '1' }, schedule: { kind: 'none' }, enabled: true, notify: {}, retry: {}, chain: {}, configIds: [connId === 'private' ? 'c1' : 'c2'], lastRun: run, running: null }], selectedId: 'k', runs: [run], openRun: 'r' })
  },
  'comparison lists': {
    path: 'compare/Results', component: 'Results', keeps: 'Different', props: (connId) => ({ scope: 't', summary: summary(connId), onChanged: noop, onSync: noop }),
    state: () => ({ entries: { view: 'different', matched: 1, list: [{ category: 'different', index: 0, key: [{ v: SECRET }], paths: ['name'], total: 1 }] } })
  },
  'query library': {
    path: 'history/QueryManagerView', component: 'QueryManagerView', keeps: 'name', props: tab,
    state: (connId) => ({ history: [{ id: 'q', at, configId: connId === 'private' ? 'c1' : 'c2', db: 'shop', coll: 'people', payload: find }] })
  }
}

const DIALOGS: Record<string, Dialog> = {
  'one document': { path: 'editing/dialogs', open: (m, connId) => m.viewDocumentDialog(queryTab(connId, 'table') as never, 0 as never) },
  'documents that refer to this one': { path: 'references/references', open: (m, connId) => m.findReferrersDialog(queryTab(connId, 'table') as never, SECRET as never) },
  'custom data of a user': { path: 'users/UserDialog', keeps: 'ada', open: (m, connId) => m.userDialog({ connId, db: 'shop', dbs: ['shop'], customRoles: [], isSelf: false, user: { user: 'ada', db: 'shop', roles: [], customData: { name: SECRET } } } as never) },
  'copy of a result': { path: 'copy/CopyResultDialog', open: (m, connId) => m.openCopyResultDialog({ kind: 'find', connId, db: 'shop', coll: 'people', filter: { name: SECRET } } as never) },
  'export of a result': { path: 'transfer/TransferDialogs', open: (m, connId) => m.openExportResult({ connId, db: 'shop', title: 'Result', coll: 'people', query: { filter: { name: SECRET } } } as never) },
  'change of a partial index': { path: 'indexes/CreateIndexDialog', keeps: 'createIndex', open: (m, connId) => m.openCreateIndexDialog({ connId, db: 'shop', coll: 'people', existing: [], docCount: 1, edit: partialIndex } as never) },
  'job of a task': {
    path: 'tasks/SaveTaskDialog', keeps: 'Nightly', state: ['TaskForm', { showRequest: true }],
    open: (m, connId) => m.openEditTaskDialog({ ...task(connId), kind: 'mask', request: { source: { db: 'shop', coll: 'people' }, rules: [{ path: 'name', kind: 'constant', value: SECRET }], target: { kind: 'inPlace' } } } as never)
  }
}

describe('sensitive data: dialogs', () => {
  for (const [name, d] of Object.entries(DIALOGS))
    it(name, async () => {
      const module = await renderer<Parameters<Dialog['open']>[0]>(`components/${d.path}`)
      const show = async (connId: string): Promise<string> => {
        dialog = null
        fill = []
        void d.open(module, connId)
        await vi.waitFor(() => expect(dialog).not.toBeNull())
        if (d.state) fill = states(d.path, ...d.state)
        return html(dialog!)
      }
      revealed.t = false
      const hidden = await show('private')
      expect(hidden).toMatch(/Show values|•••/)
      expect(hidden).not.toContain(SECRET)
      if (d.keeps) expect(hidden).toContain(d.keeps)
      const normal = await show('open')
      expect(normal).toContain(SECRET)
      expect(normal).not.toMatch(/sensitive-(bar|cover)|•••/)
    })
})

describe('sensitive data: views', () => {
  for (const [name, c] of Object.entries(CASES))
    it(name, async () => {
      const View = (await renderer<Loose>(`components/${c.path}`))[c.component]
      const show = (connId: string, t: boolean): string => {
        revealed.t = t
        fill = c.state ? states(c.path, c.component, c.state(connId)) : []
        return html(h(View, c.props(connId)))
      }
      const hidden = show('private', false)
      expect(hidden).not.toContain(SECRET)
      if (c.keeps) expect(hidden).toContain(c.keeps)
      expect(show('private', true)).toContain(SECRET)
      const normal = show('open', false)
      expect(normal).toContain(SECRET)
      expect(normal).not.toMatch(/sensitive-(bar|cover)|•••/)
    })

  it('text typed here stays readable, also where a definition from the server would be covered', async () => {
    revealed.t = false
    const typed = `{ name: "${SECRET}" }`
    const show = async (path: string, component: string, props: object, state: Loose): Promise<string> => {
      const View = (await renderer<Loose>(`components/${path}`))[component]
      fill = states(path, component, state)
      return html(h(View, props))
    }
    const ids = { connId: 'private', scope: 't', db: 'shop', coll: 'people', close: noop }
    const shown = [
      await show('server/ValidationView', 'ValidationView', tab('private'), { saved: { validator: null, level: 'strict', action: 'error' }, text: typed }),
      await show('aggregation/AggregationView', 'AggregationView', tab('private'), { stages: [{ ...viewStages[0], stored: undefined }], selectedId: 's1' }),
      await show('objects/SearchIndexesView', 'DefinitionEditor', { ...ids, existing: [] }, { text: typed }),
      await show('objects/FunctionsView', 'FunctionBody', ids, { code: typed })
    ]
    for (const s of shown) expect(s).toContain(SECRET)
  })

  it('background jobs: messages of the server without the values it quotes', async () => {
    const { JobsPanel } = await renderer<Loose>('components/transfer/JobsPanel')
    const { jobMeta } = await renderer<{ jobMeta: Map<string, object> }>('components/transfer/jobMeta')
    store.jobs = { j: { jobId: 'j', title: 'Import people', done: 0, state: 'error', error: `E11000 dup key: { name: "${SECRET}" }` } }
    const show = (connId?: string): string => {
      jobMeta.clear()
      if (connId) jobMeta.set('j', { kind: 'import', connId, db: 'shop' })
      return html(h(JobsPanel, {}))
    }
    expect(show('private')).toMatch(/E11000/)
    expect(show('private')).not.toContain(SECRET)
    expect(show()).not.toContain(SECRET) // it may be one of the sensitive connection
    expect(show('open')).toContain(SECRET)
    store.jobs = {}
  })
})

it('text and binary files say which connection they come from; the main process refuses an unknown one', async () => {
  const { api, setTextOrigin } = await renderer<{ api: Record<string, (...args: unknown[]) => Promise<unknown>>; setTextOrigin: (fn: () => object | undefined) => void }>('lib/api')
  const { decodeIpc } = await import('@shared/ipcCodec')
  const sent: unknown[] = []
  const { bridge } = (globalThis as unknown as { window: { bridge: { invoke: unknown } } }).window
  const before = bridge.invoke
  bridge.invoke = (_: string, args: string) => (sent.push(decodeIpc(args)), new Promise(() => {}))
  setTextOrigin(() => ({ connIds: ['private'] }))
  void api.writeBinaryFile('a.bin', 1)
  void api.writeTextFile('a.txt', 'x')
  void api.copyText('x')
  void api.copyText('name', 'app')
  setTextOrigin(() => undefined)
  void api.writeBinaryFile('a.bin', 1)
  bridge.invoke = before
  expect(sent).toEqual([['a.bin', 1, { connIds: ['private'] }], ['a.txt', 'x', { connIds: ['private'] }], ['x', { connIds: ['private'] }], ['name', 'app'], ['a.bin', 1]])
  // The three methods that let text or bytes out all ask the same question first (rule: tests/sensitive.test.ts).
  const main = readFileSync('src/main/api.ts', 'utf8')
  for (const m of ['copyText', 'writeTextFile', 'writeBinaryFile']) expect(main).toMatch(new RegExp(`\\b${m}: (async )?\\([^)]*origin\\) => \\{\\s*leaving\\(origin,`))
})
