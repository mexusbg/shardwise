import { createReadStream, promises as fs } from 'fs'
import { createGunzip } from 'zlib'
import type { Doc, FilePreview } from '@shared/api'
import { collectPaths } from '@shared/docPaths'
import { toPlainDoc } from '@shared/orderedDoc'
import { decodeBson, encodeBson } from './bsonCodec'
import { fileSize, TextFile } from './io'
import type { DocSink, DocSource, ImportItem } from './io'

/*
 * .bson files as mongodump writes them: one document after the other, byte for byte as the server stores them.
 */

/** Larger than any document a server returns; more means the file is not BSON. */
const MAX_DOC = 64 * 1024 * 1024

export function createBsonSink(path: string): DocSink {
  const file = new TextFile(path)
  return {
    write: (doc, bytes) => file.write(bytes ?? encodeBson(doc)),
    close: () => file.close(),
    destroy: () => file.destroy()
  }
}

export async function isGzip(path: string): Promise<boolean> {
  const fh = await fs.open(path, 'r')
  try {
    const b = Buffer.alloc(2)
    await fh.read(b, 0, 2, 0)
    return b[0] === 0x1f && b[1] === 0x8b
  } finally {
    await fh.close()
  }
}

/** Stream raw documents from a .bson file (gzip is detected). Damaged lengths end the import: nothing after them can be found. */
export function readBsonDocs(path: string, signal?: AbortSignal): DocSource {
  let size = 0
  let read = 0
  return {
    progress: () => (size ? Math.min(1, read / size) : 0),
    async *[Symbol.asyncIterator](): AsyncGenerator<ImportItem> {
      size = await fileSize(path)
      const raw = createReadStream(path, { highWaterMark: 1 << 20 })
      const gunzip = (await isGzip(path)) ? createGunzip() : null
      if (gunzip) raw.on('error', (e) => gunzip.destroy(e))
      const stream = gunzip ? raw.pipe(gunzip) : raw
      let parts: Buffer[] = []
      let have = 0
      let need = 4
      let n = 0
      try {
        for await (const chunk of stream as AsyncIterable<Buffer>) {
          signal?.throwIfAborted()
          read = raw.bytesRead
          parts.push(chunk)
          have += chunk.length
          if (have < need) continue
          let buf = parts.length === 1 ? parts[0] : Buffer.concat(parts, have)
          need = 4
          while (buf.length >= 4) {
            const len = buf.readInt32LE(0)
            if (len < 5 || len > MAX_DOC) throw new Error(n ? `The file is damaged after document ${n.toLocaleString('en-US')}` : 'Not a BSON file')
            if (buf.length < len) {
              need = len
              break
            }
            if (buf[len - 1] !== 0) throw new Error(n ? `The file is damaged after document ${n.toLocaleString('en-US')}` : 'Not a BSON file')
            n++
            // A copy: the chunk's memory would otherwise stay for as long as the document does.
            yield { bytes: Buffer.from(buf.subarray(0, len)) }
            buf = buf.subarray(len)
          }
          parts = buf.length ? [buf] : []
          have = buf.length
        }
        if (have) throw new Error(`The file ends in the middle of document ${(n + 1).toLocaleString('en-US')}`)
        read = size
      } finally {
        raw.destroy()
        gunzip?.destroy()
      }
    }
  }
}

export async function previewBson(path: string, max = 20): Promise<FilePreview> {
  const sample: Doc[] = []
  const errors: string[] = []
  for await (const item of readBsonDocs(path)) {
    try {
      sample.push(toPlainDoc(decodeBson(item.bytes!)))
    } catch (e) {
      errors.push((e as Error).message)
    }
    if (sample.length + errors.length >= max) break
  }
  return { columns: collectPaths(sample), sample, ...(errors.length ? { errors } : {}) }
}
