import { createHash, randomBytes } from 'crypto'
import { createServer } from 'http'
import type { IncomingMessage, Server, ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { OIDC_REDIRECT_DEFAULT } from '@shared/connection'
import type { FetchLike } from '../net/fetch'

/** What the MongoDB server says about its identity provider. */
export interface IdpInfo {
  issuer: string
  clientId: string
  requestScopes?: string[]
}

export interface OidcTokens {
  accessToken: string
  refreshToken?: string
  idToken?: string
  /** Epoch ms; missing when the provider did not say. */
  expiresAt?: number
}

/** The parts of the driver's callback parameters that are used (they also travel to and from worker threads). */
export interface OidcRequest {
  idpInfo?: IdpInfo
  username?: string
  refreshToken?: string
}

/** What the driver accepts as the answer: exactly these three properties. */
export interface OidcAnswer {
  accessToken: string
  expiresInSeconds?: number
  refreshToken?: string
}

export class OidcError extends Error {
  constructor(
    message: string,
    /** The provider refused (as opposed to not being reachable). */
    readonly refused = false
  ) {
    super(message)
    this.name = 'OidcError'
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/** The redirect address of a connection; only loopback HTTP addresses can be answered by the app. */
export function parseRedirect(text: string | undefined): URL {
  const raw = text?.trim() || OIDC_REDIRECT_DEFAULT
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new OidcError(`The redirect address "${raw}" is not a valid URL. Example: ${OIDC_REDIRECT_DEFAULT}`)
  }
  if (u.protocol !== 'http:' || !LOOPBACK.has(u.hostname) || u.username || u.search || u.hash) {
    throw new OidcError(`The redirect address must be on this computer, like ${OIDC_REDIRECT_DEFAULT}.`)
  }
  return u
}

/** Addresses of the provider must be HTTPS (plain HTTP only on this computer). */
function secureUrl(value: unknown, what: string): URL {
  let u: URL
  try {
    u = new URL(String(value))
  } catch {
    throw new OidcError(`The identity provider has no valid ${what}.`)
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) {
    throw new OidcError(`The ${what} of the identity provider (${u.host}) is not an HTTPS address.`)
  }
  return u
}

export interface Provider {
  issuer: string
  authorizationEndpoint: URL
  tokenEndpoint: URL
  scopesSupported?: string[]
}

const trimSlash = (s: string): string => s.replace(/\/+$/, '')

async function readJson(res: Response, what: string): Promise<Record<string, unknown>> {
  const text = await res.text()
  try {
    const v = JSON.parse(text) as unknown
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
  } catch {
    // reported below
  }
  throw new OidcError(`${what} did not answer with JSON (HTTP ${res.status}).`)
}

function networkError(e: unknown, host: string): Error {
  if (e instanceof OidcError) return e
  const err = e as Error & { cause?: { message?: string } }
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return new OidcError('The sign-in was cancelled.')
  return new OidcError(`The identity provider ${host} cannot be reached: ${err.cause?.message || err.message}`)
}

/** Reads the provider's published settings (OpenID Connect discovery). */
export async function discover(issuer: string, fetcher: FetchLike, signal?: AbortSignal): Promise<Provider> {
  const base = secureUrl(issuer, 'issuer address')
  let doc: Record<string, unknown>
  try {
    const res = await fetcher(`${trimSlash(issuer)}/.well-known/openid-configuration`, { headers: { accept: 'application/json' }, redirect: 'error', signal })
    if (!res.ok) throw new OidcError(`The identity provider ${base.host} did not return its settings (HTTP ${res.status}).`)
    doc = await readJson(res, `The identity provider ${base.host}`)
  } catch (e) {
    throw networkError(e, base.host)
  }
  if (typeof doc.issuer !== 'string' || trimSlash(doc.issuer) !== trimSlash(issuer)) {
    throw new OidcError(`The identity provider names another issuer (${String(doc.issuer)}) than the server (${issuer}).`)
  }
  return {
    issuer: doc.issuer,
    authorizationEndpoint: secureUrl(doc.authorization_endpoint, 'sign-in address'),
    tokenEndpoint: secureUrl(doc.token_endpoint, 'token address'),
    scopesSupported: Array.isArray(doc.scopes_supported) ? doc.scopes_supported.map(String) : undefined
  }
}

const b64url = (b: Buffer): string => b.toString('base64url')

/** Claims of a JWT. The signature is not checked: the token comes straight from the provider over TLS. */
function claims(jwt: string): Record<string, unknown> {
  try {
    const v = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')) as unknown
    if (v && typeof v === 'object') return v as Record<string, unknown>
  } catch {
    // reported below
  }
  throw new OidcError('The identity provider returned an ID token that cannot be read.')
}

function checkIdToken(jwt: string, p: Provider, clientId: string, nonce: string | null): void {
  const c = claims(jwt)
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud]
  if (typeof c.iss !== 'string' || trimSlash(c.iss) !== trimSlash(p.issuer)) throw new OidcError('The ID token was issued by another provider. The sign-in was stopped.')
  if (!aud.includes(clientId)) throw new OidcError('The ID token was issued for another application. The sign-in was stopped.')
  if (nonce !== null && c.nonce !== nonce) throw new OidcError('The ID token does not belong to this sign-in (wrong nonce). The sign-in was stopped.')
}

async function tokenRequest(p: Provider, params: Record<string, string>, fetcher: FetchLike, signal?: AbortSignal): Promise<Record<string, unknown>> {
  let res: Response
  let body: Record<string, unknown>
  try {
    res = await fetcher(p.tokenEndpoint.href, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(params).toString(),
      redirect: 'error',
      signal
    })
    body = await readJson(res, `The token address of ${p.tokenEndpoint.host}`)
  } catch (e) {
    throw networkError(e, p.tokenEndpoint.host)
  }
  if (!res.ok || body.error) {
    const why = [body.error, body.error_description].filter((x) => typeof x === 'string' && x).join(': ')
    throw new OidcError(`The identity provider refused the sign-in: ${why || `HTTP ${res.status}`}`, res.status < 500)
  }
  if (typeof body.access_token !== 'string' || !body.access_token) throw new OidcError('The identity provider returned no access token.')
  if (typeof body.token_type === 'string' && body.token_type.toLowerCase() !== 'bearer') throw new OidcError(`The identity provider returned a token of an unknown type (${body.token_type}).`)
  return body
}

function tokensOf(body: Record<string, unknown>, previous?: OidcTokens): OidcTokens {
  const seconds = Number(body.expires_in)
  return {
    accessToken: String(body.access_token),
    refreshToken: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : previous?.refreshToken,
    idToken: typeof body.id_token === 'string' ? body.id_token : undefined,
    expiresAt: Number.isFinite(seconds) && seconds > 0 ? Date.now() + seconds * 1000 : undefined
  }
}

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

function answerPage(res: ServerResponse, status: number, title: string, text: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
    connection: 'close'
  })
  res.end(
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
      `<body style="font:16px/1.5 system-ui,sans-serif;max-width:32em;margin:15vh auto;padding:0 1em"><h1 style="font-size:1.4em">${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></body></html>`
  )
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ port, host, exclusive: true }, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
}

/** Listens on the redirect address (`localhost`: IPv4 and, where there is one, IPv6). */
async function listenLoopback(redirect: URL, handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ port: number; close: () => void }> {
  const servers: Server[] = []
  const close = (): void => {
    for (const s of servers) {
      s.close()
      s.closeIdleConnections()
    }
  }
  const hosts = redirect.hostname === '[::1]' ? ['::1'] : redirect.hostname === '127.0.0.1' ? ['127.0.0.1'] : ['127.0.0.1', '::1']
  let port = redirect.port === '' ? 80 : Number(redirect.port)
  for (const [i, host] of hosts.entries()) {
    const s = createServer(handler)
    try {
      await listen(s, port, host)
      servers.push(s)
      port = (s.address() as AddressInfo).port
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      // A computer without IPv6 is fine; another program on the same port would receive the answer instead of the app.
      if (i > 0 && (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT')) continue
      close()
      if (code === 'EADDRINUSE') {
        throw new OidcError(`Port ${port} on this computer is in use, so the browser cannot return to Shardwise. Close the other program, or set another redirect address in the connection and at the identity provider.`)
      }
      if (code === 'EACCES') throw new OidcError(`Port ${port} on this computer cannot be used (not permitted). Set another redirect address in the connection and at the identity provider.`)
      throw new OidcError(`Could not wait for the browser on ${redirect.host}: ${(e as Error).message}`)
    }
  }
  return { port, close }
}

export interface BrowserSignIn {
  idp: IdpInfo
  redirectUri?: string
  username?: string
  fetch: FetchLike
  /** The app's safe way of opening an address in the system browser. */
  openExternal: (url: string) => void | Promise<void>
  signal?: AbortSignal
  /** Called once the browser was asked to open the sign-in page. */
  onBrowser?: (info: { host: string; url: string }) => void
}

/** Signs in with the system browser: authorization code with PKCE (S256), answered on a loopback address. */
export async function signInWithBrowser(o: BrowserSignIn): Promise<OidcTokens> {
  const redirect = parseRedirect(o.redirectUri)
  const p = await discover(o.idp.issuer, o.fetch, o.signal)
  const state = b64url(randomBytes(32))
  const nonce = b64url(randomBytes(32))
  const verifier = b64url(randomBytes(48))
  let settle: { resolve: (code: string) => void; reject: (e: Error) => void }
  const answer = new Promise<string>((resolve, reject) => (settle = { resolve, reject }))
  // The answer may fail (cancel) before it is awaited.
  answer.catch(() => {})

  const server = await listenLoopback(redirect, (req, res) => {
    const u = new URL(req.url ?? '/', 'http://localhost')
    if (req.method !== 'GET' || u.pathname !== redirect.pathname) return answerPage(res, 404, 'Nothing here', 'This address only receives the answer of a sign-in.')
    const q = u.searchParams
    // An answer that does not belong to this sign-in is ignored: the real one may still come.
    if (q.get('state') !== state) return answerPage(res, 400, 'Not the current sign-in', 'This answer does not belong to the sign-in Shardwise is waiting for. Start it again in Shardwise.')
    const iss = q.get('iss')
    const error = q.get('error')
    const code = q.get('code')
    if (iss && trimSlash(iss) !== trimSlash(p.issuer)) {
      answerPage(res, 400, 'Sign-in stopped', 'The answer came from another identity provider.')
      settle.reject(new OidcError('The answer came from another identity provider. The sign-in was stopped.'))
    } else if (error) {
      const why = q.get('error_description') || error
      answerPage(res, 200, 'Not signed in', `The identity provider said: ${why}`)
      settle.reject(new OidcError(error === 'access_denied' ? `The sign-in was declined: ${why}` : `The identity provider refused the sign-in: ${why}`, true))
    } else if (!code) {
      answerPage(res, 400, 'Not signed in', 'The identity provider sent no code.')
      settle.reject(new OidcError('The identity provider sent no code.'))
    } else {
      answerPage(res, 200, 'Back to Shardwise', 'The browser has done its part. You can close this page.')
      settle.resolve(code)
    }
  })

  const onAbort = (): void => settle.reject(new OidcError('The sign-in was cancelled.'))
  o.signal?.addEventListener('abort', onAbort, { once: true })
  if (o.signal?.aborted) onAbort()
  try {
    const target = new URL(redirect.href)
    if (redirect.port === '0') target.port = String(server.port)
    const redirectUri = target.href
    const scopes = new Set(['openid', ...(o.idp.requestScopes ?? [])])
    if (p.scopesSupported?.includes('offline_access')) scopes.add('offline_access')
    const url = new URL(p.authorizationEndpoint.href)
    const params: Record<string, string> = {
      response_type: 'code',
      client_id: o.idp.clientId,
      redirect_uri: redirectUri,
      scope: [...scopes].join(' '),
      state,
      nonce,
      code_challenge: b64url(createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256',
      ...(o.username ? { login_hint: o.username } : {})
    }
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
    if (!o.signal?.aborted) {
      await o.openExternal(url.href)
      o.onBrowser?.({ host: url.host, url: url.href })
    }
    const code = await answer
    const body = await tokenRequest(p, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: o.idp.clientId, code_verifier: verifier }, o.fetch, o.signal)
    if (typeof body.id_token !== 'string') throw new OidcError('The identity provider returned no ID token, so the sign-in cannot be checked.')
    checkIdToken(body.id_token, p, o.idp.clientId, nonce)
    return tokensOf(body)
  } finally {
    o.signal?.removeEventListener('abort', onAbort)
    server.close()
  }
}

/** New tokens for a refresh token, without the browser. */
export async function refreshTokens(idp: IdpInfo, previous: OidcTokens, fetcher: FetchLike, signal?: AbortSignal): Promise<OidcTokens> {
  const p = await discover(idp.issuer, fetcher, signal)
  const body = await tokenRequest(p, { grant_type: 'refresh_token', refresh_token: previous.refreshToken ?? '', client_id: idp.clientId }, fetcher, signal)
  // A refresh answer need not hold an ID token, nor its nonce.
  if (typeof body.id_token === 'string') checkIdToken(body.id_token, p, idp.clientId, null)
  return tokensOf(body, previous)
}

/** A token this close to its end is not handed out any more. */
const EXPIRY_MARGIN_MS = 30_000
/** After a failed or cancelled sign-in, background work of an open connection does not open the browser again at once. */
const RETRY_PAUSE_MS = 60_000

export interface OidcSessionOptions {
  redirectUri?: string
  useIdToken?: boolean
  fetch: FetchLike
  openExternal: BrowserSignIn['openExternal']
  onBrowser?: BrowserSignIn['onBrowser']
  /** Called when a browser sign-in has succeeded. */
  onDone?: () => void
}

/**
 * The sign-in of one open connection. Its tokens live here, in memory only, and are shared by every client of the
 * connection (the main one, shells, playground runs), so the browser opens once.
 */
export class OidcSession {
  private tokens?: OidcTokens
  private idpKey = ''
  private running?: { promise: Promise<OidcTokens>; abort: AbortController; waiting: number }
  private failed?: { at: number; error: Error }
  private closed = false

  constructor(private o: OidcSessionOptions) {}

  /** Stops a sign-in that waits for the browser and forgets the tokens. */
  close(): void {
    this.closed = true
    this.running?.abort.abort()
    this.tokens = undefined
  }

  /** The token callback of one client. Each client needs its own: asking again means its last token was refused. */
  callback(): (req: OidcRequest, signal?: AbortSignal) => Promise<OidcAnswer> {
    let given: string | undefined
    return async (req, signal) => {
      // Asking again without a refresh token: the driver starts over because the refreshed token was refused too.
      if (given !== undefined && !req.refreshToken && this.tokens && this.tokenOf(this.tokens) === given) this.tokens = undefined
      const t = await this.get(req, given, signal)
      given = this.tokenOf(t)
      return {
        accessToken: given,
        ...(t.expiresAt ? { expiresInSeconds: Math.max(1, Math.floor((t.expiresAt - Date.now()) / 1000)) } : {}),
        ...(t.refreshToken ? { refreshToken: t.refreshToken } : {})
      }
    }
  }

  private tokenOf(t: OidcTokens): string {
    if (!this.o.useIdToken) return t.accessToken
    if (!t.idToken) throw new OidcError('The identity provider returned no ID token.')
    return t.idToken
  }

  private async get(req: OidcRequest, refused: string | undefined, signal?: AbortSignal): Promise<OidcTokens> {
    if (this.closed) throw new OidcError('The connection was closed.')
    const idp = req.idpInfo
    if (!idp?.issuer || !idp.clientId) throw new OidcError('The server does not say which identity provider to use. Ask its administrator for the OIDC settings of people (not workloads).')
    const key = JSON.stringify([idp.issuer, idp.clientId])
    if (key !== this.idpKey) {
      this.idpKey = key
      this.tokens = undefined
    }
    const t = this.tokens
    const fresh = t && (t.expiresAt === undefined || t.expiresAt - Date.now() > EXPIRY_MARGIN_MS)
    if (t && fresh && (!this.o.useIdToken || t.idToken) && this.tokenOf(t) !== refused) return t
    if (!this.running) {
      if (this.failed && Date.now() - this.failed.at < RETRY_PAUSE_MS) throw new OidcError(`${this.failed.error.message} Reconnect to sign in again.`)
      const abort = new AbortController()
      const run = { promise: this.renew(idp, req.username, abort.signal), abort, waiting: 0 }
      this.running = run
      run.promise
        .then(
          (tokens) => {
            if (!this.closed) this.tokens = tokens
            this.failed = undefined
          },
          (error: Error) => (this.failed = { at: Date.now(), error })
        )
        .finally(() => (this.running = undefined))
    }
    return this.wait(this.running, signal)
  }

  /** Waits for the running sign-in; when every client has given up on it, it is stopped. */
  private async wait(run: NonNullable<OidcSession['running']>, signal?: AbortSignal): Promise<OidcTokens> {
    if (!signal) {
      run.waiting++
      return run.promise
    }
    run.waiting++
    let onAbort = (): void => {}
    const gaveUp = new Promise<never>((_, reject) => {
      onAbort = () => {
        reject(new OidcError('The sign-in took too long or was cancelled.'))
        if (--run.waiting <= 0) run.abort.abort()
      }
      signal.addEventListener('abort', onAbort, { once: true })
    })
    if (signal.aborted) onAbort()
    try {
      return await Promise.race([run.promise, gaveUp])
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  private async renew(idp: IdpInfo, username: string | undefined, signal: AbortSignal): Promise<OidcTokens> {
    const old = this.tokens
    if (old?.refreshToken) {
      try {
        const t = await refreshTokens(idp, old, this.o.fetch, signal)
        if (!this.o.useIdToken || t.idToken) return t
      } catch (e) {
        // Only a refusal (expired, revoked) needs the person again; an unreachable provider would not answer the browser either.
        if (!(e instanceof OidcError) || !e.refused) throw e
      }
      this.tokens = undefined
    }
    const t = await signInWithBrowser({ idp, username, redirectUri: this.o.redirectUri, fetch: this.o.fetch, openExternal: this.o.openExternal, onBrowser: this.o.onBrowser, signal })
    this.o.onDone?.()
    return t
  }
}
