import { closeSync, promises as fs, rmSync, readdirSync } from 'fs'
import type { FileHandle } from 'fs/promises'
import { randomUUID } from 'crypto'
import { tmpdir } from 'os'
import { join } from 'path'
import type { UnpairedReason } from '@shared/compareApi'
import type { Val } from './raw'

/*
 * What a comparison remembers about each document that differs: ids, match values, fingerprints and the names of
 * the changed fields, never the documents themselves. Records sit in memory until all comparisons together use
 * MEMORY_LIMIT; the oldest then move to a temporary file that is deleted with the comparison.
 */

export interface Rec {
  /** `_id` on each side; null when the document is not there (or has none, as in some views). */
  sourceId: Val | null
  targetId: Val | null
  /** Match values; empty when `_id` is the only match field. */
  key: Val[]
  /** SHA-1 of each side's bytes. */
  sourceHash: Buffer | null
  targetHash: Buffer | null
  sourceSize: number
  targetSize: number
  /** Number of differences. */
  total: number
  /** Changed fields as ids of the comparison's field dictionary. */
  paths: number[]
  outsideFilter: boolean
  idOnly: boolean
  orderOnly: boolean
  /** Left over from a group with several documents on both sides: its match values do not tell whether it exists. */
  grouped: boolean
  /** Left over from such a group: its documents on each side (source, target) when compared. */
  group?: [number, number]
  /** Not paired: documents per side in `sourceSize` / `targetSize`. */
  reason: UnpairedReason | null
}

const REASONS: (UnpairedReason | null)[] = [null, 'duplicates', 'list', 'unreadable']
const HASH = 20
const NONE = Buffer.alloc(0)

function encode(r: Rec): Buffer {
  const vals: (Val | null)[] = [r.sourceId, r.targetId, ...r.key]
  const size = 4 + 1 + 1 + 4 + 4 + 4 + 2 * HASH + 1 + vals.reduce((n, v) => n + 5 + (v ? v.end - v.at : 0), 0) + 4 + 4 * r.paths.length + (r.grouped ? 8 : 0)
  const b = Buffer.allocUnsafe(size)
  let i = b.writeUInt32LE(size, 0)
  b[i++] = (r.outsideFilter ? 1 : 0) | (r.idOnly ? 2 : 0) | (r.orderOnly ? 4 : 0) | (r.sourceHash ? 8 : 0) | (r.targetHash ? 16 : 0) | (r.sourceId ? 32 : 0) | (r.targetId ? 64 : 0) | (r.grouped ? 128 : 0)
  b[i++] = REASONS.indexOf(r.reason)
  i = b.writeUInt32LE(r.total, i)
  i = b.writeUInt32LE(r.sourceSize, i)
  i = b.writeUInt32LE(r.targetSize, i)
  ;(r.sourceHash ?? NONE).copy(b, i)
  ;(r.targetHash ?? NONE).copy(b, i + HASH)
  i += 2 * HASH
  b[i++] = r.key.length
  for (const v of vals) {
    b[i++] = v?.type ?? 0
    i = b.writeUInt32LE(v ? v.end - v.at : 0, i)
    if (v) i += v.buf.copy(b, i, v.at, v.end)
  }
  i = b.writeUInt32LE(r.paths.length, i)
  for (const p of r.paths) i = b.writeUInt32LE(p, i)
  if (r.grouped) for (const n of r.group ?? [0, 0]) i = b.writeUInt32LE(n, i)
  return b
}

function decode(b: Buffer, at: number): Rec {
  let i = at + 4
  const flags = b[i++]
  const reason = REASONS[b[i++]] ?? null
  const total = b.readUInt32LE(i)
  const sourceSize = b.readUInt32LE(i + 4)
  const targetSize = b.readUInt32LE(i + 8)
  i += 12
  const sourceHash = flags & 8 ? b.subarray(i, i + HASH) : null
  const targetHash = flags & 16 ? b.subarray(i + HASH, i + 2 * HASH) : null
  i += 2 * HASH
  const keys = b[i++]
  const val = (): Val => {
    const type = b[i]
    const len = b.readUInt32LE(i + 1)
    const v = { type, buf: b, at: i + 5, end: i + 5 + len }
    i = v.end
    return v
  }
  const s = val()
  const t = val()
  const key: Val[] = []
  for (let k = 0; k < keys; k++) key.push(val())
  const n = b.readUInt32LE(i)
  const paths: number[] = []
  for (let k = 0; k < n; k++) paths.push(b.readUInt32LE(i + 4 + 4 * k))
  i += 4 + 4 * n
  const group: [number, number] | null = flags & 128 ? [b.readUInt32LE(i), b.readUInt32LE(i + 4)] : null
  return {
    sourceId: flags & 32 ? s : null,
    targetId: flags & 64 ? t : null,
    key,
    sourceHash,
    targetHash,
    sourceSize,
    targetSize,
    total,
    paths,
    outsideFilter: !!(flags & 1),
    idOnly: !!(flags & 2),
    orderOnly: !!(flags & 4),
    grouped: !!(flags & 128),
    ...(group && (group[0] || group[1]) && { group }),
    reason
  }
}

const CHUNK = 256 * 1024
export const MEMORY_LIMIT = 32 * 1024 * 1024

interface Chunk {
  /** Position of the chunk's first record. */
  first: number
  count: number
  bytes: Buffer | null
  /** Place in the file once moved there. */
  at: number
  length: number
  file: SpillFile
}

/** Temporary files of this process live in one folder, which the next start removes if a crash left it. */
const PREFIX = 'shardwise-compare-'
let folder: Promise<string> | null = null
let folderPath: string | null = null
function tempFolder(): Promise<string> {
  folder ??= (async () => {
    for (const name of await fs.readdir(tmpdir()).catch(() => [] as string[])) {
      const pid = name.startsWith(PREFIX) ? Number(name.slice(PREFIX.length).split('-')[0]) : 0
      if (pid && pid !== process.pid && !alive(pid)) await fs.rm(join(tmpdir(), name), { recursive: true, force: true }).catch(() => {})
    }
    const path = await fs.mkdtemp(join(tmpdir(), `${PREFIX}${process.pid}-`))
    folderPath = path
    return path
  })()
  folder.catch(() => (folder = null))
  return folder
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

class SpillFile {
  private handle: Promise<FileHandle> | null = null
  private fd: number | null = null
  private size = 0
  private closed = false
  path: string | null = null

  async write(b: Buffer): Promise<number> {
    this.handle ??= (async () => {
      this.path = join(await tempFolder(), `${randomUUID()}.tmp`)
      const h = await fs.open(this.path, 'wx+', 0o600)
      this.fd = h.fd
      return h
    })()
    const at = this.size
    this.size += b.length
    const h = await this.handle
    if (!this.closed) await h.write(b, 0, b.length, at)
    return at
  }

  async read(at: number, length: number): Promise<Buffer> {
    if (!this.handle || this.closed) throw new Error('This comparison is no longer available; run it again')
    const b = Buffer.allocUnsafe(length)
    await (await this.handle).read(b, 0, length, at)
    return b
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const h = await this.handle?.catch(() => null)
    this.fd = null
    await h?.close().catch(() => {})
    if (this.path) await fs.rm(this.path, { force: true }).catch(() => {})
  }

  /** At exit, when nothing asynchronous runs any more. */
  closeNow(): void {
    if (this.fd === null || this.closed) return
    this.closed = true
    try {
      closeSync(this.fd)
    } catch {
      // Already closed.
    }
  }
}

/** Memory shared by the records of all comparisons. */
export class SpillPool {
  private used = 0
  private queue: Chunk[] = []
  private moving: Promise<void> | null = null
  private files = new Set<SpillFile>()

  constructor(private limit = MEMORY_LIMIT) {}

  file(): SpillFile {
    const f = new SpillFile()
    this.files.add(f)
    return f
  }

  full(c: Chunk): void {
    this.used += c.length
    this.queue.push(c)
  }

  get crowded(): boolean {
    return this.used > this.limit
  }

  /** Moves the oldest records to disk until the rest fits. */
  relieve(): Promise<void> {
    this.moving ??= (async () => {
      try {
        while (this.used > this.limit && this.queue.length) {
          const c = this.queue.shift()!
          this.used -= c.length
          if (!c.bytes) continue
          c.at = await c.file.write(c.bytes)
          c.bytes = null
        }
      } finally {
        this.moving = null
      }
    })()
    return this.moving
  }

  async release(file: SpillFile, chunks: Chunk[]): Promise<void> {
    const gone = new Set(chunks)
    this.queue = this.queue.filter((c) => {
      if (!gone.has(c)) return true
      this.used -= c.length
      c.bytes = null
      return false
    })
    this.files.delete(file)
    await file.close()
  }

  /** Removes every temporary file (synchronous, for the end of the process). */
  removeAll(): void {
    for (const f of this.files) f.closeNow()
    this.files.clear()
    if (!folderPath) return
    try {
      rmSync(folderPath, { recursive: true, force: true })
    } catch {
      // The next start removes it.
    }
    folder = null
    folderPath = null
  }
}

/** Append-only list of records with access by position. */
export class EntryList {
  count = 0
  chunks: Chunk[] = []
  private parts: Buffer[] = []
  private size = 0
  private from = 0

  constructor(
    private pool: SpillPool,
    private file: SpillFile
  ) {}

  add(r: Rec): void {
    const b = encode(r)
    this.parts.push(b)
    this.size += b.length
    this.count++
    if (this.size >= CHUNK) this.seal()
  }

  seal(): void {
    if (!this.parts.length) return
    const c: Chunk = { first: this.from, count: this.count - this.from, bytes: Buffer.concat(this.parts, this.size), at: 0, length: this.size, file: this.file }
    this.chunks.push(c)
    this.pool.full(c)
    this.parts = []
    this.size = 0
    this.from = this.count
  }

  /** Records from position `start` on, in portions. Sealed lists only. */
  async *read(start = 0): AsyncGenerator<{ index: number; rec: Rec }[]> {
    this.seal()
    let lo = 0
    let hi = this.chunks.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.chunks[mid].first <= start) lo = mid
      else hi = mid - 1
    }
    for (let k = lo; k < this.chunks.length; k++) {
      const c = this.chunks[k]
      const b = c.bytes ?? (await c.file.read(c.at, c.length))
      const out: { index: number; rec: Rec }[] = []
      let at = 0
      for (let i = 0; i < c.count; i++) {
        if (c.first + i >= start) out.push({ index: c.first + i, rec: decode(b, at) })
        at += b.readUInt32LE(at)
      }
      yield out
    }
  }

  /** Records at these positions (ascending). */
  async *pick(indexes: ArrayLike<number>): AsyncGenerator<{ index: number; rec: Rec }[]> {
    for (let i = 0; i < indexes.length; ) {
      let found = false
      for await (const portion of this.read(indexes[i])) {
        const end = portion[portion.length - 1].index
        const out: { index: number; rec: Rec }[] = []
        for (; i < indexes.length && indexes[i] <= end; i++) out.push(portion[indexes[i] - portion[0].index])
        found = true
        yield out
        break
      }
      if (!found) return
    }
  }

  async get(index: number): Promise<Rec | null> {
    if (index < 0 || index >= this.count) return null
    for await (const portion of this.read(index)) return portion[0]?.rec ?? null
    return null
  }
}

/** Set of positions as bits. */
export class Marks {
  private bits = new Uint8Array(0)
  size = 0

  has(i: number): boolean {
    return (this.bits[i >> 3] & (1 << (i & 7))) !== 0
  }

  set(i: number, on: boolean): void {
    if (this.has(i) === on) return
    if (i >> 3 >= this.bits.length) {
      const next = new Uint8Array(Math.max((i >> 3) + 1, this.bits.length * 2, 64))
      next.set(this.bits)
      this.bits = next
    }
    this.bits[i >> 3] ^= 1 << (i & 7)
    this.size += on ? 1 : -1
  }
}

/** Temporary folders of this process, for tests. */
export const tempFolders = (): string[] => readdirSync(tmpdir()).filter((n) => n.startsWith(`${PREFIX}${process.pid}-`))
