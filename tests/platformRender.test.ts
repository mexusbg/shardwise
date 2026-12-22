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
