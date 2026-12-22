import { createHash, randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import type { Dirent, Stats } from 'fs'
import { join } from 'path'
import type { QueryPayload } from '@shared/api'
import type { ConnectionConfig } from '@shared/connection'
import { secretIn } from '@shared/secretText'
import { SHARED_FOLDERS, safeFileName, sharedPath } from '@shared/sharedApi'
import type { SharedApi, SharedInput, SharedItem, SharedListing, SharedPutResult } from '@shared/sharedApi'
import { sharedConnection } from '@shared/sharedConnection'
import { SensitiveError } from '../sensitive'

const MAX_BYTES = 1024 * 1024
const MAX_FILES = 3000
const FORMAT = 1
const CONFLICT_MARKS = /^(?:<{7}|>{7}) /m
/** Copies that sync programs and git leave next to a file two people changed. */
const CONFLICT_COPY = /(?:conflicted copy|sync-conflict-\d|\.orig$|\bconflict(?:ed)?\b.*\d{4}-\d{2}-\d{2})/i

export interface SharedOptions {
  folder: () => Promise<string>
  /** With its secrets, so they can be recognised and kept out. */
  getConnection: (id: string) => Promise<ConnectionConfig>
  saveConnection: (c: ConnectionConfig) => Promise<ConnectionConfig>
  /** Name of the saved or open connection when it is in sensitive-data mode. */
  sensitiveName: (o: { configId?: string; connId?: string }) => Promise<string | null>
}

/** Git on Windows may rewrite line ends: that is no change. */
const unix = (text: string): string => text.replace(/\r\n/g, '\n')
const revOf = (text: string): string => createHash('sha256').update(text).digest('hex')
const isMissing = (e: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes(String((e as NodeJS.ErrnoException)?.code))
/** Long texts as one line per array element: readable, and git shows what changed. */
const lines = (s: string): string | string[] => (s.includes('\n') ? s.split(/\r?\n/) : s)
const unlines = (v: unknown): string => (typeof v === 'string' ? v : Array.isArray(v) && v.every((x) => typeof x === 'string') ? v.join('\n') : '')

function queryFile(q: Extract<SharedInput, { kind: 'query' }>): string {
  const p = q.payload
  const body = p.kind === 'aggregate' ? { pipeline: lines(p.pipeline) } : { query: lines(p.query), projection: lines(p.projection), sort: lines(p.sort), skip: p.skip, limit: p.limit, ...(p.collation !== undefined ? { collation: p.collation } : {}) }
  return `${JSON.stringify({ shardwise: 'query', version: FORMAT, name: q.name.trim(), database: q.db, collection: q.coll, kind: p.kind, ...body }, null, 2)}\n`
}

const connectionFile = (c: ConnectionConfig): string => {
  const { id: _id, ...rest } = c
  return `${JSON.stringify({ shardwise: 'connection', version: FORMAT, ...rest }, null, 2)}\n`
}

function readQuery(o: Record<string, unknown>): SharedItem['query'] {
  const db = typeof o.database === 'string' ? o.database : ''
  const coll = typeof o.collection === 'string' ? o.collection : ''
  let payload: QueryPayload
  if (o.kind === 'aggregate') payload = { kind: 'aggregate', pipeline: unlines(o.pipeline) }
  else if (o.kind === 'find') {
    const digits = (v: unknown): string => (typeof v === 'string' && /^\d{0,12}$/.test(v) ? v : '')
    payload = { kind: 'find', query: unlines(o.query), projection: unlines(o.projection), sort: unlines(o.sort), skip: digits(o.skip), limit: digits(o.limit), ...(typeof o.collation === 'string' ? { collation: o.collation } : {}) }
  } else throw new Error('Neither a find nor an aggregation')
  return { db, coll, payload }
}

/** What a file holds; throws with a reason the user can read. */
export function readItem(path: string, text: string, modifiedAt: Date): SharedItem {
  const at = sharedPath(path)
  if (!at) throw new Error('Not a file name Shardwise writes')
  if (CONFLICT_MARKS.test(text)) throw new Error('Holds an unresolved conflict of git: choose one version in the file')
  if (text.includes('\u0000')) throw new Error('Not a text file')
  const base = { kind: at.kind, path, group: at.group, rev: revOf(text), modifiedAt }
  if (at.kind === 'script') return { ...base, name: at.name, script: { language: at.ext === 'ts' ? 'typescript' : 'javascript', code: text } }
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, '')) as Record<string, unknown>
  } catch {
    throw new Error('Not valid JSON')
  }
  if (!raw || typeof raw !== 'object' || raw.shardwise !== at.kind) throw new Error('Not a shared item of Shardwise')
  if (raw.version !== FORMAT) throw new Error('Written by a newer version of Shardwise')
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 200) : at.name
  if (at.kind === 'query') return { ...base, name, query: readQuery(raw) }
  return { ...base, name, connection: sharedConnection(raw).config }
}

export class SharedFolder {
  /** Parsed files by path, reused while size and time stay the same. */
  private cache = new Map<string, { stamp: string; item?: SharedItem; problem?: string }>()
  /** One write at a time, so two of our own cannot pass the check together. */
  private writing: Promise<unknown> = Promise.resolve()

  constructor(private o: SharedOptions) {}

  private async root(): Promise<string> {
    const folder = await this.o.folder()
    if (!folder) throw new Error('No shared folder is set')
    const s = await fs.stat(folder).catch(() => null)
    if (!s?.isDirectory()) throw new Error(`The shared folder cannot be reached: ${folder}`)
    return folder
  }

  async list(): Promise<SharedListing> {
    const folder = await this.o.folder()
    const out: SharedListing = { folder, items: [], problems: [] }
    if (!folder) return out
    try {
      await this.root()
    } catch (e) {
      return { ...out, error: (e as Error).message }
    }
    const files: string[] = []
    /** Links are not followed: they could lead out of the folder. */
    const scan = async (dir: string, deep: boolean): Promise<void> => {
      let entries: Dirent[]
      try {
        entries = await fs.readdir(join(folder, dir), { withFileTypes: true })
      } catch (e) {
        if (!isMissing(e)) out.problems.push({ path: dir, message: `Cannot be read: ${(e as Error).message}` })
        return
      }
      for (const e of entries) {
        if (e.name.startsWith('.') || e.name.endsWith('.tmp')) continue
        if (e.isDirectory() && deep) await scan(`${dir}/${e.name}`, false)
        else if (e.isFile()) files.push(`${dir}/${e.name}`)
      }
    }
    for (const dir of Object.values(SHARED_FOLDERS)) await scan(dir, true)
    if (files.length > MAX_FILES) out.problems.push({ path: '', message: `Only the first ${MAX_FILES} of ${files.length} files are shown` })
    const seen = new Set<string>()
    for (const path of files.slice(0, MAX_FILES)) {
      seen.add(path)
      const r = await this.read(folder, path)
      if (r.item) out.items.push(r.item)
      if (r.problem) out.problems.push({ path, message: r.problem })
    }
    for (const k of this.cache.keys()) if (!seen.has(k)) this.cache.delete(k)
    out.items.sort((a, b) => (a.group ?? '').localeCompare(b.group ?? '') || a.name.localeCompare(b.name, undefined, { numeric: true }))
    return out
  }

  private async read(folder: string, path: string): Promise<{ item?: SharedItem; problem?: string }> {
    if (CONFLICT_COPY.test(path)) return { problem: 'A second version made by a sync program or git, because two people changed the item. Compare it with the original and delete one' }
    if (!sharedPath(path)) return { problem: 'Not a file name Shardwise writes' }
    try {
      const s = await fs.lstat(join(folder, path))
      const stamp = `${s.size}:${s.mtimeMs}:${s.ctimeMs}`
      const hit = this.cache.get(path)
      if (hit?.stamp === stamp) return hit
      if (!s.isFile()) return {}
      if (s.size > MAX_BYTES) return { problem: 'Larger than 1 MB' }
      const text = unix(await fs.readFile(join(folder, path), 'utf8'))
      let r: { item?: SharedItem; problem?: string }
      try {
        r = { item: readItem(path, text, s.mtime) }
      } catch (e) {
        r = { problem: (e as Error).message }
      }
      this.cache.set(path, { stamp, ...r })
      return r
    } catch (e) {
      // Deleted or replaced while the list was read: the next one has it right.
      return isMissing(e) ? {} : { problem: `Cannot be read: ${(e as Error).message}` }
    }
  }

  /** The text of an item, its name and what was left out. Refuses anything that looks like a secret. */
  private async compose(i: SharedInput): Promise<{ name: string; ext: string; text: string; leftOut: string[] }> {
    if (i.kind === 'connection') {
      const cfg = await this.o.getConnection(i.configId)
      const { config, leftOut } = sharedConnection(cfg)
      if (config.name !== cfg.name.trim()) throw new Error('The name of this connection looks like it holds a password. Rename it first')
      const text = connectionFile(config)
      const found = secretIn(text)
      if (found) throw new Error(`Not shared: the connection seems to hold ${found}`)
      return { name: config.name, ext: 'json', text, leftOut }
    }
    const name = i.name.trim()
    if (!name) throw new Error('A shared item needs a name')
    const priv = await this.o.sensitiveName(i.kind === 'query' ? { configId: i.configId } : { connId: i.connId })
    if (priv) throw new SensitiveError(priv, 'sharing its queries and scripts')
    const texts = i.kind === 'script' ? [i.code] : i.payload.kind === 'aggregate' ? [i.payload.pipeline] : [i.payload.query, i.payload.projection, i.payload.sort, i.payload.collation ?? '']
    for (const t of [name, i.group ?? '', ...texts]) {
      const found = secretIn(t)
      if (found) throw new Error(`Not shared: "${name}" seems to hold ${found}. Everyone who can read the folder would see it`)
    }
    if (i.kind === 'script') return { name, ext: i.language === 'typescript' ? 'ts' : 'js', text: unix(i.code), leftOut: [] }
    return { name, ext: 'json', text: unix(queryFile(i)), leftOut: [] }
  }

  put(i: SharedInput, replace?: string): Promise<SharedPutResult> {
    return this.exclusive(async () => {
      const { name, ext, text, leftOut } = await this.compose(i)
      if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('Too large to share (over 1 MB)')
      const root = await this.root()
      const group = i.group?.trim() ? safeFileName(i.group) : ''
      const dir = [SHARED_FOLDERS[i.kind], ...(group ? [group] : [])].join('/')
      await this.makeDir(root, dir)
      const file = safeFileName(name) + '.' + ext
      // The same name in other case is the same file on Windows and macOS.
      const same = (await fs.readdir(join(root, dir))).find((f) => f.normalize('NFC').toLowerCase() === file.toLowerCase())
      const path = `${dir}/${same ?? file}`
      const now = await this.current(root, path)
      if (now?.text === text) return { state: 'same', path }
      const conflict = (n: { text: string; modifiedAt: Date }): SharedPutResult => ({ state: 'conflict', path, rev: revOf(n.text), modifiedAt: n.modifiedAt, mine: text, theirs: n.text })
      if (now && revOf(now.text) !== replace) return conflict(now)
      const tmp = join(root, dir, `.${randomUUID()}.tmp`)
      try {
        await fs.writeFile(tmp, text, { encoding: 'utf8', flag: 'wx' })
        if (now) {
          // Once more right before it is replaced: somebody may have saved meanwhile.
          const again = await this.current(root, path)
          if (again && again.text !== now.text) return conflict(again)
          await fs.rename(tmp, join(root, path))
        } else {
          try {
            // Fails when the file appeared meanwhile, unlike a rename.
            await fs.copyFile(tmp, join(root, path), fs.constants.COPYFILE_EXCL)
          } catch (e) {
            const other = (e as NodeJS.ErrnoException).code === 'EEXIST' ? await this.current(root, path) : null
            if (other) return conflict(other)
            throw e
          }
        }
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => {})
      }
      return { state: 'saved', path, rev: revOf(text), leftOut }
    })
  }

  remove(path: string, rev: string): Promise<boolean> {
    return this.exclusive(async () => {
      const root = await this.root()
      const now = await this.current(root, this.checked(path))
      if (!now) return true
      if (revOf(now.text) !== rev) return false
      await fs.rm(join(root, path))
      return true
    })
  }

  async addConnection(path: string, rev: string): Promise<string> {
    const root = await this.root()
    const now = await this.current(root, this.checked(path))
    if (!now || revOf(now.text) !== rev) throw new Error('This connection changed in the shared folder. Look at it again before you add it')
    const item = readItem(path, now.text, now.modifiedAt)
    if (!item.connection) throw new Error('Not a connection')
    const saved = await this.o.saveConnection({ ...item.connection, name: item.name, id: '', unconfirmed: true })
    return saved.id
  }

  private checked(path: string): string {
    if (!sharedPath(path)) throw new Error('Not a file of the shared folder')
    return path
  }

  private async current(root: string, path: string): Promise<{ text: string; modifiedAt: Date } | null> {
    let s: Stats
    try {
      s = await fs.lstat(join(root, path))
    } catch (e) {
      if (isMissing(e)) return null
      throw e
    }
    if (!s.isFile()) throw new Error(`${path} is not a normal file`)
    if (s.size > MAX_BYTES) throw new Error(`${path} is larger than 1 MB`)
    return { text: unix(await fs.readFile(join(root, path), 'utf8')), modifiedAt: s.mtime }
  }

  /** Creates the sub-folders; a link in their place is refused. */
  private async makeDir(root: string, dir: string): Promise<void> {
    let at = root
    for (const part of dir.split('/')) {
      at = join(at, part)
      await fs.mkdir(at).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'EEXIST') throw e
      })
      if (!(await fs.lstat(at)).isDirectory()) throw new Error(`${at} is not a normal folder`)
    }
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.writing.then(fn, fn)
    this.writing = p.catch(() => {})
    return p
  }
}

type Handlers = { [K in keyof SharedApi]: (...args: Parameters<SharedApi[K]>) => Promise<ReturnType<SharedApi[K]>> | ReturnType<SharedApi[K]> }

export function sharedHandlers(s: SharedFolder, o: Pick<SharedOptions, 'getConnection' | 'saveConnection'>): Handlers {
  return {
    sharedList: () => s.list(),
    sharedPut: (item, replace) => s.put(item, replace),
    sharedDelete: (path, rev) => s.remove(path, rev),
    sharedAddConnection: (path, rev) => s.addConnection(path, rev),
    connectionTrust: async (id) => {
      const { unconfirmed: _u, ...c } = await o.getConnection(id)
      await o.saveConnection(c)
    }
  }
}
