import { describe, expect, it } from 'vitest'
import { MongoClient } from 'mongodb'
import { buildUri, effectiveAuthSource, hostAllowed, newConnectionConfig, parseUri, signsInWithBrowser } from '@shared/connection'
import type { AuthConfig, ConnectionConfig } from '@shared/connection'
import { clientOptions } from '../src/main/mongo/manager'
import { driverUri, loginHelper, withLogin } from '../src/main/auth/login'
import { mongoshArgs } from '../src/main/mongosh'
import { assertToolsLogin } from '../src/main/transfer/bsonTools'

const cfg = (auth: AuthConfig, p: Partial<ConnectionConfig> = {}): ConnectionConfig => ({ ...newConnectionConfig(), ...p, auth: { authSource: 'admin', ...auth } })
const query = (uri: string): Record<string, string> => Object.fromEntries(new URLSearchParams(uri.split('?')[1]))

/** The credentials the driver ends up with (it checks them when the client is made). */
const credentials = (c: ConnectionConfig): { username: string; password?: string; source: string; mechanism: string; mechanismProperties: Record<string, unknown> } => {
  const client = new MongoClient(driverUri(c), withLogin(clientOptions(c), loginHelper(c), async () => ({ accessToken: 'x' })))
  const { credentials } = client.options
  credentials!.validate()
  return credentials as never
}

describe('external logins', () => {
  it('log in on $external even when the form still says admin', () => {
    // The driver used to refuse these: "Invalid source 'admin' for mechanism …".
    expect(credentials(cfg({ mechanism: 'MONGODB-X509' })).source).toBe('$external')
    expect(credentials(cfg({ mechanism: 'GSSAPI', username: 'ann@EXAMPLE.COM' })).source).toBe('$external')
    expect(credentials(cfg({ mechanism: 'MONGODB-AWS' })).source).toBe('$external')
    expect(credentials(cfg({ mechanism: 'MONGODB-OIDC' })).source).toBe('$external')
    expect(credentials(cfg({ mechanism: 'PLAIN', username: 'ann', password: 'p' })).source).toBe('$external')
    expect(effectiveAuthSource({ mechanism: 'PLAIN', authSource: 'ldap' })).toBe('ldap')
    expect(effectiveAuthSource({ mechanism: 'SCRAM-SHA-256', authSource: 'admin' })).toBe('admin')
    expect(effectiveAuthSource({ mechanism: 'none', authSource: 'admin' })).toBe('')
  })

  it('X.509 and OIDC send no password left over from another mechanism', () => {
    expect(buildUri(cfg({ mechanism: 'MONGODB-X509', username: 'CN=ann', password: 'old' }), true)).not.toContain('old')
    expect(buildUri(cfg({ mechanism: 'MONGODB-OIDC', username: 'ann', password: 'old' }), true)).not.toContain('old')
    credentials(cfg({ mechanism: 'MONGODB-X509', username: 'CN=ann', password: 'old' }))
  })

  it('Kerberos: service name, realm, host and host name lookup reach the driver and come back from a URI', () => {
    const c = cfg({ mechanism: 'GSSAPI', username: 'ann@EXAMPLE.COM', gssapiServiceName: 'mdb', gssapiServiceRealm: 'DB.EXAMPLE.COM', gssapiServiceHost: 'db1.example.com', gssapiHostName: 'forwardAndReverse' })
    const want = { SERVICE_NAME: 'mdb', SERVICE_REALM: 'DB.EXAMPLE.COM', SERVICE_HOST: 'db1.example.com', CANONICALIZE_HOST_NAME: 'forwardAndReverse' }
    expect(credentials(c).mechanismProperties).toMatchObject(want)
    expect(parseUri(buildUri(c)).auth).toMatchObject({ gssapiServiceName: 'mdb', gssapiServiceRealm: 'DB.EXAMPLE.COM', gssapiServiceHost: 'db1.example.com', gssapiHostName: 'forwardAndReverse', authSource: '$external' })
    expect(parseUri('mongodb://ann@h/?authMechanism=GSSAPI&authMechanismProperties=CANONICALIZE_HOST_NAME:true').auth.gssapiHostName).toBe('forwardAndReverse')
  })

  it('AWS: the session token stays out of the visible URI; a profile replaces the keys', async () => {
    const c = cfg({ mechanism: 'MONGODB-AWS', username: 'AKIA', password: 'secret', awsSessionToken: 'tok' })
    expect(buildUri(c)).not.toMatch(/tok|secret/)
    expect(query(buildUri(c, true)).authMechanismProperties).toBe('AWS_SESSION_TOKEN:tok')
    // The driver refuses keys in the string and in its options: they are handed over by a credential provider.
    const keys = { accessKeyId: 'AKIA', secretAccessKey: 'secret', sessionToken: 'tok' }
    expect(await (credentials(c).mechanismProperties.AWS_CREDENTIAL_PROVIDER as () => Promise<unknown>)()).toEqual(keys)
    const raw = cfg({ mechanism: 'none' }, { mode: 'uri', uri: 'mongodb://AKIA:secret@h/?authMechanism=MONGODB-AWS&authMechanismProperties=AWS_SESSION_TOKEN:tok&retryWrites=false' })
    expect(await (credentials(raw).mechanismProperties.AWS_CREDENTIAL_PROVIDER as () => Promise<unknown>)()).toEqual(keys)
    expect(driverUri(raw)).toBe('mongodb://h/?authMechanism=MONGODB-AWS&retryWrites=false')
    // Without keys the driver looks them up itself (environment, instance role).
    expect(loginHelper(cfg({ mechanism: 'MONGODB-AWS' }))).toBeUndefined()
    const p = cfg({ mechanism: 'MONGODB-AWS', username: 'AKIA', password: 'secret', awsProfile: 'dev' })
    expect(loginHelper(p)).toEqual({ kind: 'awsProfile', profile: 'dev' })
    expect(credentials(p).username).toBe('')
    expect(typeof credentials(p).mechanismProperties.AWS_CREDENTIAL_PROVIDER).toBe('function')
    expect(mongoshArgs(p).notes.join()).toContain('AWS_PROFILE=dev')
  })

  it('a URI without authSource names $external for external mechanisms', () => {
    expect(parseUri('mongodb://ann:p@h/shop?authMechanism=PLAIN').auth.authSource).toBe('$external')
    expect(parseUri('mongodb://h/shop?authMechanism=MONGODB-X509').auth.authSource).toBe('$external')
    expect(parseUri('mongodb://ann:p@h/shop').auth.authSource).toBe('shop')
  })
})

describe('OIDC settings', () => {
  it('machine logins are written as an environment', () => {
    const azure = cfg({ mechanism: 'MONGODB-OIDC', username: 'client-id', oidc: { flow: 'azure', tokenResource: 'api://db' } })
    expect(credentials(azure)).toMatchObject({ username: 'client-id', mechanismProperties: { ENVIRONMENT: 'azure', TOKEN_RESOURCE: 'api://db' } })
    expect(parseUri(buildUri(azure)).auth.oidc).toEqual({ flow: 'azure', tokenResource: 'api://db' })
    // These two take no user name.
    expect(credentials(cfg({ mechanism: 'MONGODB-OIDC', username: 'x', oidc: { flow: 'gcp', tokenResource: 'aud' } })).username).toBe('')
    expect(credentials(cfg({ mechanism: 'MONGODB-OIDC', username: 'x', oidc: { flow: 'k8s' } })).mechanismProperties).toMatchObject({ ENVIRONMENT: 'k8s' })
  })

  it('browser sign-in: trusted servers are passed on, in the form and as a raw URI', () => {
    const c = cfg({ mechanism: 'MONGODB-OIDC', oidc: { allowedHosts: [' *.Example.com ', ''] } })
    expect(signsInWithBrowser(c)).toBe(true)
    expect(credentials(c).mechanismProperties.ALLOWED_HOSTS).toContain('*.example.com')
    const raw = cfg({ mechanism: 'none' }, { mode: 'uri', uri: 'mongodb://h/?authMechanism=MONGODB-OIDC' })
    expect(signsInWithBrowser(raw)).toBe(true)
    expect(signsInWithBrowser(cfg({ mechanism: 'MONGODB-OIDC', oidc: { flow: 'k8s' } }))).toBe(false)
    expect(signsInWithBrowser(cfg({ mechanism: 'DEFAULT', username: 'a' }))).toBe(false)
  })

  it('settings a URI cannot hold survive importing one', () => {
    const base = cfg({ mechanism: 'MONGODB-OIDC', oidc: { redirectUri: 'http://localhost:1/x', allowedHosts: ['a'], useIdToken: true } })
    expect(parseUri('mongodb://h/?authMechanism=MONGODB-OIDC', base).auth.oidc).toMatchObject({ flow: 'browser', redirectUri: 'http://localhost:1/x', allowedHosts: ['a'], useIdToken: true })
  })

  it('matches host patterns like the driver', () => {
    expect(hostAllowed('db.example.com', ['*.example.com'])).toBe(true)
    expect(hostAllowed('example.com', ['*.example.com'])).toBe(true)
    expect(hostAllowed('evilexample.com', ['*.example.com'])).toBe(false)
    expect(hostAllowed('[::1]', ['::1'])).toBe(true)
  })

  it('tools that log in on their own say what they cannot use', () => {
    expect(() => assertToolsLogin(cfg({ mechanism: 'MONGODB-OIDC' }))).toThrow(/browser/)
    expect(() => assertToolsLogin(cfg({ mechanism: 'MONGODB-AWS', awsProfile: 'dev' }))).toThrow(/AWS profile/)
    expect(() => assertToolsLogin(cfg({ mechanism: 'MONGODB-OIDC', oidc: { flow: 'k8s' } }))).not.toThrow()
    expect(mongoshArgs(cfg({ mechanism: 'MONGODB-OIDC', username: 'ann' })).notes).toEqual(['mongosh signs in on its own; it may open the browser again.'])
  })
})
