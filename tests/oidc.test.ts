import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { createServer as createHttp } from 'http'
import type { Server as HttpServer } from 'http'
import { createServer as createTcp } from 'net'
import type { AddressInfo, Server as TcpServer, Socket } from 'net'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { BSON } from 'mongodb'
import { build } from 'rolldown'
import { newConnectionConfig } from '@shared/connection'
import type { ConnectionConfig, OidcConfig } from '@shared/connection'
import { OidcSession, parseRedirect, signInWithBrowser } from '../src/main/auth/oidc'
import { ConnectCancelled, ConnectionManager } from '../src/main/mongo/manager'
import { Playground } from '../src/main/playground/runner'
import { ShellSessions } from '../src/main/playground/shellSessions'

const CLIENT = 'shardwise-test'

/** A small identity provider on 127.0.0.1. `tweak` changes single answers, to play a broken or hostile one. */
class FakeIdp {
  server!: HttpServer
  issuer = ''
  /** Codes and what they were asked with. */
  private codes = new Map<string, URLSearchParams>()
  private refresh = new Set<string>()
  signIns = 0
  refreshes = 0
  tokenRequests: URLSearchParams[] = []
  expiresIn: number | undefined = 3600
  giveRefresh = true
  tweak: { nonce?: string; issuer?: string; aud?: string; noIdToken?: boolean; deny?: boolean; insecureToken?: boolean } = {}

  async start(): Promise<void> {
    this.server = createHttp((req, res) => {
      const u = new URL(req.url ?? '/', this.issuer)
      const json = (status: number, v: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(v))
      }
      if (u.pathname === '/.well-known/openid-configuration') {
        return json(200, {
          issuer: this.tweak.issuer ?? this.issuer,
          authorization_endpoint: `${this.issuer}/authorize`,
          token_endpoint: this.tweak.insecureToken ? 'http://idp.example.com/token' : `${this.issuer}/token`,
          scopes_supported: ['openid', 'offline_access']
        })
      }
      if (u.pathname === '/authorize') {
        const back = new URL(u.searchParams.get('redirect_uri')!)
        back.searchParams.set('state', u.searchParams.get('state')!)
        if (this.tweak.deny) {
          back.searchParams.set('error', 'access_denied')
          back.searchParams.set('error_description', 'Not for <you>')
        } else {
          const code = `code-${++this.signIns}`
          this.codes.set(code, u.searchParams)
          back.searchParams.set('code', code)
        }
        res.writeHead(302, { location: back.href })
        return res.end()
      }
      if (u.pathname === '/token' && req.method === 'POST') {
        let body = ''
        req.on('data', (c) => (body += c))
        req.on('end', () => {
          const p = new URLSearchParams(body)
          this.tokenRequests.push(p)
          let nonce: string | undefined
          if (p.get('grant_type') === 'refresh_token') {
            if (!this.refresh.delete(p.get('refresh_token')!)) return json(400, { error: 'invalid_grant', error_description: 'expired' })
            this.refreshes++
          } else {
            const asked = this.codes.get(p.get('code')!)
            this.codes.delete(p.get('code')!)
            const challenge = createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url')
            if (!asked || asked.get('code_challenge') !== challenge || asked.get('redirect_uri') !== p.get('redirect_uri')) return json(400, { error: 'invalid_grant' })
            nonce = asked.get('nonce')!
          }
          const n = this.tokenRequests.length
          const claims = { iss: this.issuer, aud: this.tweak.aud ?? CLIENT, nonce: this.tweak.nonce ?? nonce }
          const refresh = `refresh-${n}`
          if (this.giveRefresh) this.refresh.add(refresh)
          json(200, {
            token_type: 'Bearer',
            access_token: `access-${n}`,
            ...(this.expiresIn ? { expires_in: this.expiresIn } : {}),
            ...(this.giveRefresh ? { refresh_token: refresh } : {}),
            ...(this.tweak.noIdToken ? {} : { id_token: `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig` })
          })
        })
        return
      }
      json(404, {})
    })
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r))
    this.issuer = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  revokeRefresh(): void {
    this.refresh.clear()
  }

  stop(): Promise<void> {
    this.server.closeAllConnections()
    return new Promise((r) => this.server.close(() => r()))
  }
}

/** Plays the system browser: follows the redirects with plain HTTP requests. */
const browse = async (url: string): Promise<string> => (await fetch(url)).text()

const redirectUri = 'http://127.0.0.1:0/redirect'
let idp: FakeIdp
beforeEach(async () => {
  idp = new FakeIdp()
  await idp.start()
})
afterEach(() => idp.stop())

const info = (): { issuer: string; clientId: string } => ({ issuer: idp.issuer, clientId: CLIENT })

describe('browser sign-in', () => {
  const signIn = (o: Partial<Parameters<typeof signInWithBrowser>[0]> = {}): ReturnType<typeof signInWithBrowser> =>
    signInWithBrowser({ idp: info(), redirectUri, fetch, openExternal: (u) => void browse(u), ...o })

  it('gets tokens with PKCE, state and nonce', async () => {
    let opened = ''
    const t = await signIn({
      username: 'ann',
      idp: { ...info(), requestScopes: ['db'] },
      openExternal: (u) => {
        opened = u
        void browse(u)
      }
    })
    expect(t).toMatchObject({ accessToken: 'access-1', refreshToken: 'refresh-1' })
    expect(t.expiresAt! - Date.now()).toBeGreaterThan(3_500_000)
    const q = new URL(opened).searchParams
    expect(q.get('response_type')).toBe('code')
    expect(q.get('code_challenge_method')).toBe('S256')
    expect(q.get('login_hint')).toBe('ann')
    expect(q.get('scope')!.split(' ').sort()).toEqual(['db', 'offline_access', 'openid'])
    expect(q.get('state')!.length).toBeGreaterThan(30)
    expect(q.get('nonce')).not.toBe(q.get('state'))
    // The verifier itself never goes through the browser.
    expect(opened).not.toContain(idp.tokenRequests[0].get('code_verifier')!)
  })

  it('ignores an answer with a wrong state and still takes the right one', async () => {
    const status: number[] = []
    const t = await signIn({
      openExternal: (u) =>
        void (async () => {
          const back = new URL(new URL(u).searchParams.get('redirect_uri')!)
          status.push((await fetch(`${back.href}?code=evil&state=guess`)).status)
          status.push((await fetch(`${back.origin}/other?code=evil`)).status)
          await browse(u)
        })()
    })
    expect(status).toEqual([400, 404])
    expect(t.accessToken).toBe('access-1')
  })

  it('refuses an ID token of another sign-in, application or provider', async () => {
    idp.tweak = { nonce: 'other' }
    await expect(signIn()).rejects.toThrow(/wrong nonce/)
    idp.tweak = { aud: 'someone-else' }
    await expect(signIn()).rejects.toThrow(/another application/)
    idp.tweak = { noIdToken: true }
    await expect(signIn()).rejects.toThrow(/no ID token/)
    idp.tweak = { issuer: 'https://evil.example.com' }
    await expect(signIn()).rejects.toThrow(/another issuer/)
    idp.tweak = { insecureToken: true }
    await expect(signIn()).rejects.toThrow(/not an HTTPS address/)
  })

  it('reports a declined sign-in and escapes what the provider says', async () => {
    idp.tweak = { deny: true }
    let page = ''
    await expect(signIn({ openExternal: (u) => void browse(u).then((p) => (page = p)) })).rejects.toThrow('The sign-in was declined: Not for <you>')
    await expect.poll(() => page).toContain('Not for &#60;you&#62;')
  })

  it('can be cancelled while the browser is open, and frees its port', async () => {
    const abort = new AbortController()
    let back = ''
    const p = signIn({
      signal: abort.signal,
      openExternal: (u) => {
        back = new URL(u).searchParams.get('redirect_uri')!
        setTimeout(() => abort.abort(), 20)
      }
    })
    await expect(p).rejects.toThrow('The sign-in was cancelled.')
    await expect(fetch(back)).rejects.toThrow()
  })

  it('says when the redirect port is in use', async () => {
    const other = createTcp()
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r))
    const port = (other.address() as AddressInfo).port
    await expect(signIn({ redirectUri: `http://localhost:${port}/redirect` })).rejects.toThrow(new RegExp(`Port ${port} on this computer is in use`))
    await new Promise((r) => other.close(r))
  })

  it('says when the provider cannot be reached', async () => {
    await expect(signIn({ idp: { issuer: 'http://127.0.0.1:1', clientId: CLIENT } })).rejects.toThrow(/identity provider 127\.0\.0\.1:1 cannot be reached/)
    await expect(signIn({ idp: { issuer: 'http://idp.example.com', clientId: CLIENT } })).rejects.toThrow(/not an HTTPS address/)
  })

  it('takes loopback redirect addresses only', () => {
    expect(parseRedirect(undefined).href).toBe('http://localhost:27097/redirect')
    expect(parseRedirect(' http://127.0.0.1:9000/cb ').port).toBe('9000')
    for (const bad of ['https://localhost:1/x', 'http://example.com/x', 'http://localhost.example.com/', 'nonsense', 'http://localhost:1/x?y=1']) expect(() => parseRedirect(bad)).toThrow()
  })
})

describe('the sign-in of a connection', () => {
  const session = (): { s: OidcSession; opened: () => number } => {
    let n = 0
    const s = new OidcSession({
      redirectUri,
      fetch,
      openExternal: (u) => {
        n++
        void browse(u)
      }
    })
    return { s, opened: () => n }
  }

  it('opens the browser once for several clients', async () => {
    const { s, opened } = session()
    const [a, b] = await Promise.all([s.callback()({ idpInfo: info() }), s.callback()({ idpInfo: info() })])
    const c = await s.callback()({ idpInfo: info() })
    expect([a.accessToken, b.accessToken, c.accessToken]).toEqual(['access-1', 'access-1', 'access-1'])
    expect(Object.keys(a).sort()).toEqual(['accessToken', 'expiresInSeconds', 'refreshToken'])
    expect(opened()).toBe(1)
  })

  it('refreshes without the browser when a client asks again', async () => {
    const { s, opened } = session()
    const one = s.callback()
    const first = await one({ idpInfo: info() })
    const second = await one({ idpInfo: info(), refreshToken: first.refreshToken })
    expect(second.accessToken).toBe('access-2')
    expect([opened(), idp.refreshes]).toEqual([1, 1])
    // Another client gets the new token as well.
    expect((await s.callback()({ idpInfo: info() })).accessToken).toBe('access-2')
  })

  it('goes back to the browser when the refresh token is refused', async () => {
    const { s, opened } = session()
    const one = s.callback()
    const first = await one({ idpInfo: info() })
    idp.revokeRefresh()
    await one({ idpInfo: info(), refreshToken: first.refreshToken })
    expect(opened()).toBe(2)
  })

  it('does not reuse a token that is about to expire', async () => {
    idp.expiresIn = 10
    const { s } = session()
    await s.callback()({ idpInfo: info() })
    await s.callback()({ idpInfo: info() })
    expect(idp.refreshes).toBe(1)
  })

  it('does not open the browser again right after a failed sign-in', async () => {
    idp.tweak = { deny: true }
    const { s, opened } = session()
    await expect(s.callback()({ idpInfo: info() })).rejects.toThrow(/declined/)
    await expect(s.callback()({ idpInfo: info() })).rejects.toThrow(/Reconnect to sign in again/)
    expect(opened()).toBe(1)
  })

  it('forgets everything when the connection closes', async () => {
    const { s } = session()
    const one = s.callback()
    await one({ idpInfo: info() })
    s.close()
    await expect(one({ idpInfo: info() })).rejects.toThrow('The connection was closed.')
  })
})

/** Just enough of a MongoDB server to log in with MONGODB-OIDC. */
class FakeMongod {
  server!: TcpServer
  port = 0
  tokens: string[] = []
  accept: (jwt: string) => boolean = () => true
  /** Answers the next command with "log in again", once. */
  reauth = false
  private sockets = new Set<Socket>()

  constructor(private idpInfo: () => object) {}

  private reply(cmd: BSON.Document): BSON.Document {
    const name = Object.keys(cmd)[0].toLowerCase()
    if (name === 'hello' || name === 'ismaster') {
      return { ok: 1, isWritablePrimary: true, ismaster: true, helloOk: true, maxBsonObjectSize: 16777216, maxMessageSizeBytes: 48000000, maxWriteBatchSize: 100000, minWireVersion: 0, maxWireVersion: 25, logicalSessionTimeoutMinutes: 30 }
    }
    if (name === 'buildinfo') return { ok: 1, version: '8.0.0' }
    if (name === 'saslstart' || name === 'saslcontinue') {
      const payload = BSON.deserialize((cmd.payload as BSON.Binary).buffer)
      if (typeof payload.jwt !== 'string') return { ok: 1, conversationId: 1, done: false, payload: new BSON.Binary(BSON.serialize(this.idpInfo())) }
      this.tokens.push(payload.jwt)
      if (!this.accept(payload.jwt)) return { ok: 0, code: 18, codeName: 'AuthenticationFailed', errmsg: 'Authentication failed.' }
      return { ok: 1, conversationId: 1, done: true, payload: new BSON.Binary(new Uint8Array()) }
    }
    if (this.reauth) {
      this.reauth = false
      return { ok: 0, code: 391, codeName: 'ReauthenticationRequired', errmsg: 'Reauthentication required' }
    }
    return { ok: 1 }
  }

  async start(): Promise<void> {
    this.server = createTcp((s) => {
      this.sockets.add(s)
      s.on('error', () => {})
      let buf = Buffer.alloc(0)
      s.on('data', (d) => {
        buf = Buffer.concat([buf, d])
        while (buf.length >= 4 && buf.length >= buf.readInt32LE(0)) {
          const len = buf.readInt32LE(0)
          const msg = buf.subarray(0, len)
          buf = buf.subarray(len)
          const op = msg.readInt32LE(12)
          const query = op === 2004
          const start = query ? msg.indexOf(0, 20) + 9 : 21
          const doc = Buffer.from(BSON.serialize(this.reply(BSON.deserialize(msg.subarray(start, start + msg.readInt32LE(start))))))
          const head = Buffer.alloc(query ? 36 : 21)
          head.writeInt32LE(head.length + doc.length, 0)
          head.writeInt32LE(msg.readInt32LE(4), 8)
          head.writeInt32LE(query ? 1 : 2013, 12)
          if (query) head.writeInt32LE(1, 32)
          s.write(Buffer.concat([head, doc]))
        }
      })
    })
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r))
    this.port = (this.server.address() as AddressInfo).port
  }

  stop(): Promise<void> {
    for (const s of this.sockets) s.destroy()
    return new Promise((r) => this.server.close(() => r()))
  }
}

describe('connecting with OIDC', () => {
  let mongod: FakeMongod
  let worker = ''
  let opened = 0
  let mgr: ConnectionManager

  beforeAll(async () => {
    worker = resolve(__dirname, '../node_modules/.cache/shardwise-oidc-test/playgroundWorker.cjs')
    await build({
      input: resolve(__dirname, '../src/main/playground/worker.ts'),
      platform: 'node',
      external: (id) => !id.startsWith('.') && !id.startsWith('@shared') && !/^([A-Za-z]:)?[\\/]/.test(id),
      resolve: { alias: { '@shared': resolve(__dirname, '../src/shared') } },
      output: { file: worker, format: 'cjs', codeSplitting: false },
      logLevel: 'silent'
    })
  }, 60_000)

  beforeEach(async () => {
    mongod = new FakeMongod(info)
    await mongod.start()
    opened = 0
    mgr = new ConnectionManager(() => {}, {
      fetch,
      openExternal: (u) => {
        opened++
        void browse(u)
      }
    })
  })
  afterEach(async () => {
    await mgr.closeAll()
    await mongod.stop()
  })

  const cfg = (oidc: OidcConfig = { redirectUri }, p: Partial<ConnectionConfig> = {}): ConnectionConfig => ({
    ...newConnectionConfig(),
    id: 'c1',
    name: 'SSO',
    hosts: [{ host: '127.0.0.1', port: mongod.port }],
    directConnection: true,
    auth: { mechanism: 'MONGODB-OIDC', authSource: 'admin', oidc },
    ...p
  })

  it('signs in through the browser and reports the stage', async () => {
    const steps: string[] = []
    const r = await mgr.connect(cfg(), { progress: (s) => steps.push(`${s.name}:${s.state}${s.name === 'Sign in' && s.detail ? ` ${s.detail}` : ''}`) })
    expect(r.serverVersion).toBe('8.0.0')
    expect(opened).toBe(1)
    expect(mongod.tokens[0]).toBe('access-1')
    expect(steps).toContain(`Sign in:running Finish signing in at ${new URL(idp.issuer).host} in your browser`)
    expect(steps.indexOf('Sign in:ok')).toBeLessThan(steps.indexOf('Connect:ok'))
  })

  it('works for a raw connection string', async () => {
    const c = cfg({ redirectUri }, { mode: 'uri', uri: `mongodb://127.0.0.1:${mongod.port}/?directConnection=true&authMechanism=MONGODB-OIDC` })
    await mgr.connect(c)
    expect(mongod.tokens[0]).toBe('access-1')
  })

  it('uses the ID token when the connection says so', async () => {
    await mgr.connect(cfg({ redirectUri, useIdToken: true }))
    expect(mongod.tokens[0]).toMatch(/^e30\./)
  })

  it('shares the sign-in with scripts and shells, which run in their own threads', async () => {
    const { connId } = await mgr.connect(cfg())
    const pg = new Playground(mgr, () => {}, worker)
    const r = await pg.run({ runId: 'r1', connId, db: 'test', code: '1 + 1', language: 'javascript', timeoutMS: 20_000 })
    expect(r).toMatchObject({ ok: true, value: 2 })
    const shells = new ShellSessions(mgr, () => {}, worker)
    const id = await shells.open(connId, 'test')
    expect(await shells.evaluate(id, '2 + 3')).toMatchObject({ ok: true, value: 5 })
    await shells.close(id)
    expect(opened).toBe(1)
    expect(new Set(mongod.tokens)).toEqual(new Set(['access-1']))
  }, 60_000)

  it('reports a token the server refuses', async () => {
    mongod.accept = () => false
    await expect(mgr.connect(cfg())).rejects.toThrow(/Authentication failed/)
  })

  it('renews the token without the browser when the server asks for a new login', async () => {
    const { connId } = await mgr.connect(cfg())
    mongod.reauth = true
    await mgr.get(connId).db('admin').command({ ping: 1 })
    expect(mongod.tokens.at(-1)).toBe('access-2')
    expect([opened, idp.refreshes]).toEqual([1, 1])
  })

  it('stops waiting for the browser when the attempt is cancelled', async () => {
    const quiet = new ConnectionManager(() => {}, { fetch, openExternal: () => {} })
    const ctl = new AbortController()
    const p = quiet.connect(cfg(), { signal: ctl.signal, progress: (s) => s.name === 'Sign in' && ctl.abort() })
    await expect(p).rejects.toBeInstanceOf(ConnectCancelled)
  })

  it('sends the token to trusted servers only', async () => {
    const c = cfg({ redirectUri }, { hosts: [{ host: 'db.example.com', port: 1 }] })
    await expect(mgr.connect(c)).rejects.toThrow(/db\.example\.com:1 is not on the list of servers .* Trusted servers/)
    expect(opened).toBe(0)
  })

  it('never opens the browser for work nobody watches', async () => {
    await expect(mgr.connect(cfg(), { unattended: true })).rejects.toThrow('"SSO" signs in with the browser; open it in Shardwise and sign in there first.')
    expect(opened).toBe(0)
  })

  it('reads a token file for every login', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sw-oidc-'))
    const tokenFile = join(dir, 'token')
    try {
      await expect(mgr.connect(cfg({ flow: 'tokenFile', tokenFile }))).rejects.toThrow(/token file cannot be read/)
      writeFileSync(tokenFile, 'file-token\n')
      await mgr.connect(cfg({ flow: 'tokenFile', tokenFile }), { unattended: true })
      expect(mongod.tokens[0]).toBe('file-token')
      expect(opened).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
