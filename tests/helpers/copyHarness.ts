import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import type { Doc, JobProgress } from '@shared/api'
import type { CopyOptions, CopyRequest } from '@shared/copyApi'
import { parseUri } from '@shared/connection'
import { ConnectionManager } from '../../src/main/mongo/manager'
import { Copies } from '../../src/main/copy/copy'
import type { CopyConnections } from '../../src/main/copy/copy'
import { asBuffer } from '../../src/main/mongo/rawBson'

/** Two servers, a connection to each and a Copies whose jobs can be awaited. */
export interface CopyHarness {
  a: MongoClient
  b: MongoClient
  uriA: string
  uriB: string
  mgr: ConnectionManager
  connA: string
  connB: string
  copies: Copies
  /** Another Copies over changed clients. */
  over(conns: Partial<CopyConnections>): Copies
  /** Called with every progress event of a job. */
  onProgress: ((p: JobProgress) => void) | null
  wait(jobId: string): Promise<JobProgress>
  request(p: Partial<CopyRequest> & { opts?: Partial<CopyOptions> }): CopyRequest
  /** Starts a copy and returns how it ended. */
  copy(p: Partial<CopyRequest> & { opts?: Partial<CopyOptions> }, using?: Copies): Promise<JobProgress>
  close(): Promise<void>
}

export async function copyHarness(): Promise<CopyHarness> {
  const [serverA, serverB] = await Promise.all([MongoMemoryServer.create(), MongoMemoryServer.create()])
  const [uriA, uriB] = [serverA.getUri(), serverB.getUri()]
  const [a, b] = await Promise.all([MongoClient.connect(uriA), MongoClient.connect(uriB)])
  const mgr = new ConnectionManager()
  const connA = (await mgr.connect(parseUri(uriA))).connId
  const connB = (await mgr.connect(parseUri(uriB))).connId
  const finals = new Map<string, JobProgress>()
  const waiters = new Map<string, (p: JobProgress) => void>()
  const emit = (p: JobProgress): void => {
    h.onProgress?.(p)
    if (p.state === 'running') return
    finals.set(p.jobId, p)
    waiters.get(p.jobId)?.(p)
  }
  const h: CopyHarness = {
    a,
    b,
    uriA,
    uriB,
    mgr,
    connA,
    connB,
    copies: new Copies(mgr, emit),
    over: (conns) => new Copies({ get: (id) => mgr.get(id), assertWritable: (id, action) => mgr.assertWritable(id, action), config: (id) => mgr.config(id), ...conns }, emit),
    onProgress: null,
    wait: (jobId) => {
      const done = finals.get(jobId)
      return done ? Promise.resolve(done) : new Promise((r) => waiters.set(jobId, r))
    },
    request: ({ opts, ...p }) => ({
      source: { connId: connA, db: 'shop' },
      target: { connId: connB, db: 'shop' },
      ...p,
      options: { documents: true, indexes: true, collectionOptions: true, views: true, conflict: 'abort', batchSize: 100, ...opts }
    }),
    copy: async (p, using) => h.wait(await (using ?? h.copies).start(h.request(p))),
    close: async () => {
      h.copies.cancelAll()
      await mgr.closeAll()
      await Promise.all([a.close(), b.close()])
      await Promise.all([serverA.stop(), serverB.stop()])
    }
  }
  return h
}

export const logText = (p: JobProgress): string => (p.log ?? []).map((l) => l.slice(10)).join('\n')

/** Every document as hex, by `_id` or in natural order. */
export async function rawHex(c: MongoClient, db: string, coll: string, natural = false): Promise<string[]> {
  const cur = c.db(db).collection(coll).find({}, { raw: true })
  return (await (natural ? cur : cur.sort({ _id: 1 })).toArray()).map((d) => asBuffer(d as unknown as Uint8Array).toString('hex'))
}

export const optionsOf = async (c: MongoClient, db: string, coll: string): Promise<Doc | undefined> => ((await c.db(db).listCollections({ name: coll }).toArray()) as { options?: Doc }[])[0]?.options

type Over<T> = { [K in keyof T]?: unknown }

/** `target` with some members replaced; the others keep working. */
export function patched<T extends object>(target: T, over: Over<T>): T {
  return new Proxy(target, {
    get(t, p) {
      if (p in over) return (over as Record<PropertyKey, unknown>)[p]
      const v = Reflect.get(t, p, t) as unknown
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v
    }
  })
}
