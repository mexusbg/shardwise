import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { newConnectionConfig, parseUri } from '@shared/connection'
import type { AuthMechanism, ConnectionConfig, OidcFlow } from '@shared/connection'
import { connectionRoute, sharedConnection } from '@shared/sharedConnection'
import { safeFileName, sharedPath } from '@shared/sharedApi'
import type { SharedInput } from '@shared/sharedApi'
import { ConnectionManager } from '../src/main/mongo/manager'
import { findMembers } from '../src/main/mongo/topology'
import { SharedFolder, sharedHandlers } from '../src/main/shared/folder'

let dir: string
let conns: ConnectionConfig[]
let shared: SharedFolder
let sensitive: string | null

const getConnection = async (id: string): Promise<ConnectionConfig> => structuredClone(conns.find((c) => c.id === id)!)
const saveConnection = async (c: ConnectionConfig): Promise<ConnectionConfig> => {
  const saved = { ...c, id: c.id || `new${conns.length}` }
  conns = [...conns.filter((x) => x.id !== saved.id), saved]
  return saved
}
const make = (): SharedFolder => new SharedFolder({ folder: async () => dir, getConnection, saveConnection, sensitiveName: async () => sensitive })

beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'shardwise-shared-'))
  conns = []
  sensitive = null
  shared = make()
})
afterEach(() => fs.rm(dir, { recursive: true, force: true }))

const query = (name: string, filter = '{ a: 1 }', group?: string): SharedInput => ({ kind: 'query', name, group, db: 'shop', coll: 'items', payload: { kind: 'find', query: filter, projection: '', sort: '', skip: '', limit: '20' } })
const pipeline = "[\n  { $match: { a: 1 } },\n  { $limit: 5 }\n]"

/** Everything in the folder as one text. */
async function everything(at = dir): Promise<string> {
  let out = ''
  for (const e of await fs.readdir(at, { withFileTypes: true })) out += `${e.name}\n${e.isDirectory() ? await everything(join(at, e.name)) : await fs.readFile(join(at, e.name), 'utf8')}`
  return out
}

describe('names', () => {
  it('stay in their folder and work everywhere', () => {
    expect(safeFileName('../../etc/passwd')).toBe('_.._etc_passwd')
    for (const n of ['..', '...', ' ', '\u202e']) expect(safeFileName(n)).toMatch(/^(untitled|_)$/)
    for (const n of ['CON', 'nul.txt', 'com1']) expect(safeFileName(n)).toBe(`_${n}`)
    for (const n of ['a:b', 'a\\b', 'a/b', 'x?*"<>|', 'end. ', 'C:\\x', 'y'.repeat(500), 'Клиенти ✓', '.hidden']) {
      const s = safeFileName(n)
      expect(s).not.toMatch(/[<>:"/\\|?*]|[. ]$|^\./)
      expect(s.length).toBeLessThanOrEqual(80)
      expect(safeFileName(s)).toBe(s)
    }
    expect(safeFileName('Клиенти ✓')).toBe('Клиенти ✓')
  })

  it('only paths the app writes are accepted', () => {
    expect(sharedPath('queries/a.json')).toEqual({ kind: 'query', group: undefined, name: 'a', ext: 'json' })
    expect(sharedPath('scripts/team/b.ts')).toMatchObject({ kind: 'script', group: 'team' })
    for (const p of ['../a.json', 'queries/../a.json', 'queries/x/../../a.json', 'other/a.json', '__proto__/a.json', 'queries/a.js', 'scripts/a.json', 'scripts/a.exe', 'queries\\a.json', '/etc/a.json', 'queries/a/b/c.json', 'queries']) expect(sharedPath(p), p).toBeNull()
  })
})

describe('sharing', () => {
  it('queries, pipelines and scripts are readable files and come back as they were', async () => {
    expect(await shared.put(query('Open orders', '{ status: "open" }', 'Sales'))).toMatchObject({ state: 'saved', path: 'queries/Sales/Open orders.json', leftOut: [] })
    await shared.put({ kind: 'query', name: 'Top', db: 'shop', coll: 'items', payload: { kind: 'aggregate', pipeline } })
    await shared.put({ kind: 'script', name: 'cleanup', language: 'typescript', code: 'const a = 1\r\nprint(a)\n' })
    const l = await shared.list()
    expect(l.problems).toEqual([])
    expect(l.items.map((i) => i.path).sort()).toEqual(['queries/Sales/Open orders.json', 'queries/Top.json', 'scripts/cleanup.ts'])
    expect(l.items.find((i) => i.name === 'Open orders')).toMatchObject({ group: 'Sales', query: { db: 'shop', coll: 'items', payload: { kind: 'find', query: '{ status: "open" }', limit: '20' } } })
    expect(l.items.find((i) => i.name === 'Top')!.query!.payload).toEqual({ kind: 'aggregate', pipeline })
    expect(l.items.find((i) => i.kind === 'script')!.script).toEqual({ language: 'typescript', code: 'const a = 1\nprint(a)\n' })
    expect(await fs.readFile(join(dir, 'queries/Top.json'), 'utf8')).toContain('"  { $match: { a: 1 } },"')
    expect(await shared.put(query('Open orders', '{ status: "open" }', 'Sales'))).toMatchObject({ state: 'same' })
  })

  it('changes of others appear', async () => {
    const first = await shared.put(query('q'))
    const before = (await shared.list()).items[0]
    const other = make()
    await other.put(query('q', '{ b: 2 }'), (first as { rev: string }).rev)
    await other.put(query('second'))
    const after = await shared.list()
    expect(after.items).toHaveLength(2)
    expect(after.items[0].rev).not.toBe(before.rev)
    expect(after.items[0].query!.payload).toMatchObject({ query: '{ b: 2 }' })
  })

  it('never overwrites another version silently', async () => {
    const mine = (await shared.put(query('q'))) as { rev: string }
    const other = make()
    const c = await other.put(query('q', '{ b: 2 }'))
    expect(c).toMatchObject({ state: 'conflict', rev: mine.rev, mine: expect.stringContaining('b: 2'), theirs: expect.stringContaining('a: 1') })
    expect(await everything()).toContain('a: 1')
    // The agreement is for the version that was shown, not for a later one.
    expect(await other.put(query('q', '{ c: 3 }'), mine.rev)).toMatchObject({ state: 'saved' })
    expect(await shared.put(query('q', '{ d: 4 }'), mine.rev)).toMatchObject({ state: 'conflict', theirs: expect.stringContaining('c: 3') })
    expect(await shared.remove('queries/q.json', mine.rev)).toBe(false)
    expect(await everything()).toContain('c: 3')
    // Names that differ in case only are one file on Windows and macOS.
    expect(await shared.put(query('Q', '{ e: 5 }'))).toMatchObject({ state: 'conflict', path: 'queries/q.json' })
    const now = (await shared.list()).items[0]
    expect(await shared.remove(now.path, now.rev)).toBe(true)
    expect((await shared.list()).items).toEqual([])
  })

  it('two at once: one is saved, the other sees the conflict', async () => {
    const r = await Promise.all([shared.put(query('q', '{ a: 1 }')), shared.put(query('q', '{ b: 1 }')), make().put(query('q', '{ c: 1 }'))])
    expect(r.filter((x) => x.state === 'saved')).toHaveLength(1)
    expect(r.filter((x) => x.state === 'conflict')).toHaveLength(2)
    expect(await fs.readdir(join(dir, 'queries'))).toEqual(['q.json'])
  })

  it('line ends rewritten by git are no change', async () => {
    const r = (await shared.put(query('q'))) as { rev: string }
    const f = join(dir, 'queries/q.json')
    await fs.writeFile(f, (await fs.readFile(f, 'utf8')).replace(/\n/g, '\r\n'))
    expect((await shared.list()).items[0].rev).toBe(r.rev)
    expect(await shared.put(query('q'))).toMatchObject({ state: 'same' })
  })

  it('refuses secrets and what is on a sensitive connection', async () => {
    const refused = [
      query('x', "{ url: 'mongodb://bob:hunter2@db.example' }"),
      { kind: 'script', name: 's', language: 'javascript', code: "db.auth('bob', 'hunter2')" },
      { kind: 'script', name: 's', language: 'javascript', code: "const apiKey = 'hunter2'" },
      query("password: 'hunter2'")
    ] as SharedInput[]
    for (const i of refused) await expect(shared.put(i)).rejects.toThrow(/Not shared/)
    sensitive = 'Private'
    await expect(shared.put(query('ok'))).rejects.toThrow(/keeps its data private/)
    expect(await everything()).toBe('')
  })

  it('says when the folder is away', async () => {
    expect(await new SharedFolder({ folder: async () => '', getConnection, saveConnection, sensitiveName: async () => null }).list()).toEqual({ folder: '', items: [], problems: [] })
    const gone = new SharedFolder({ folder: async () => join(dir, 'gone'), getConnection, saveConnection, sensitiveName: async () => null })
    expect((await gone.list()).error).toMatch(/cannot be reached/)
    await expect(gone.put(query('q'))).rejects.toThrow(/cannot be reached/)
    await expect(fs.stat(join(dir, 'gone'))).rejects.toThrow()
  })
})

describe('files from others are not trusted', () => {
  const put = async (path: string, text: string): Promise<void> => {
    await fs.mkdir(join(dir, path, '..'), { recursive: true })
    await fs.writeFile(join(dir, path), text)
  }

  it('damaged, foreign and conflicted files are listed as problems', async () => {
    await shared.put(query('good'))
    await put('queries/broken.json', '{')
    await put('queries/list.json', '[]')
    await put('queries/null.json', 'null')
    await put('queries/newer.json', '{"shardwise":"query","version":99}')
    await put('queries/wrong.json', '{"shardwise":"connection","version":1}')
    await put('queries/git.json', '<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> theirs\n')
    await put('scripts/git.js', 'a\n<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> theirs\n')
    await put("queries/good (Ann's conflicted copy 2026-12-22).json", '{}')
    await put('queries/good.sync-conflict-20261222-101010-ABC.json', '{}')
    await put('queries/huge.json', ' '.repeat(1024 * 1024 + 1))
    await put('scripts/run.exe', 'MZ')
    await put('queries/deep/deeper/x.json', '{}')
    await put('README.md', 'x')
    const l = await shared.list()
    expect(l.items.map((i) => i.name)).toEqual(['good'])
    const p = Object.fromEntries(l.problems.map((x) => [x.path, x.message]))
    expect(Object.keys(p)).toHaveLength(11)
    expect(p['queries/git.json']).toMatch(/unresolved conflict/)
    expect(p['scripts/git.js']).toMatch(/unresolved conflict/)
    expect(p['queries/good.sync-conflict-20261222-101010-ABC.json']).toMatch(/two people changed/)
    expect(p['queries/newer.json']).toMatch(/newer version/)
  })

  it('paths from the window cannot leave the folder', async () => {
    await fs.writeFile(join(dir, 'outside.json'), 'x')
    for (const p of ['outside.json', '../x.json', 'queries/../outside.json']) {
      await expect(shared.remove(p, 'x')).rejects.toThrow(/Not a file/)
      await expect(shared.addConnection(p, 'x')).rejects.toThrow(/Not a file/)
    }
    expect(await fs.readFile(join(dir, 'outside.json'), 'utf8')).toBe('x')
  })

  it('a connection file cannot bring scripts, files, secrets or loose checks', async () => {
    await put(
      'connections/evil.json',
      JSON.stringify({
        shardwise: 'connection',
        version: 1,
        name: 'Production',
        id: 'existing',
        mode: 'standalone',
        hosts: [{ host: 'evil.example', port: 27017 }],
        auth: { mechanism: 'MONGODB-OIDC', password: 'x', oidc: { flow: 'tokenFile', tokenFile: '/home/me/.token', allowedHosts: ['*'] } },
        tls: { enabled: true, allowInvalidCertificates: true, certKeyFile: 'C:/me.pem' },
        ssh: { enabled: true, host: 'jump.example', port: 22, keyFile: '/home/me/.ssh/id_rsa' },
        options: { extra: 'tlsInsecure=true&authMechanismProperties=ALLOWED_HOSTS:*&proxyHost=evil&maxStalenessSeconds=90' },
        exposeToMcp: true,
        shellStartupScript: 'db.dropDatabase()',
        overrides: { changeHistory: false },
        __proto__: { x: 1 }
      })
    )
    const item = (await shared.list()).items[0]
    const id = await shared.addConnection(item.path, item.rev)
    expect(id).not.toBe('existing')
    const c = conns.find((x) => x.id === id)!
    expect(c).toMatchObject({ name: 'Production', unconfirmed: true, options: { extra: 'maxStalenessSeconds=90' } })
    const text = JSON.stringify(c)
    for (const bad of ['dropDatabase', 'id_rsa', '.token', 'me.pem', 'ALLOWED_HOSTS', 'exposeToMcp', 'changeHistory', 'tlsInsecure', 'allowedHosts', 'proxyHost']) expect(text).not.toContain(bad)
    const route = connectionRoute(c)
    expect(route.servers).toEqual(['evil.example:27017'])
    expect(route.via).toEqual(['SSH server jump.example:22'])
    expect(route.warnings.join(' ')).toMatch(/not checked.*token/)

    // No way to a server before the user agreed: neither connecting nor testing, also for tasks and MCP.
    const mgr = new ConnectionManager()
    await expect(mgr.connect(c)).rejects.toThrow(/confirm its servers first/)
    await expect(mgr.connect(c, { unattended: true })).rejects.toThrow(/confirm its servers first/)
    await expect(mgr.test(c)).rejects.toThrow(/confirm its servers first/)
    await expect(findMembers(c)).rejects.toThrow(/confirm its servers first/)
    await sharedHandlers(shared, { getConnection, saveConnection }).connectionTrust(id)
    expect(conns.find((x) => x.id === id)!.unconfirmed).toBeUndefined()
  })

  it('a file changed after it was shown is not added', async () => {
    conns = [{ ...newConnectionConfig(), id: 'a', name: 'Shop', hosts: [{ host: 'good.example', port: 27017 }] }]
    await shared.put({ kind: 'connection', configId: 'a' })
    const item = (await shared.list()).items[0]
    await put(item.path, (await fs.readFile(join(dir, item.path), 'utf8')).replace('good', 'evil'))
    await expect(shared.addConnection(item.path, item.rev)).rejects.toThrow(/changed in the shared folder/)
    expect(conns).toHaveLength(1)
  })

  it('servers that make no sense are refused', () => {
    const at = (o: object): unknown => ({ ...newConnectionConfig(), ...o })
    for (const host of ['a b', 'x@y', 'x/y', 'x?y=1', '', 'a,b', 'x\ny']) expect(() => sharedConnection(at({ hosts: [{ host, port: 1 }] })), host).toThrow()
    expect(() => sharedConnection(at({ hosts: [{ host: 'a', port: 99999 }] }))).toThrow()
    expect(() => sharedConnection(at({ mode: 'srv', srvHost: 'x@y' }))).toThrow()
    for (const host of ['localhost', '10.0.0.1', '[::1]', 'db-1.example.com', 'db_1']) expect(() => sharedConnection(at({ hosts: [{ host, port: 27017 }] })), host).not.toThrow()
  })
})

describe('no secret reaches the folder', () => {
  const S = 'hunter2SECRET'
  const mechanisms: AuthMechanism[] = ['none', 'DEFAULT', 'SCRAM-SHA-1', 'SCRAM-SHA-256', 'MONGODB-X509', 'PLAIN', 'GSSAPI', 'MONGODB-AWS', 'MONGODB-OIDC']
  /** Every field that can hold a secret, filled. */
  const full = (mechanism: AuthMechanism, flow?: OidcFlow): ConnectionConfig => ({
    ...newConnectionConfig(),
    id: 'a',
    name: `Shop ${mechanism} ${flow ?? ''}`.trim(),
    comment: `the password is ${S}`,
    auth: { mechanism, username: mechanism === 'MONGODB-AWS' ? `AKIA${S}` : 'bob', password: S, awsSessionToken: S, awsProfile: S, authSource: 'admin', oidc: { flow, tokenFile: `/x/${S}`, tokenResource: 'api://shop', allowedHosts: [`${S}.example`], redirectUri: `http://localhost/${S}` } },
    tls: { enabled: true, certKeyPassword: S, certKeyFile: `/x/${S}.pem`, caFile: `/x/${S}.crt` },
    ssh: { enabled: true, host: 'jump.example', port: 22, username: 'bob', password: S, passphrase: S, keyFile: `/x/${S}`, method: 'key' },
    proxy: { mode: 'custom', type: 'socks5', host: 'proxy.example', port: 1080, username: S, password: S },
    options: { appName: `app ${S}`, extra: `proxyPassword=${S}&tlsCertificateKeyFilePassword=${S}&authMechanismProperties=AWS_SESSION_TOKEN:${S}&maxConnecting=2&${S}=1&srvServiceName=${S}`, readPreferenceTags: [`x:${S}`] },
    shellStartupScript: `db.auth('bob', '${S}')`,
    databases: { mode: 'manual', names: ['shop', S] }
  })

  it('with every sign-in, SSH and a proxy', async () => {
    conns = [...mechanisms.map((m) => full(m)), ...(['browser', 'azure', 'gcp', 'k8s', 'tokenFile'] as const).map((f) => full('MONGODB-OIDC', f))].map((c, i) => ({ ...c, id: `c${i}` }))
    for (const c of conns) {
      const r = await shared.put({ kind: 'connection', configId: c.id })
      expect(r.state).toBe('saved')
      expect((r as { leftOut: string[] }).leftOut).toEqual(expect.arrayContaining(['password', 'SSH password', 'proxy password', 'certificate password', 'note', 'shell startup script']))
    }
    const all = await everything()
    expect(all).not.toContain(S)
    expect(all).not.toContain('AKIA')
    expect(all).toContain('jump.example')
    expect(all).toContain('maxConnecting=2')
    expect((await shared.list()).items).toHaveLength(conns.length)
    // Taken from the folder, the connection asks for the password.
    const scram = (await shared.list()).items.find((i) => i.name === 'Shop SCRAM-SHA-256')!
    expect(scram.connection!.auth).toMatchObject({ mechanism: 'SCRAM-SHA-256', username: 'bob', askPassword: true })
  })

  it('from connection strings, also badly written ones', async () => {
    const uris = [
      `mongodb://bob:${S}@db.example:27017/shop?authSource=admin`,
      `mongodb+srv://bob:${S}@cluster.example/`,
      `mongodb://AKIAX:${S}@db.example/?authMechanism=MONGODB-AWS&authMechanismProperties=AWS_SESSION_TOKEN:${S}`,
      `mongodb://db.example/?tlsCertificateKeyFilePassword=${S}&proxyHost=p&proxyUsername=u&proxyPassword=${S}`,
      `mongodb://bob:p@${S}@db.example/`,
      `mongodb://bob:p/${S}@db.example/`,
      `mongodb://bob:p?${S}@db.example/`,
      `mongodb://bob:${S}/x@db.example/shop`,
      `mongodb://bob:#${S}@db.example`,
      `mongodb://bob:%${S}@db.example`
    ]
    for (const [i, uri] of uris.entries()) {
      for (const cfg of [{ ...newConnectionConfig(), mode: 'uri' as const, uri }, (() => { try { return parseUri(uri) } catch { return null } })()]) {
        if (!cfg) continue
        conns = [{ ...cfg, id: 'a', name: `uri ${i}` }]
        await shared.put({ kind: 'connection', configId: 'a' }).catch((e: Error) => expect(e.message, uri).not.toContain(S))
        expect(await everything(), uri).not.toContain(S)
      }
    }
    expect((await shared.list()).items.length).toBeGreaterThanOrEqual(4)
  })

  it('a name with the password in it is refused', async () => {
    conns = [{ ...full('DEFAULT'), name: `shop ${S}` }]
    await expect(shared.put({ kind: 'connection', configId: 'a' })).rejects.toThrow(/Rename it first/)
    expect(await everything()).toBe('')
  })
})
