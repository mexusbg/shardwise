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
