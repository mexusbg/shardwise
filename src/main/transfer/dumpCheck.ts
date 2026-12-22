import { createReadStream, promises as fs } from 'fs'
import type { ReadStream } from 'fs'
import { basename, join } from 'path'
import { createGunzip, gunzipSync } from 'zlib'
import type { Readable } from 'stream'
import { deserialize } from 'bson'
import type { Doc } from '@shared/api'
import { decodeBson } from './bsonCodec'
import { isGzip } from './bsonFile'
import { ARCHIVE_MAGIC, dumpFiles } from './bsonTools'
import type { DumpFile } from './bsonTools'
import { fileSize } from './io'

/*
 * Reads a dump through before a restore deletes anything: mongorestore notices a damaged or wrongly named file only
 * when the old documents are gone, and skips files it does not know without an error.
 */

/** The server's 16 MB and the little more mongorestore accepts. */
const MAX_DUMP_DOC = 16 * 1024 * 1024 + 16 * 1024

export interface DumpContents {
  /** Documents per namespace of the dump. */
  docs: Map<string, number>
  views: Set<string>
  timeseries: Set<string>
}

/** The data of a time-series collection is dumped under this name, everything else under its own. */
export const plainNamespace = (ns: string): string => ns.replace(/^([^.]*\.)system\.buckets\./, '$1')

/** Files of one namespace that mongorestore would skip, because their names do not fit the gzip option. */
const skipped = (files: DumpFile[], gzip: boolean): DumpFile[] => files.filter((f) => f.gzip !== gzip && !files.some((g) => g.gzip === gzip && g.ns === f.ns && g.kind === f.kind))

/** Is the dump compressed? Undefined when it holds no files, or some of both kinds. */
export async function dumpIsGzip(source: string, archive: boolean, namespaces?: string[]): Promise<boolean | undefined> {
  if (archive) return isGzip(source)
  const files = (await dumpFiles(source)).filter((f) => !namespaces || namespaces.includes(f.ns))
  if (!files.length) return undefined
  if (!skipped(files, false).length) return false
  return skipped(files, true).length ? undefined : true
}

/** Refuses a gzip option that does not fit the dump: mongorestore skips such files and reports success. */
export async function checkGzip(source: string, archive: boolean, gzip: boolean, namespaces?: string[]): Promise<void> {
  if (archive) {
    if ((await isGzip(source)) === gzip) return
  } else {
    const files = (await dumpFiles(source)).filter((f) => !namespaces || namespaces.includes(f.ns))
    const wrong = skipped(files, gzip)
    if (!wrong.length) return
    if (wrong.length < files.length) throw new Error(`Nothing was changed: ${basename(wrong[0].path)} is ${gzip ? 'not ' : ''}compressed with gzip, unlike other files of the dump. Restore them one after the other`)
  }
  throw new Error(`Nothing was changed: the dump is ${gzip ? 'not compressed, so turn off' : 'compressed, so turn on'} "Dump is gzip-compressed"`)
}

interface CheckOptions {
  source: string
  archive: boolean
  gzip: boolean
  namespaces: string[]
  /** The oplog of a dump folder is replayed, so it is read as well. */
  oplog?: boolean
  signal: AbortSignal
  progress: (fraction: number) => void
}

/** Everything the restore will read, or an error that names what is damaged. */
export async function checkDump(o: CheckOptions): Promise<DumpContents> {
  try {
    return o.archive ? await checkArchive(o) : await checkFolder(o)
  } catch (e) {
    if (o.signal.aborted) throw e
    throw new Error(`Nothing was changed, because the dump is damaged: ${(e as Error).message}`, { cause: e })
  }
}

/** The kind of a collection from its metadata, which is EJSON; throws when it is damaged. */
function takeMetadata(out: DumpContents, ns: string, text: string, where: string): void {
  if (!text.trim()) return
  let options: Doc | undefined
  try {
    options = (JSON.parse(text) as Doc).options as Doc | undefined
  } catch (e) {
    throw new Error(`the options and indexes in ${where} cannot be read (${(e as Error).message})`, { cause: e })
  }
  if (options?.viewOn) out.views.add(ns)
  if (options?.timeseries) out.timeseries.add(ns)
}

async function checkFolder(o: CheckOptions): Promise<DumpContents> {
  const out: DumpContents = { docs: new Map(), views: new Set(), timeseries: new Set() }
  const files = (await dumpFiles(o.source)).filter((f) => f.gzip === o.gzip && o.namespaces.includes(f.ns))
  if (o.oplog) files.push({ ns: 'oplog', path: join(o.source, `oplog.bson${o.gzip ? '.gz' : ''}`), kind: 'bson', gzip: o.gzip })
  const sizes = await Promise.all(files.map((f) => fileSize(f.path)))
  const total = sizes.reduce((a, b) => a + b, 0) || 1
  let before = 0
  for (const [i, f] of files.entries()) {
    o.signal.throwIfAborted()
    const name = basename(f.path)
    if (f.kind === 'metadata') {
      const bytes = await fs.readFile(f.path)
      let text: string
      try {
        text = (f.gzip ? gunzipSync(bytes) : bytes).toString('utf8')
      } catch (e) {
        throw new Error(`${name}: ${(e as Error).message}`, { cause: e })
      }
      takeMetadata(out, f.ns, text, name)
    } else {
      if ((await isGzip(f.path)) !== f.gzip) throw new Error(`${name} is ${f.gzip ? 'not ' : ''}compressed, other than its name says`)
      let n = 0
      try {
        for await (const doc of frames(f.path, f.gzip, o.signal, (read) => o.progress((before + read) / total))) {
          if (!doc) throw new Error('not a BSON file')
          decodeBson(doc)
          n++
        }
      } catch (e) {
        if (o.signal.aborted) throw e
        throw new Error(`${name}${n ? ` after document ${n.toLocaleString('en-US')}` : ''}: ${(e as Error).message}`, { cause: e })
      }
      out.docs.set(f.ns, n)
    }
    before += sizes[i]
  }
  return out
}

/**
 * An archive is a magic number, a header and one document per collection, then blocks: a header with the namespace,
 * its documents, a terminator. The last block of a namespace says EOF.
 */
async function checkArchive(o: CheckOptions): Promise<DumpContents> {
  const out: DumpContents = { docs: new Map(), views: new Set(), timeseries: new Set() }
  const total = (await fileSize(o.source)) || 1
  const open = new Set<string>()
  const ended = new Set<string>()
  const withData: string[] = []
  let part: 'header' | 'collections' | 'between' | 'block' = 'header'
  let current = ''
  let last = ''
  for await (const doc of frames(o.source, o.gzip, o.signal, (read) => o.progress(read / total), ARCHIVE_MAGIC)) {
    if (part === 'header') {
      if (!doc) throw new Error('its beginning cannot be read')
      part = 'collections'
    } else if (part === 'collections') {
      if (!doc) {
        part = 'between'
        continue
      }
      const d = deserialize(doc) as Doc
      const ns = `${String(d.db)}.${String(d.collection)}`
      if (typeof d.metadata === 'string') takeMetadata(out, ns, d.metadata, ns)
      if (Number(d.size) > 0) withData.push(ns)
    } else if (part === 'between') {
      if (!doc) throw new Error(`a part after ${last || 'its beginning'} cannot be read`)
      const d = deserialize(doc) as Doc
      if (typeof d.db !== 'string' || typeof d.collection !== 'string') throw new Error(`a part after ${last || 'its beginning'} cannot be read`)
      last = `${d.db}.${d.collection}`
      if (d.EOF) {
        open.delete(last)
        ended.add(plainNamespace(last))
        current = ''
      } else {
        open.add(last)
        current = last
        if (!out.docs.has(current)) out.docs.set(current, 0)
      }
      part = 'block'
    } else if (!doc) {
      part = 'between'
    } else {
      if (!current) throw new Error(`documents after the end of ${last}`)
      decodeBson(doc)
      out.docs.set(current, out.docs.get(current)! + 1)
    }
  }
  const missing = [...open, ...withData.filter((ns) => !ended.has(plainNamespace(ns)))]
  if (part !== 'between' || missing.length) throw new Error(`it ends too early${missing.length ? `, ${missing[0]} is not complete` : ''}`)
  return out
}

/** The documents of a BSON stream, null for a terminator (0xFFFFFFFF). */
async function* frames(path: string, gzip: boolean, signal: AbortSignal, onRead: (bytes: number) => void, magic?: number): AsyncGenerator<Buffer | null> {
  const raw: ReadStream = createReadStream(path, { highWaterMark: 1 << 20 })
  const gunzip = gzip ? createGunzip() : null
  if (gunzip) raw.on('error', (e) => gunzip.destroy(e))
  const stream: Readable = gunzip ? raw.pipe(gunzip) : raw
  let parts: Buffer[] = []
  let have = 0
  let need = 4
  let start = magic !== undefined
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      signal.throwIfAborted()
      onRead(raw.bytesRead)
      parts.push(chunk)
      have += chunk.length
      if (have < need) continue
      let buf = parts.length === 1 ? parts[0] : Buffer.concat(parts, have)
      need = 4
      while (buf.length >= 4) {
        if (start) {
          if (buf.readUInt32LE(0) !== magic) throw new Error('not a mongodump archive')
          start = false
          buf = buf.subarray(4)
          continue
        }
        const len = buf.readInt32LE(0)
        if (len === -1) {
          yield null
          buf = buf.subarray(4)
          continue
        }
        if (len < 5 || len > MAX_DUMP_DOC) throw new Error('something that is not a BSON document')
        if (buf.length < len) {
          need = len
          break
        }
        if (buf[len - 1] !== 0) throw new Error('something that is not a BSON document')
        yield buf.subarray(0, len)
        buf = buf.subarray(len)
      }
      parts = buf.length ? [buf] : []
      have = buf.length
    }
    if (have || start) throw new Error('it ends in the middle of a document')
  } finally {
    raw.destroy()
    gunzip?.destroy()
  }
}
