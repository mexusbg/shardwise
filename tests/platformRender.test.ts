import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { newConnectionConfig } from '@shared/connection'
import type { AuthConfig, ConnectionConfig } from '@shared/connection'

/** Renders single forms to HTML without a browser (see navRender.test.ts). Effects do not run, so this is about markup only. */

const renderer = <T>(path: string): Promise<T> => import(/* @vite-ignore */ `../src/renderer/src/${path}`) as Promise<T>
let html: (el: ReactElement) => string
let h: (c: unknown, p: object) => ReactElement

beforeAll(async () => {
  const listeners = { addEventListener: () => {}, removeEventListener: () => {} }
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('document', { ...listeners, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, activeElement: null, body: null, hidden: false, documentElement: { dataset: {}, style: {} } })
  vi.stubGlobal('window', { ...listeners, innerWidth: 1400, innerHeight: 900, matchMedia: () => ({ matches: false, ...listeners }), bridge: { invoke: () => new Promise(() => {}), on: () => {}, platform: 'win32' }, localStorage: globalThis.localStorage })
  const React = await import('react')
  html = (await import('react-dom/server')).renderToStaticMarkup
  h = (c, p) => React.createElement(c as never, p)
})

describe('authentication tab', () => {
  let AuthTab: unknown
  beforeAll(async () => {
    AuthTab = (await renderer<{ AuthTab: unknown }>('components/connections/AuthTab')).AuthTab
  })
  const show = (auth: Partial<AuthConfig>, p: Partial<ConnectionConfig> = {}): string => {
    const c = newConnectionConfig()
    return html(h(AuthTab, { c: { ...c, ...p, auth: { ...c.auth, ...auth } }, patch: () => {} }))
  }

  it('asks only for what each login needs', () => {
    expect(show({ mechanism: 'none' })).not.toContain('Username<')
    const scram = show({ mechanism: 'SCRAM-SHA-256' })
    expect(scram).toMatch(/Username<.*Password<.*Authentication DB/s)
    const x509 = show({ mechanism: 'MONGODB-X509' })
    expect(x509).toContain('needs a client certificate')
    expect(x509).not.toContain('Authentication DB')
    expect(show({ mechanism: 'GSSAPI' })).toMatch(/Service name.*Service realm.*Service host.*Server name/s)
    expect(show({ mechanism: 'MONGODB-AWS' })).toContain('Secret access key')
    expect(show({ mechanism: 'MONGODB-AWS', awsProfile: 'dev' })).not.toContain('Secret access key')
    expect(show({ mechanism: 'PLAIN' })).toContain('LDAP sends your password readable')
    expect(show({ mechanism: 'PLAIN' }, { tls: { enabled: true } })).not.toContain('LDAP sends your password readable')
  })

  it('OIDC: names servers that are not trusted yet', () => {
    const hosts = [{ host: 'db.example.com', port: 1 }]
    expect(show({ mechanism: 'MONGODB-OIDC' }, { hosts })).toContain('db.example.com is not trusted yet')
    expect(show({ mechanism: 'MONGODB-OIDC', oidc: { allowedHosts: ['*.example.com'] } }, { hosts })).not.toContain('not trusted yet')
    const file = show({ mechanism: 'MONGODB-OIDC', oidc: { flow: 'tokenFile' } }, { hosts })
    expect(file).toContain('Token file')
    expect(file).not.toMatch(/Trusted servers|Username</)
    expect(show({ mechanism: 'MONGODB-OIDC', oidc: { flow: 'azure' } })).toMatch(/Client ID.*Audience/s)
  })

  it('a raw connection string: the login is shown, not edited', () => {
    const raw = show({}, { mode: 'uri', uri: 'mongodb://h/?authMechanism=MONGODB-OIDC' })
    expect(raw).toContain('Single sign-on (OIDC)')
    expect(raw).toContain('Redirect address')
    expect(raw).not.toContain('Mechanism<')
  })
})

describe('tasks', () => {
  const schedule = { kind: 'monthly', on: { type: 'day', day: 31 }, time: '09:00' }
  const script = { kind: 'script', request: { configId: 'z', db: 'shop', code: '// nightly\ndb.items.find()', language: 'javascript', timeoutMS: 0 } }

  it('describes every kind of job in one line', async () => {
    const { describe: line } = await renderer<{ describe: (j: unknown) => string }>('components/tasks/describeTask')
    expect(line(script)).toBe('shop · db.items.find()')
    expect(line({ kind: 'reschema', request: { db: 'a', coll: 'b', filter: { x: 1 }, ops: [{}] } })).toBe('a.b · 1 change · with filter')
  })

  it('import: shows what is in the file, asks for connections and an agreement', async () => {
    const { TaskImportForm } = await renderer<{ TaskImportForm: unknown }>('components/tasks/TaskImportDialog')
    const out = html(
      h(TaskImportForm, {
        path: 'x.json',
        onClose: () => {},
        preview: {
          tasks: [
            { name: 'S', job: script, schedule, deletes: null, connections: ['z'], sqlConnections: [] },
            { name: 'D', job: { kind: 'reschema', request: { db: 'a', coll: 'b', filter: {}, ops: [] } }, schedule: { kind: 'none' }, deletes: 'changes the fields', connections: ['z'], sqlConnections: [] }
          ],
          connections: [{ id: 'z', name: 'Production', match: null }],
          sqlConnections: [],
          problems: ['Task 3 has no name']
        }
      })
    )
    expect(out).toMatch(/Read the script/)
    expect(out).toMatch(/Production/)
    expect(out).toMatch(/Choose a connection for each name/)
    expect(out).toMatch(/“D” deletes or overwrites data on every run/)
    expect(out).toMatch(/Left out: Task 3 has no name/)
  })

  it('the tree reads again only what a run may have changed', async () => {
    const { staleInTree } = await renderer<{ staleInTree: (w: unknown, s: unknown) => unknown }>('components/tasks/treeRefresh')
    const { dbKey } = await renderer<{ dbKey: (a: string, b: string) => string }>('state/store')
    const live = { c1: { connId: 'c1', configId: 'A', databases: [{ name: 'x' }, { name: 'y' }] }, c2: { connId: 'c2', configId: 'B', databases: [] } }
    const collections = { [dbKey('c1', 'x')]: [], [dbKey('c1', 'y')]: [] }
    expect(staleInTree([{ configId: 'A', db: 'x' }], { live, collections })).toEqual([{ connId: 'c1', dbs: ['x'] }])
    expect(staleInTree([{ configId: 'A', db: null }], { live, collections })).toEqual([{ connId: 'c1', dbs: ['x', 'y'] }])
    expect(staleInTree([{ configId: 'A', db: 'new' }], { live, collections })).toEqual([{ connId: 'c1', dbs: [] }])
    expect(staleInTree([{ configId: 'C', db: 'x' }], { live, collections })).toEqual([])
  })
})

describe('sensitive data', () => {
  it('hides values until they are shown, and offers no copy or export', async () => {
    const { useStore } = await renderer<{ useStore: { getInitialState(): object } }>('state/store')
    const { SensitiveBar, SensitiveCover, tabOrigin } = await renderer<{ SensitiveBar: unknown; SensitiveCover: unknown; tabOrigin: (t: object) => unknown }>('components/sensitive/Sensitive')
    const { EntryView, ShellConnContext } = await renderer<{ EntryView: unknown; ShellConnContext: { Provider: unknown } }>('components/shell/ShellOutput')
    // Rendering to a string reads the initial state.
    Object.assign(useStore.getInitialState(), {
      live: { a: { connId: 'a', configId: 'c1', name: 'Private', serverVersion: '8', topology: '' }, b: { connId: 'b', configId: 'c2', name: 'Open', serverVersion: '8', topology: '' } },
      connections: [{ ...newConnectionConfig(), id: 'c1', sensitive: true }, { ...newConnectionConfig(), id: 'c2' }]
    })
    expect(html(h(SensitiveBar, { connId: 'a', scope: 't' }))).toContain('Values are hidden')
    expect(html(h(SensitiveBar, { connId: 'b', scope: 't' }))).toBe('')
    expect(html(h(SensitiveCover, { connId: 'a', scope: 't', children: 'hunter2' }))).not.toContain('hunter2')
    expect(html(h(SensitiveCover, { connId: 'b', scope: 't', children: 'hunter2' }))).toContain('hunter2')

    const entry = { kind: 'cmd', id: 1, code: 'db.people.find()', db: 'x', running: false, logs: [{ level: 'log', text: 'hunter2' }], result: { ok: true, ms: 1, valueKind: 'documents', value: [{ name: 'hunter2' }], logs: [], source: { db: 'x', coll: 'people', query: { filter: {} } } } }
    const shell = (sensitive: boolean): string => html(h(ShellConnContext.Provider, { value: { connId: 'a', sensitive, hidden: sensitive }, children: h(EntryView, { entry, elapsed: 0, onReconnect: () => {}, onRerun: () => {} }) }))
    expect(shell(true)).not.toContain('hunter2')
    expect(shell(true)).toContain('name')
    expect(shell(true)).not.toContain('Copy as shell JSON')
    expect(shell(true)).toContain('Open everything this query returns in a tab')
    expect(shell(false)).toMatch(/hunter2.*Copy as shell JSON/s)

    expect(tabOrigin({ kind: 'query', connId: 'a' })).toEqual({ connIds: ['a'] })
    // A comparison has two connections: unknown, so the main process refuses while a sensitive one is open.
    expect(tabOrigin({ kind: 'compare', connId: 'b' })).toBeUndefined()
  })

  it('the query behind a shell result keeps its options', async () => {
    const { canOpenSource, sourceTexts } = await renderer<{ canOpenSource: (s: object) => boolean; sourceTexts: (q: object) => Record<string, string> }>('components/shell/openSource')
    const t = sourceTexts({ filter: { a: 1 }, projection: null, sort: { a: -1 }, skip: 5, limit: 0, collation: { locale: 'bg' } })
    expect(t).toMatchObject({ projectionText: '', skipText: '5', limitText: '' })
    expect(t.queryText).toMatch(/a: 1/)
    expect(t.collationText).toContain("'bg'")
    expect(canOpenSource({ db: 'x', coll: '', pipeline: { stages: [] } })).toBe(false)
    expect(canOpenSource({ db: 'x', coll: 'c', query: { filter: {} } })).toBe(true)
  })
})

describe('shared folder', () => {
  it('shows servers and risks of a connection, and both versions of a conflict', async () => {
    const { ConnectionRoute } = await renderer<{ ConnectionRoute: unknown }>('components/connections/confirmShared')
    const c = { ...newConnectionConfig(), hosts: [{ host: 'db.example', port: 27018 }], ssh: { enabled: true, host: 'jump.example', port: 22 } }
    expect(html(h(ConnectionRoute, { config: c }))).toMatch(/db\.example:27018.*SSH server jump\.example:22.*not encrypted/s)
    const { ConflictDialog } = await renderer<{ ConflictDialog: unknown }>('components/history/sharing')
    const out = html(h(ConflictDialog, { c: { state: 'conflict', path: 'queries/q.json', rev: 'x', modifiedAt: new Date(0), mine: 'm', theirs: 't' }, onDone: () => {} }))
    expect(out).toMatch(/In the folder.*Yours/s)
    // The safe choice has the focus, not the one that replaces.
    expect(out).toMatch(/btn primary"[^>]*>Keep theirs/)
    const { SharedList } = await renderer<{ SharedList: unknown }>('components/history/SharedView')
    const item = (path: string, rev: string): object => ({ kind: 'query', path, name: path, rev, modifiedAt: new Date(), query: { db: 'shop', coll: 'items', payload: { kind: 'find', query: '', projection: '', sort: '', skip: '', limit: '' } } })
    const list = html(h(SharedList, { items: [item('a', '1'), item('b', '2'), item('c', '3')], seen: { a: '1', b: '1' }, current: null, onSelect: () => {} }))
    expect(list.match(/qm-new/g)).toHaveLength(2)
    expect(list).toMatch(/>changed<.*>new</s)
  })
})

describe('assistant', () => {
  it('draws bars and lines, with the same numbers as a table', async () => {
    const { AnswerChart } = await renderer<{ AnswerChart: unknown }>('components/ai/AnswerChart')
    const bar = html(h(AnswerChart, { chart: { type: 'bar', title: 'Balance', x: ['a', 'b'], series: [{ name: 'n', values: [-10, 30] }] } }))
    expect(bar).toContain('left:0%;width:25%')
    expect(bar).toContain('left:25%;width:75%')
    expect(bar).toMatch(/<table>.*<td>-10<\/td>.*<td>30<\/td>/s)
    const line = html(h(AnswerChart, { chart: { type: 'line', title: 'T', x: ['a', 'b', 'c', 'd'], series: [{ name: 'one', values: [1, null, 3, 4] }, { name: 'two', values: [1, 2, 3, 4] }] } }))
    expect(line).not.toContain('NaN')
    expect(line).toMatch(/ch-legend.*one.*two/s)
    expect(line.match(/<path[^>]*d="M[^"]*M/g)).toHaveLength(1) // the gap interrupts the first line
  })

  it('the choice of tabs names their place and which send no values', async () => {
    const { useStore } = await renderer<{ useStore: { getInitialState: () => object } }>('state/store')
    const { ContextPicker, useAssistant } = await renderer<{ ContextPicker: unknown; useAssistant: { getInitialState: () => object } }>('components/ai/AssistantPanel')
    const tab = (id: string, connId: string, coll: string): object => ({ id, kind: 'query', connId, db: 'shop', coll })
    Object.assign(useStore.getInitialState(), {
      connections: [{ id: 'p', name: 'Private', sensitive: true }],
      live: { c1: { name: 'Local', configId: 'l' }, c2: { name: 'Private', configId: 'p' } },
      tabs: [tab('1', 'c1', 'orders'), tab('2', 'c2', 'people'), tab('3', 'closed', 'gone')]
    })
    expect(html(h(ContextPicker, {}))).not.toContain('checkbox')
    Object.assign(useAssistant.getInitialState(), { context: ['1'] })
    const out = html(h(ContextPicker, {}))
    expect(out.match(/type="checkbox"/g)).toHaveLength(2)
    expect(out.match(/no values/g)).toHaveLength(1)
    expect(out).not.toContain('gone')
  })
})
