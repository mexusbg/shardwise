import { randomUUID } from 'crypto'
import { readFileSync } from 'fs'
import * as tls from 'tls'
import { MongoClient } from 'mongodb'
import type { MongoClientOptions } from 'mongodb'
import type { Socket } from 'net'
import { effectiveAuth, parseUri, secretsToAsk, signsInWithBrowser } from '@shared/connection'
import { formatHostPort, stripBrackets } from '@shared/proxy'
import type { Compressor, ConnectionConfig, TlsConfig } from '@shared/connection'
import type { ConnectResult, ConnectStep, TestResult, TestStep } from '@shared/api'
import { openSshTunnel } from './sshTunnel'
import type { Tunnel } from './sshTunnel'
import { readOnlyClient, ReadOnlyError } from './readOnly'
import { refreshDnsServers } from '../net/dns'
import { connectVia, describeRoute, openProxyBridge, ProxyError, proxyRouter } from '../net/proxy'
import type { ProxyBridge, Route } from '../net/proxy'
import { driverUri, explainLoginError, loginHelper, withLogin } from '../auth/login'
import type { TokenCallback } from '../auth/login'
import { OidcSession } from '../auth/oidc'
import type { OidcSessionOptions } from '../auth/oidc'

interface Live {
  client: MongoClient
  /** `client` behind the read-only guard; what every caller gets. */
  guarded: MongoClient
  tunnel?: Tunnel
  config: ConnectionConfig
  /** host:port when this is only one server of the saved connection's replica set. */
  member?: string
  /** Browser sign-in: its tokens live as long as the connection is open. */
  oidc?: OidcSession
}

export interface Opened {
  client: MongoClient
  tunnel?: Tunnel
}

const DEFAULT_SELECTION_TIMEOUT = 15000

/** Compressors whose optional driver module is missing would fail every compressed message: they are skipped. */
const COMPRESSOR_MODULES: Record<Compressor, string | null> = { zlib: null, snappy: 'snappy', zstd: '@mongodb-js/zstd' }

export function compressorAvailable(c: Compressor): boolean {
  const mod = COMPRESSOR_MODULES[c]
  if (!mod) return true
  try {
    require.resolve(mod)
    return true
  } catch {
    return false
  }
}

/** Bundled (Mozilla) roots, the operating system's store and the CA file, as PEM strings. */
export function trustedCertificates(t: TlsConfig): string[] {
  const get = (tls as { getCACertificates?: (type: 'default' | 'system') => string[] }).getCACertificates
  if (typeof get !== 'function') throw new Error('Trusting the system certificate store needs a newer Shardwise runtime; choose a CA file instead.')
  const certs = new Set([...get('default'), ...get('system')])
  if (t.caFile) certs.add(readFileSync(t.caFile, 'utf8'))
  return [...certs]
}

export function clientOptions(cfg: ConnectionConfig, tunnel?: Tunnel): MongoClientOptions {
  const o: MongoClientOptions = {
    appName: cfg.options.appName || 'Shardwise',
    serverSelectionTimeoutMS: cfg.options.serverSelectionTimeoutMS || DEFAULT_SELECTION_TIMEOUT
  }
  if (cfg.tls.enabled) {
    // The driver reads tlsCAFile only when `ca` is unset, so the system store and the file are combined here.
    if (cfg.tls.useSystemCA) o.ca = trustedCertificates(cfg.tls)
    else if (cfg.tls.caFile) o.tlsCAFile = cfg.tls.caFile
    if (cfg.tls.servername?.trim()) o.servername = cfg.tls.servername.trim()
    if (cfg.tls.certKeyFile) o.tlsCertificateKeyFile = cfg.tls.certKeyFile
    if (cfg.tls.certKeyPassword) o.tlsCertificateKeyFilePassword = cfg.tls.certKeyPassword
  }
  if (cfg.options.compressors?.length && cfg.mode !== 'uri') o.compressors = cfg.options.compressors.filter(compressorAvailable)
  if (tunnel) {
    o.proxyHost = tunnel.host
    o.proxyPort = tunnel.port
    o.proxyUsername = tunnel.username
    o.proxyPassword = tunnel.password
  }
  return o
}

/** Connections set to ask for a secret cannot be opened without it (MCP auto-connect, scheduled tasks). */
export function assertSecretsGiven(cfg: ConnectionConfig): void {
  const ask = secretsToAsk(cfg)
  let missing: string | null = null
  if (ask.password && cfg.auth.password === undefined) missing = 'its password'
  else if (ask.ssh === 'password' && cfg.ssh.password === undefined) missing = 'its SSH password'
  else if (ask.ssh === 'passphrase' && cfg.ssh.passphrase === undefined) missing = 'its SSH key passphrase'
  if (missing) throw new Error(`"${cfg.name}" asks for ${missing} on every connect; open it in Shardwise and enter it there first.`)
}

/** Seed addresses of a connection (SRV: the SRV name with the default port); empty for an unparsable URI. */
/** Tasks and MCP connect without a window: nothing leads to a server from a shared file before the user has seen it. */
function assertConfirmed(cfg: ConnectionConfig): void {
  if (cfg.unconfirmed) throw new Error(`"${cfg.name}" came from the shared folder. Open it once in Shardwise and confirm its servers first.`)
}

export function seedHosts(cfg: ConnectionConfig): { host: string; port: number; srv?: boolean }[] {
  let c = cfg
  if (cfg.mode === 'uri') {
    try {
      c = parseUri(cfg.uri ?? '', cfg)
    } catch {
      return []
    }
  }
  if (c.mode === 'srv') return [{ host: c.srvHost || 'localhost', port: 27017, srv: true }]
  const hosts = c.mode === 'standalone' ? c.hosts.slice(0, 1) : c.hosts
  return hosts.map((h) => ({ host: stripBrackets(h.host), port: h.port || 27017 }))
}

/**
 * When a proxy applies to the connection's servers, a local SOCKS5 bridge for the driver (each member is routed
 * on its own: bypass rules, system settings). A direct test tunnel to the first proxied seed turns a bad proxy
 * into a clear error before the driver starts its server selection.
 */
async function openBridgeIfNeeded(cfg: ConnectionConfig, step: (s: TestStep) => void): Promise<ProxyBridge | undefined> {
  const route = (host: string, port: number): Promise<Route> => proxyRouter.route(host, port, cfg.proxy)
  const seeds = seedHosts(cfg)
  let first: { route: Route; host: string; port: number; srv?: boolean } | undefined
  try {
    for (const s of seeds) {
      const r = await route(s.host, s.port)
      if (r.kind === 'proxy') {
        first = { route: r, ...s }
        break
      }
    }
  } catch (e) {
    step({ name: 'Proxy', ok: false, detail: (e as Error).message })
    throw e
  }
  if (!first) return undefined
  const bridge = await openProxyBridge(route)
  try {
    if (!first.srv) (await connectVia(first.route, first.host, first.port)).destroy()
    const detail = first.srv ? `${describeRoute(first.route)} (SRV / TXT lookups for ${first.host} are made directly)` : `${describeRoute(first.route)} → ${formatHostPort(first.host, first.port)}`
    step({ name: 'Proxy', ok: true, detail })
  } catch (e) {
    step({ name: 'Proxy', ok: false, detail: (e as Error).message })
    // Another member of a replica set may still be reachable; a broken proxy never is.
    if (!(e instanceof ProxyError) || e.fatal || seeds.length === 1) {
      await bridge.close()
      throw e
    }
  }
  return bridge
}

/** A driver error with the proxy failure behind it, when there was one. */
function withProxyCause(e: unknown, bridge: ProxyBridge | undefined): Error {
  const err = e instanceof Error ? e : new Error(String(e))
  if (err instanceof ProxyError) return err
  const last = bridge?.lastError()
  return last ? new Error(`${err.message} — proxy: ${last.message}`) : err
}

/** A connect attempt stopped by the user (`ConnectionManager.connect` with an aborted signal). */
export class ConnectCancelled extends Error {
  constructor() {
    super('Cancelled')
    this.name = 'ConnectCancelled'
  }
}

export interface OpenOptions {
  /** Called as a stage starts (`step` reports how it ended). */
  begin?: (name: string, detail?: string) => void
  /** Aborting closes whatever is open so far and makes the attempt fail with ConnectCancelled. */
  signal?: AbortSignal
  /** Answers the driver when the connection signs in with the browser. */
  token?: TokenCallback
}

/** The servers a connection is opened to, for progress messages ("db1:27017, db2:27017", "cluster0.example.net (SRV)"). */
export function describeServers(cfg: ConnectionConfig): string {
  const seeds = seedHosts(cfg)
  if (!seeds.length) return ''
  if (seeds[0].srv) return `${seeds[0].host} (SRV)`
  const list = seeds.slice(0, 3).map((h) => formatHostPort(h.host, h.port))
  return seeds.length > 3 ? `${list.join(', ')} +${seeds.length - 3} more` : list.join(', ')
}

/** Open a client (and SSH tunnel / proxy bridge when configured). Calls `step` as each stage completes. */
export async function openClient(cfg: ConnectionConfig, step: (s: TestStep) => void = () => {}, o: OpenOptions = {}): Promise<Opened> {
  const { begin = () => {}, signal } = o
  const checkCancelled = async (tunnel?: Tunnel): Promise<void> => {
    if (!signal?.aborted) return
    await tunnel?.close()
    throw new ConnectCancelled()
  }
  assertConfirmed(cfg)
  assertSecretsGiven(cfg)
  refreshDnsServers()
  // Fails early (e.g. an unreadable CA file) before a tunnel is opened.
  clientOptions(cfg)
  let tunnel: Tunnel | undefined
  let bridge: ProxyBridge | undefined
  if (cfg.ssh.enabled) {
    // The proxy carries the SSH connection; MongoDB traffic then runs inside SSH.
    let sock: Socket | undefined
    const sshHost = cfg.ssh.host ?? ''
    const sshPort = cfg.ssh.port || 22
    if (sshHost) {
      try {
        const r = await proxyRouter.route(sshHost, sshPort, cfg.proxy)
        if (r.kind === 'proxy') {
          sock = await connectVia(r, sshHost, sshPort)
          step({ name: 'Proxy', ok: true, detail: `${describeRoute(r)} → ${formatHostPort(sshHost, sshPort)}` })
        }
      } catch (e) {
        step({ name: 'Proxy', ok: false, detail: (e as Error).message })
        throw e
      }
    }
    try {
      begin('SSH tunnel', `${cfg.ssh.username ? `${cfg.ssh.username}@` : ''}${formatHostPort(sshHost, sshPort)}`)
      tunnel = await openSshTunnel(cfg.ssh, sock)
      step({ name: 'SSH tunnel', ok: true, detail: `${cfg.ssh.username}@${cfg.ssh.host}:${cfg.ssh.port || 22}` })
    } catch (e) {
      sock?.destroy()
      step({ name: 'SSH tunnel', ok: false, detail: (e as Error).message })
      throw e
    }
  } else {
    bridge = await openBridgeIfNeeded(cfg, step)
    tunnel = bridge
  }
  await checkCancelled(tunnel)
  let client: MongoClient
  try {
    client = new MongoClient(driverUri(cfg), withLogin(clientOptions(cfg, tunnel), loginHelper(cfg), o.token))
  } catch (e) {
    await tunnel?.close()
    throw e
  }
  // Closing the client makes a connect that is still selecting a server fail at once.
  const onAbort = (): void => void client.close().catch(() => {})
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    begin('Connect', describeServers(cfg))
    // A proxy that rejects the credentials or cannot be reached ends the attempt at once.
    await (bridge ? Promise.race([client.connect(), bridge.failure]) : client.connect())
    await checkCancelled()
    step({ name: 'Connect', ok: true })
  } catch (e) {
    const err = signal?.aborted ? new ConnectCancelled() : explainLoginError(withProxyCause(e, bridge))
    step({ name: 'Connect', ok: false, detail: err.message })
    await client.close().catch(() => {})
    await tunnel?.close()
    throw err
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
  return { client, tunnel }
}

async function serverInfo(client: MongoClient): Promise<{ version: string; topology: string }> {
  const admin = client.db('admin')
  const hello = await admin.command({ hello: 1 }).catch(() => admin.command({ isMaster: 1 }))
  let version = ''
  try {
    version = String((await admin.command({ buildInfo: 1 })).version ?? '')
  } catch {
    version = 'unknown'
  }
  const topology = hello.msg === 'isdbgrid' ? 'Sharded cluster' : hello.setName ? `Replica set ${hello.setName}` : 'Standalone'
  return { version, topology }
}

export interface ConnectOptions {
  /** Gets each stage as it starts and ends. */
  progress?: (s: ConnectStep) => void
  /** Aborting stops the attempt (ConnectCancelled). */
  signal?: AbortSignal
  /** Nobody is there to sign in (scheduled tasks, MCP clients): the browser is not opened. */
  unattended?: boolean
  /** host:port when only this member of the replica set is opened. */
  member?: string
}

/** What a browser sign-in needs from the app. */
export type SignInDeps = Pick<OidcSessionOptions, 'fetch' | 'openExternal'>

export class ConnectionManager {
  private live = new Map<string, Live>()

  constructor(
    private onLost: (connId: string, error: string) => void = () => {},
    private signIn?: SignInDeps
  ) {}

  /** The browser sign-in of a connection that uses one. */
  private oidcSession(cfg: ConnectionConfig, progress: (s: ConnectStep) => void, unattended?: boolean): OidcSession | undefined {
    if (!signsInWithBrowser(cfg)) return undefined
    if (unattended) throw new Error(`"${cfg.name}" signs in with the browser; open it in Shardwise and sign in there first.`)
    if (!this.signIn) throw new Error('Signing in with the browser is not possible here.')
    const o = effectiveAuth(cfg).oidc
    return new OidcSession({
      ...this.signIn,
      redirectUri: o?.redirectUri,
      useIdToken: o?.useIdToken,
      onBrowser: ({ host }) => progress({ name: 'Sign in', state: 'running', detail: `Finish signing in at ${host} in your browser` }),
      onDone: () => progress({ name: 'Sign in', state: 'ok' })
    })
  }

  async connect(cfg: ConnectionConfig, o: ConnectOptions = {}): Promise<ConnectResult> {
    assertConfirmed(cfg)
    const { progress = () => {}, signal } = o
    const report = (s: TestStep): void => progress({ name: s.name, state: s.ok ? 'ok' : 'failed', detail: s.detail })
    const oidc = this.oidcSession(cfg, progress, o.unattended)
    // Closing the driver's client does not stop a sign-in that waits for the browser.
    const onCancel = (): void => oidc?.close()
    signal?.addEventListener('abort', onCancel, { once: true })
    let opened: Opened
    try {
      opened = await openClient(cfg, report, { signal, token: oidc?.callback(), begin: (name, detail) => progress({ name, state: 'running', detail }) })
    } catch (e) {
      oidc?.close()
      throw e
    } finally {
      signal?.removeEventListener('abort', onCancel)
    }
    const { client, tunnel } = opened
    const connId = randomUUID()
    const onAbort = (): void => void client.close().catch(() => {})
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      progress({ name: 'Server info', state: 'running' })
      const info = await serverInfo(client)
      if (signal?.aborted) throw new ConnectCancelled()
      progress({ name: 'Server info', state: 'ok', detail: `MongoDB ${info.version} · ${info.topology}` })
      const live: Live = { client, tunnel, config: cfg, guarded: client, member: o.member, oidc }
      live.guarded = readOnlyClient(
        client,
        () => live.config.name,
        () => !!live.config.readOnly
      )
      this.live.set(connId, live)
      tunnel?.onClose((err) => {
        if (this.live.has(connId)) this.onLost(connId, err?.message ?? 'SSH tunnel closed')
      })
      return { connId, serverVersion: info.version, topology: info.topology }
    } catch (e) {
      const err = signal?.aborted ? new ConnectCancelled() : e
      progress({ name: 'Server info', state: 'failed', detail: (err as Error).message })
      oidc?.close()
      await client.close().catch(() => {})
      await tunnel?.close()
      throw err
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  async test(cfg: ConnectionConfig, o: ConnectOptions = {}): Promise<TestResult> {
    assertConfirmed(cfg)
    const steps: TestStep[] = []
    const step = (s: TestStep): void => void steps.push(s)
    let opened: Opened | undefined
    let oidc: OidcSession | undefined
    const onCancel = (): void => oidc?.close()
    o.signal?.addEventListener('abort', onCancel, { once: true })
    try {
      oidc = this.oidcSession(cfg, o.progress ?? (() => {}), o.unattended)
      opened = await openClient(cfg, step, { signal: o.signal, token: oidc?.callback() })
      await opened.client.db('admin').command({ ping: 1 })
      step({ name: 'Ping', ok: true })
      const info = await serverInfo(opened.client)
      step({ name: 'Server', ok: true, detail: `MongoDB ${info.version} — ${info.topology}` })
      try {
        const dbs = await opened.client.db('admin').admin().listDatabases({ nameOnly: true, authorizedDatabases: true })
        step({ name: 'List databases', ok: true, detail: `${dbs.databases.length} database(s)` })
      } catch (e) {
        step({ name: 'List databases', ok: false, detail: (e as Error).message })
      }
      return { ok: true, steps, serverVersion: info.version }
    } catch (e) {
      return { ok: false, steps, error: (e as Error).message }
    } finally {
      o.signal?.removeEventListener('abort', onCancel)
      oidc?.close()
      await opened?.client.close().catch(() => {})
      await opened?.tunnel?.close()
    }
  }

  /** The connection's client; on a read-only connection its write methods fail with ReadOnlyError. */
  get(connId: string): MongoClient {
    const l = this.live.get(connId)
    if (!l) throw new Error('Not connected (the connection was closed)')
    return l.guarded
  }

  /**
   * The client without the read-only guard. Only for what changes nothing: ending the app's own running queries
   * (runs.ts), which needs the killOp command.
   */
  unguarded(connId: string): MongoClient {
    const l = this.live.get(connId)
    if (!l) throw new Error('Not connected (the connection was closed)')
    return l.client
  }

  config(connId: string): ConnectionConfig {
    const l = this.live.get(connId)
    if (!l) throw new Error('Not connected (the connection was closed)')
    return l.config
  }

  /** Answers the token requests of one more client of this connection (a shell or script worker). */
  tokenCallback(connId: string): TokenCallback | undefined {
    return this.live.get(connId)?.oidc?.callback()
  }

  isSensitive(connId: string): boolean {
    return !!this.live.get(connId)?.config.sensitive
  }

  isReadOnly(connId: string): boolean {
    return !!this.live.get(connId)?.config.readOnly
  }

  /** Throws ReadOnlyError when the connection is read-only (job starters call it before doing anything). */
  assertWritable(connId: string, action?: string): void {
    const l = this.live.get(connId)
    if (!l) throw new Error('Not connected (the connection was closed)')
    if (l.config.readOnly) throw new ReadOnlyError(l.config.name, action)
  }

  /**
   * A saved connection changed: open connections of it pick up the settings that apply without reconnecting
   * (name, read-only, visible databases, overrides, MCP exposure). Server, credentials and TLS need a reconnect.
   */
  applySaved(cfg: ConnectionConfig): void {
    for (const l of this.live.values()) {
      if (l.config.id !== cfg.id) continue
      l.config = { ...l.config, name: l.member ? `${cfg.name} · ${l.member}` : cfg.name, color: cfg.color, readOnly: cfg.readOnly, sensitive: cfg.sensitive, databases: cfg.databases, overrides: cfg.overrides, exposeToMcp: cfg.exposeToMcp, shellStartupScript: cfg.shellStartupScript }
    }
  }

  /** Open connections and the saved config each belongs to; not the ones to a single member, which would run tasks on that server. */
  liveConnections(): { connId: string; configId: string }[] {
    return [...this.live].filter(([, l]) => !l.member).map(([connId, l]) => ({ connId, configId: l.config.id }))
  }

  /** Name of the saved connection; `config().name` of a single member also names the member. */
  savedName(connId: string): string {
    const name = this.config(connId).name
    const member = this.live.get(connId)?.member
    return member ? name.slice(0, -` · ${member}`.length) : name
  }

  /** The settings of everything that is open, single members included: what must not leave the app depends on them. */
  openConfigs(): (ConnectionConfig & { connId: string })[] {
    return [...this.live].map(([connId, l]) => ({ ...l.config, connId }))
  }

  /** URI + tunnel info for external tools (mongodump / mongorestore). */
  tunnelFor(connId: string): Tunnel | undefined {
    return this.live.get(connId)?.tunnel
  }

  async disconnect(connId: string): Promise<void> {
    const l = this.live.get(connId)
    if (!l) return
    this.live.delete(connId)
    l.oidc?.close()
    await l.client.close().catch(() => {})
    await l.tunnel?.close()
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.live.keys()].map((id) => this.disconnect(id)))
  }
}
