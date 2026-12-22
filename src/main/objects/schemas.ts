import { randomUUID } from 'crypto'
import { join } from 'path'
import type { Document, MongoClient } from 'mongodb'
import { schemaAnalyzer } from '@shared/schema'
import type { SchemaReport } from '@shared/schema'
import { reversedSort, snapshotFields } from '@shared/schemaRun'
import type { SchemaRequest, SchemaRunResult, SchemaSnapshot } from '@shared/schemaRun'
import { JsonFile } from '../jsonFile'
import { collationOption, RAW_TYPES } from '../mongo/ops'

/** The analysis runs in the main process: it lets other work through at least this often. */
const SLICE_MS = 40
const KEEP = 50

interface Saved {
  /** By connection, database and collection. */
  snapshots: Record<string, SchemaSnapshot[]>
  notes: Record<string, Record<string, string>>
}

const keyOf = (...parts: string[]): string => JSON.stringify(parts)

/** Schema analyses in progress, and the saved ones with the notes of the user. */
export class Schemas {
  private running = new Map<string, { abort: AbortController; read: () => number }>()
  private file: JsonFile<Saved>

  constructor(userData: string) {
    this.file = new JsonFile<Saved>(join(userData, 'schema-notes.json'), () => ({ snapshots: {}, notes: {} }))
  }

  /** Reads the documents one by one; `stop` ends it with what was read so far. */
  async run(client: MongoClient, db: string, coll: string, req: SchemaRequest, runId: string, maxTimeMS?: number): Promise<SchemaRunResult> {
    const abort = new AbortController()
    const analyzer = schemaAnalyzer()
    this.running.set(runId, { abort, read: () => analyzer.count })
    const c = client.db(db).collection(coll)
    const o = { ...RAW_TYPES, signal: abort.signal, collation: collationOption(req.collation), ...(maxTimeMS && req.pick !== 'all' ? { maxTimeMS } : {}) }
    const filter = (req.filter ?? {}) as Document
    const some = Object.keys(filter).length > 0
    try {
      let cursor: AsyncIterable<Document> & { close(): Promise<void> }
      if (req.pick === 'random') cursor = c.aggregate([...(some ? [{ $match: filter }] : []), { $sample: { size: req.size } }], { ...o, allowDiskUse: true })
      else if (req.pick === 'all') cursor = c.find(filter, o)
      else {
        const sort = req.sort && Object.keys(req.sort).length ? req.sort : { _id: 1 }
        cursor = c.find(filter, { ...o, sort: (req.pick === 'last' ? reversedSort(sort) : sort) as Document as never, limit: req.size, allowDiskUse: true })
      }
      let last = performance.now()
      try {
        for await (const d of cursor) {
          analyzer.add(d)
          if (performance.now() - last < SLICE_MS) continue
          await new Promise((r) => setImmediate(r))
          last = performance.now()
          if (abort.signal.aborted) break
        }
      } finally {
        await cursor.close().catch(() => {})
      }
    } catch (e) {
      if (!abort.signal.aborted) throw e
    } finally {
      this.running.delete(runId)
    }
    return { report: analyzer.report(), stopped: abort.signal.aborted }
  }

  progress(runId: string): number | null {
    return this.running.get(runId)?.read() ?? null
  }

  stop(runId: string): void {
    this.running.get(runId)?.abort.abort()
  }

  async snapshots(configId: string, db: string, coll: string): Promise<SchemaSnapshot[]> {
    return (await this.file.get()).snapshots[keyOf(configId, db, coll)] ?? []
  }

  async saveSnapshot(configId: string, db: string, coll: string, name: string, source: string, report: SchemaReport): Promise<SchemaSnapshot> {
    const s: SchemaSnapshot = { id: randomUUID(), at: Date.now(), name, source, docCount: report.docCount, fields: snapshotFields(report) }
    return this.file.update((d) => {
      const list = (d.snapshots[keyOf(configId, db, coll)] ??= [])
      if (list.length >= KEEP) throw new Error(`There are already ${KEEP} saved analyses of this collection. Delete one first.`)
      list.unshift(s)
      return s
    })
  }

  deleteSnapshot(configId: string, db: string, coll: string, id: string): Promise<void> {
    return this.file.update((d) => {
      const k = keyOf(configId, db, coll)
      const rest = (d.snapshots[k] ?? []).filter((s) => s.id !== id)
      if (rest.length) d.snapshots[k] = rest
      else delete d.snapshots[k]
    })
  }

  async notes(configId: string, db: string, coll: string): Promise<Record<string, string>> {
    return (await this.file.get()).notes[keyOf(configId, db, coll)] ?? {}
  }

  /** An empty text removes the note. */
  setNote(configId: string, db: string, coll: string, path: string, text: string): Promise<void> {
    return this.file.update((d) => {
      const k = keyOf(configId, db, coll)
      const entries = Object.entries(d.notes[k] ?? {}).filter(([p]) => p !== path)
      if (text.trim()) entries.push([path, text.trim()])
      if (entries.length) d.notes[k] = Object.fromEntries(entries)
      else delete d.notes[k]
    })
  }

  /** A deleted connection takes its notes with it. */
  forget(configId: string): Promise<void> {
    return this.file.update((d) => {
      for (const part of [d.snapshots, d.notes]) for (const k of Object.keys(part)) if ((JSON.parse(k) as string[])[0] === configId) delete part[k]
    })
  }
}
