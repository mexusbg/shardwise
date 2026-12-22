import { newConnectionConfig, parseUri } from './connection'
import type { AuthConfig, AuthMechanism, ConnectionConfig, ConnOptions, OidcFlow } from './connection'
import { AUTH_LABELS, COMPRESSORS, OIDC_FLOW_LABELS, READ_CONCERN_LEVELS } from './connection'
import { secretIn } from './secretText'

/**
 * A connection for the shared folder: built from the fields listed here, so a field nobody thought of is left out
 * instead of leaking. The same function reads a file from the folder, which may have been written by anyone.
 */

/** URI options that hold no secret and send nothing anywhere. */
const PLAIN_OPTIONS = new Set(
  ['maxStalenessSeconds', 'zlibCompressionLevel', 'socketTimeoutMS', 'heartbeatFrequencyMS', 'maxConnecting', 'waitQueueTimeoutMS', 'srvMaxHosts', 'srvServiceName', 'serverMonitoringMode', 'enableUtf8Validation'].map((k) => k.toLowerCase())
)

const HOST = /^(?:[A-Za-z0-9_](?:[A-Za-z0-9._-]*[A-Za-z0-9_])?|\[[0-9A-Fa-f:.]+(?:%[A-Za-z0-9._-]+)?\]|(?:%2[Ff]|\/)[A-Za-z0-9._%/-]+\.sock)$/

type Raw = Record<string, unknown>
const rec = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : {})

export interface SharedConnection {
  config: ConnectionConfig
  /** Settings that were left out, for the message to the user. */
  leftOut: string[]
}

/** Throws when the servers cannot be read without doubt (a password may sit in the wrong place of a URI). */
export function sharedConnection(input: unknown): SharedConnection {
  const leftOut: string[] = []
  const out = (what: string, present: unknown): void => void (present && leftOut.push(what))
  let c = rec(input)
  if (c.mode === 'uri') {
    let parsed: ConnectionConfig
    try {
      parsed = parseUri(String(c.uri ?? ''))
    } catch {
      throw new Error('The connection string cannot be read')
    }
    c = { ...c, ...parsed, name: c.name, id: '' } as unknown as Raw
  }
  const auth = rec(c.auth)
  const tls = rec(c.tls)
  const ssh = rec(c.ssh)
  const proxy = rec(c.proxy)
  const options = rec(c.options)
  const oidc = rec(auth.oidc)
  const secrets = [auth.password, auth.awsSessionToken, tls.certKeyPassword, ssh.password, ssh.passphrase, proxy.password].filter((s): s is string => typeof s === 'string' && s.length >= 4)

  /** Short plain text; left out when it looks like a secret or contains one of this connection. */
  const text = (v: unknown, what: string, max = 200): string | undefined => {
    if (typeof v !== 'string' || !v.trim()) return undefined
    const s = v.trim()
    // eslint-disable-next-line no-control-regex
    if (s.length > max || /[\u0000-\u001f\u007f]/.test(s) || secretIn(s) || secrets.some((x) => s.includes(x))) return void leftOut.push(what)
    return s
  }
  const flag = (v: unknown): true | undefined => (v === true ? true : undefined)
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)
  const one = <T extends string>(v: unknown, of: readonly T[]): T | undefined => (of.includes(v as T) ? (v as T) : undefined)
  const host = (v: unknown): string => {
    if (typeof v !== 'string' || v.length > 255 || !HOST.test(v)) throw new Error('The server address cannot be read. Check the host names of this connection')
    return v
  }
  const port = (v: unknown, d: number): number => {
    if (v === undefined) return d
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 65535) throw new Error('A port of this connection is not valid')
    return v
  }

  const base = newConnectionConfig()
  const srv = c.mode === 'srv'
  const hosts = srv || !Array.isArray(c.hosts) ? [] : c.hosts.slice(0, 50).map((h) => ({ host: host(rec(h).host), port: port(rec(h).port, 27017) }))
  if (!srv && !hosts.length) throw new Error('The connection names no server')

  const mechanism = one(auth.mechanism, Object.keys(AUTH_LABELS) as AuthMechanism[]) ?? 'none'
  // The user name of an AWS login is an access key.
  if (mechanism === 'MONGODB-AWS') out('AWS access key', auth.username)
  const username = mechanism === 'none' || mechanism === 'MONGODB-AWS' ? undefined : text(auth.username, 'user name')
  const flow = mechanism === 'MONGODB-OIDC' ? (one(oidc.flow, Object.keys(OIDC_FLOW_LABELS) as OidcFlow[]) ?? 'browser') : undefined
  const newAuth: AuthConfig = {
    mechanism,
    username,
    authSource: text(auth.authSource, 'authentication database') ?? base.auth.authSource,
    ...(username && ['DEFAULT', 'SCRAM-SHA-1', 'SCRAM-SHA-256', 'PLAIN'].includes(mechanism) ? { askPassword: true } : {}),
    ...(mechanism === 'GSSAPI'
      ? {
          gssapiServiceName: text(auth.gssapiServiceName, 'service name'),
          gssapiServiceRealm: text(auth.gssapiServiceRealm, 'service realm'),
          gssapiServiceHost: text(auth.gssapiServiceHost, 'service host'),
          gssapiHostName: one(auth.gssapiHostName, ['none', 'forward', 'forwardAndReverse'] as const)
        }
      : {}),
    ...(flow ? { oidc: { flow, tokenResource: text(oidc.tokenResource, 'token audience'), useIdToken: flag(oidc.useIdToken) } } : {})
  }
  out('password', auth.password)
  out('AWS session token', auth.awsSessionToken)
  out('AWS profile', auth.awsProfile)
  // Both decide where a token goes or which file is read: everyone sets them for themselves.
  out('token file', oidc.tokenFile)
  out('allowed hosts of the sign-in', oidc.allowedHosts)
  out('redirect address of the sign-in', oidc.redirectUri)
  out('CA file', tls.caFile)
  out('certificate file', tls.certKeyFile)
  out('certificate password', tls.certKeyPassword)
  out('SSH password', ssh.password)
  out('SSH key file', ssh.keyFile)
  out('SSH key passphrase', ssh.passphrase)
  out('proxy user', proxy.username)
  out('proxy password', proxy.password)
  out('note', typeof c.comment === 'string' && c.comment.trim())
  out('shell startup script', typeof c.shellStartupScript === 'string' && c.shellStartupScript.trim())

  const extra: string[] = []
  if (typeof options.extra === 'string')
    for (const part of options.extra.replace(/^[?&]/, '').split('&').filter(Boolean)) {
      const [k, v = ''] = part.split('=')
      if (PLAIN_OPTIONS.has(k.toLowerCase()) && /^[A-Za-z0-9._-]*$/.test(v) && !secrets.some((s) => v.includes(s))) extra.push(`${k}=${v}`)
      else out(PLAIN_OPTIONS.has(k.toLowerCase()) || /^[A-Za-z0-9]{1,40}$/.test(k) ? `option ${k}` : 'an extra option', true)
    }
  const db = text(options.defaultDb, 'default database')
  // A URI with an unescaped / or @ in its password ends up with a part of it here.
  if (db && /[\s/\\"$@:]/.test(db)) throw new Error('The default database of this connection is not a valid name')
  const wc = rec(options.writeConcern)
  const newOptions: ConnOptions = {
    defaultDb: db,
    readPreference: one(options.readPreference, ['primary', 'primaryPreferred', 'secondary', 'secondaryPreferred', 'nearest'] as const),
    readPreferenceTags: Array.isArray(options.readPreferenceTags) ? options.readPreferenceTags.slice(0, 20).flatMap((t) => (t === '' ? [''] : (text(t, 'read preference tag') ?? []))) : undefined,
    appName: text(options.appName, 'app name'),
    connectTimeoutMS: num(options.connectTimeoutMS),
    serverSelectionTimeoutMS: num(options.serverSelectionTimeoutMS),
    localThresholdMS: num(options.localThresholdMS),
    maxPoolSize: num(options.maxPoolSize),
    minPoolSize: num(options.minPoolSize),
    maxIdleTimeMS: num(options.maxIdleTimeMS),
    retryWrites: typeof options.retryWrites === 'boolean' ? options.retryWrites : undefined,
    retryReads: typeof options.retryReads === 'boolean' ? options.retryReads : undefined,
    loadBalanced: flag(options.loadBalanced),
    compressors: Array.isArray(options.compressors) ? COMPRESSORS.filter((x) => (options.compressors as unknown[]).includes(x)) : undefined,
    writeConcern: options.writeConcern ? { w: text(wc.w, 'write concern', 60), wtimeoutMS: num(wc.wtimeoutMS), journal: typeof wc.journal === 'boolean' ? wc.journal : undefined } : undefined,
    readConcernLevel: one(options.readConcernLevel, READ_CONCERN_LEVELS),
    extra: extra.join('&') || undefined
  }

  const dbs = rec(c.databases)
  const config: ConnectionConfig = {
    ...base,
    name: text(c.name, 'name') ?? (srv ? String(c.srvHost) : hosts[0].host),
    color: typeof c.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(c.color) ? c.color : undefined,
    mode: srv ? 'srv' : c.mode === 'replicaSet' || hosts.length > 1 ? 'replicaSet' : 'standalone',
    srvHost: srv ? host(c.srvHost) : undefined,
    hosts: hosts.length ? hosts : base.hosts,
    replicaSet: text(c.replicaSet, 'replica set'),
    directConnection: flag(c.directConnection),
    auth: newAuth,
    tls: { enabled: tls.enabled === true, allowInvalidCertificates: flag(tls.allowInvalidCertificates), allowInvalidHostnames: flag(tls.allowInvalidHostnames), useSystemCA: flag(tls.useSystemCA), servername: text(tls.servername, 'TLS server name') },
    ssh: ssh.enabled === true ? { enabled: true, host: host(ssh.host), port: port(ssh.port, 22), username: text(ssh.username, 'SSH user'), method: ssh.method === 'key' ? 'key' : 'password', askPassword: true } : base.ssh,
    proxy: proxy.mode === 'custom' ? { mode: 'custom', type: one(proxy.type, ['http', 'socks5'] as const) ?? 'http', host: host(proxy.host), port: port(proxy.port, 1080) } : proxy.mode === 'direct' ? { mode: 'direct' } : undefined,
    options: newOptions,
    readOnly: flag(c.readOnly),
    sensitive: flag(c.sensitive),
    databases: dbs.mode === 'manual' || dbs.mode === 'auto' ? { mode: dbs.mode, names: Array.isArray(dbs.names) ? dbs.names.slice(0, 500).flatMap((n) => text(n, 'database name') ?? []) : undefined } : undefined
  }
  return { config: JSON.parse(JSON.stringify(config)) as ConnectionConfig, leftOut: [...new Set(leftOut)] }
}

/** Where a connection leads and what makes it risky, for the question before the first connect. */
export function connectionRoute(c: ConnectionConfig): { servers: string[]; via: string[]; warnings: string[] } {
  const via: string[] = []
  if (c.ssh.enabled) via.push(`SSH server ${c.ssh.host}:${c.ssh.port ?? 22}`)
  if (c.proxy?.mode === 'custom') via.push(`${c.proxy.type} proxy ${c.proxy.host}:${c.proxy.port}`)
  const warnings: string[] = []
  if (!c.tls.enabled) warnings.push('The connection is not encrypted.')
  if (c.tls.allowInvalidCertificates || c.tls.allowInvalidHostnames) warnings.push('The certificate of the server is not checked.')
  if (c.auth.mechanism === 'PLAIN') warnings.push('Your password is sent to the server as it is (LDAP).')
  if (c.auth.mechanism === 'MONGODB-OIDC') warnings.push('A sign-in token of your account is sent to the server.')
  return { servers: c.mode === 'srv' ? [c.srvHost ?? ''] : c.hosts.map((h) => `${h.host}:${h.port}`), via, warnings }
}
