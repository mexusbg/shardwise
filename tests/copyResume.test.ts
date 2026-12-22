import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { Long, MongoClient, MongoCursorExhaustedError, MongoNetworkError, MongoServerError, ObjectId } from 'mongodb'
import type { Document } from 'mongodb'
import type { JobProgress } from '@shared/api'
import type { CopyConflict, CopyResultRequest } from '@shared/copyApi'
import { parseUri } from '@shared/connection'
import { Copies } from '../src/main/copy/copy'
import { sourceTrouble } from '../src/main/copy/resume'
import { copyHarness, logText, patched, rawHex } from './helpers/copyHarness'
import type { CopyHarness } from './helpers/copyHarness'
import { cutProxy } from './helpers/cutProxy'
import type { CutProxy } from './helpers/cutProxy'

const DOCS = 600
const NEVER_SHOWN = /exhausted|cursor id/i

/** _ids of many types in no order, so neither the natural nor the _id order is the other one. */
const mixed = (): { _id: unknown; n: number; sku: string; pad: string }[] =>
  Array.from({ length: DOCS }, (_, i) => {
    const k = (i * 7919) % DOCS
    const id = [k, `s${k}`, ObjectId.createFromHexString(k.toString(16).padStart(24, '0')), { a: k, 5: 'x' }, new Date(k * 1000), k + 0.5, Long.fromNumber(k + 1e12)][k % 7]
    return { _id: id, n: k, sku: `p-${k}`, pad: 'x'.repeat(100) }
  })

/** Runs `acts[n]` at the n-th write (from 1); this write and those after it wait for it. */
function atWrite(client: MongoClient, acts: Record<number, () => Promise<unknown>>): MongoClient {
  let n = 0
  let gate: Promise<unknown> = Promise.resolve()
  return patched(client, {
    db: (name: string) =>
      patched(client.db(name), {
        collection: (c: string) => {
          const coll = client.db(name).collection(c)
          return patched(coll, {
            initializeUnorderedBulkOp: (...a: unknown[]) => {
              const bulk = coll.initializeUnorderedBulkOp(...(a as []))
              const act = acts[++n]
              if (act) gate = gate.then(act)
              const wait = gate
              const execute = bulk.execute.bind(bulk)
              bulk.execute = async () => {
                await wait
                return execute()
              }
              return bulk
            }
          })
        }
      })
  })
}

describe('a source that is lost on the way', () => {
  let h: CopyHarness
  const PAUSES = [20, 40, 60]

  beforeAll(async () => {
    h = await copyHarness()
    await h.a.db('src').collection('orders').insertMany(mixed() as never)
  })
  afterAll(() => h?.close())

  /** Closes every open read of the collection, as another user or the server would. */
  const killCursors = async (db: string, coll: string): Promise<void> => {
    const idle = h.a.db('admin').aggregate([{ $currentOp: { allUsers: true, idleCursors: true } }, { $match: { type: 'idleCursor', ns: { $in: [`${db}.${coll}`, `${db}.system.buckets.${coll}`] } } }], { promoteLongs: false })
    let open: Document[] = []
    // A read in progress is not listed; it comes to rest while the writes wait.
    for (let i = 0; i < 100 && !open.length; i++) {
      open = await idle.clone().toArray()
      if (!open.length) await new Promise((next) => setTimeout(next, 20))
    }
    expect(open.length, 'an open cursor').toBeGreaterThan(0)
    const res = await h.a.db(db).command({ killCursors: String(open[0].ns).slice(db.length + 1), cursors: open.map((c) => c.cursor.cursorId) })
    expect(res.cursorsKilled).toHaveLength(open.length)
  }
  const kill = (db = 'src', coll = 'orders') => () => killCursors(db, coll)

  const copies = (target: MongoClient = h.b, pauses: number[] = PAUSES, source?: MongoClient): Copies =>
    new Copies(
      { get: (id) => (id === h.connB ? target : ((id === h.connA && source) || h.mgr.get(id))), config: (id) => h.mgr.config(id) },
      (p) => {
        h.onProgress?.(p)
        if (p.state !== 'running') ended.get(p.jobId)?.(p) ?? early.set(p.jobId, p)
      },
      pauses
    )
  const ended = new Map<string, (p: JobProgress) => unknown>()
  const early = new Map<string, JobProgress>()
  const end = (id: string): Promise<JobProgress> => {
    const p = early.get(id)
    return p ? Promise.resolve(p) : new Promise((r) => ended.set(id, r))
  }
  const run = async (c: Copies, db: string, conflict: CopyConflict = 'abort', o: { from?: string; conn?: string; items?: { source: string; target: string; filter?: object }[] } = {}): Promise<JobProgress> =>
    end(
      await c.start(
        h.request({
          source: { connId: o.conn ?? h.connA, db: o.from ?? 'src' },
          target: { connId: h.connB, db },
          ...(o.items ? { items: o.items as never } : {}),
          opts: { conflict, batchSize: 10 }
        })
      )
    )
  const again = (f: JobProgress): number => (logText(f).match(/reading \S+ again in/g) ?? []).length
  const clean = (f: JobProgress): void => expect(`${f.message}\n${f.error}\n${f.problem}\n${logText(f)}`).not.toMatch(NEVER_SHOWN)

  describe('goes on after the server closed the read', () => {
    it('into a new collection, also when it happens three times', async () => {
      const reads: Document[] = []
      const seen = await MongoClient.connect(h.uriA, { monitorCommands: true })
      seen.on('commandStarted', (e) => e.commandName === 'find' && reads.push(e.command))
      const f = await run(copies(atWrite(h.b, { 5: kill(), 20: kill(), 40: kill() }), PAUSES, seen), 'fresh')
      await seen.close()
      // The second read passes everything by _id; the later ones go on where the one before them stopped.
      expect(reads.map((c) => [!!c.sort, !!c.min])).toEqual([[false, false], [true, false], [true, true], [true, true]])
      expect(f.state, f.error).toBe('done')
      expect(f.message).toBe('600 documents copied')
      expect([f.done, f.problems]).toEqual([600, undefined])
      expect(again(f)).toBe(3)
      expect(logText(f)).toMatch(/The source New Connection \(127\.0\.0\.1:\d+\) stopped the read before its end after \d+ documents; reading orders again in 1 s \(try 1 of 3\)/)
      expect(logText(f)).not.toMatch(/try 2/)
      expect(await rawHex(h.b, 'fresh', 'orders')).toEqual(await rawHex(h.a, 'src', 'orders'))
      clean(f)
    })

    it('into an emptied collection', async () => {
      await h.b.db('emptied').collection('orders').insertMany([{ _id: 'old' }, { _id: 7 }] as never)
      const f = await run(copies(atWrite(h.b, { 5: kill(), 30: kill() })), 'emptied', 'empty')
      expect(f.message).toBe('600 documents copied')
      expect(f.problems).toBeUndefined()
      expect(await rawHex(h.b, 'emptied', 'orders')).toEqual(await rawHex(h.a, 'src', 'orders'))
    })

    it('merging: only documents that were there before count as duplicates', async () => {
      const there = mixed().filter((d) => d.n % 4 === 0)
      await h.b.db('merged').collection('orders').insertMany(there.map((d) => ({ _id: d._id, mine: true })) as never)
      const f = await run(copies(atWrite(h.b, { 15: kill(), 40: kill() })), 'merged', 'merge')
      expect(f.message).toBe('450 documents copied, 150 duplicates skipped')
      expect([f.done, f.problems]).toEqual([600, undefined])
      expect(await h.b.db('merged').collection('orders').countDocuments({ mine: true })).toBe(150)
      expect(await h.b.db('merged').collection('orders').countDocuments()).toBe(600)
    })

    it('replacing: every document is counted once', async () => {
      const there = mixed().filter((d) => d.n % 4 === 0)
      await h.b.db('replaced').collection('orders').insertMany(there.map((d) => ({ _id: d._id, old: true })) as never)
      const f = await run(copies(atWrite(h.b, { 15: kill(), 60: kill() })), 'replaced', 'replace')
      expect(f.message).toBe('600 documents copied')
      expect(logText(f)).toContain('replaced.orders: 450 inserted, 150 replaced in')
      expect(f.done).toBe(600)
      expect(await rawHex(h.b, 'replaced', 'orders')).toEqual(await rawHex(h.a, 'src', 'orders'))
    })

    it('counts and logs a document the target refuses once', async () => {
      await h.b.db('refusing').collection('orders').createIndex({ sku: 1 }, { unique: true })
      await h.b.db('refusing').collection('orders').insertMany(['p-3', 'p-119', 'p-599'].map((sku) => ({ _id: `has ${sku}`, sku })) as never)
      const f = await run(copies(atWrite(h.b, { 50: kill(), 55: kill() })), 'refusing', 'merge')
      expect(f.message).toBe('597 documents copied, 3 failed')
      expect(f.problems).toBe(3)
      expect(logText(f).match(/E11000/g)).toHaveLength(3)
    })

    it('with a filter', async () => {
      const f = await run(copies(atWrite(h.b, { 5: kill(), 12: kill() })), 'filtered', 'abort', { items: [{ source: 'orders', target: 'orders', filter: { n: { $lt: 300 } } }] })
      expect(f.message).toBe('300 documents copied')
      expect(await h.b.db('filtered').collection('orders').countDocuments({ n: { $lt: 300 } })).toBe(300)
    })

    it('for the result of a plain query', async () => {
      const f = await result({ kind: 'find', db: 'src', coll: 'orders', filter: { n: { $gte: 100 } } }, 'query')
      expect(f.message).toBe('500 documents copied')
      expect(f.problems).toBeUndefined()
      expect(again(f)).toBe(1)
      expect(await h.b.db('query').collection('orders').countDocuments()).toBe(500)
    })
  })

  const result = async (source: object, db: string, conflict: CopyConflict = 'abort', c = copies(atWrite(h.b, { 5: kill() }))): Promise<JobProgress> =>
    end(await c.startResult({ source: { connId: h.connA, ...source }, target: { connId: h.connB, db, coll: 'orders' }, conflict, batchSize: 10 } as CopyResultRequest))

  describe('stops where a second read could double documents', () => {
    const holds = async (f: JobProgress, db: string, coll: string, extra = 0): Promise<number> => {
      const n = await h.b.db(db).collection(coll).countDocuments()
      expect(n).toBeGreaterThan(0)
      expect(n).toBeLessThan(DOCS + extra)
      expect(f.done).toBe(n - extra)
      clean(f)
      expect(again(f)).toBe(0)
      return n - extra
    }

    it('new _ids', async () => {
      await h.b.db('newids').collection('orders').insertOne({ mine: true })
      const f = await run(copies(atWrite(h.b, { 5: kill() })), 'newids', 'newIds')
      const n = await holds(f, 'newids', 'orders', 1)
      expect(f.state).toBe('error')
      expect(f.error).toMatch(/^The source New Connection \(127\.0\.0\.1:\d+\) stopped the read before its end\. The copy is incomplete: /)
      expect(f.error).toContain(`${n} documents were added to newids.orders. The copied documents have new _ids, so going on would add them again. Delete the added documents before you copy again`)
    })

    it('time series', async () => {
      await h.a.db('ts').createCollection('m', { timeseries: { timeField: 't', metaField: 'k' } })
      await h.a.db('ts').collection('m').insertMany(Array.from({ length: DOCS }, (_, i) => ({ t: new Date(i * 1e7), k: i % 50, i })))
      const f = await run(copies(atWrite(h.b, { 5: kill('ts', 'm') })), 'ts', 'abort', { from: 'ts' })
      const n = await holds(f, 'ts', 'm')
      expect(f.error).toContain(`ts.m is incomplete: it holds the ${n} documents copied so far. A time series collection has no unique _id, so going on would add measurements again. Copy again with "Drop target first"`)
    })

    it('capped, while the other collections go on', async () => {
      await h.a.db('cap').createCollection('log', { capped: true, size: 1_000_000 })
      await h.a.db('cap').collection('log').insertMany(Array.from({ length: DOCS }, (_, i) => ({ _id: i })) as never)
      await h.a.db('cap').collection('other').insertMany(Array.from({ length: DOCS }, (_, i) => ({ _id: i })) as never)
      let killed = false
      const once = async (): Promise<void> => {
        if (killed) return
        killed = true
        await killCursors('cap', 'log')
      }
      const f = await run(copies(atWrite(h.b, { 8: once })), 'cap', 'abort', { from: 'cap' })
      const n = await h.b.db('cap').collection('log').countDocuments()
      expect(n).toBeLessThan(DOCS)
      expect(await h.b.db('cap').collection('other').countDocuments()).toBe(DOCS)
      expect(f.state).toBe('done')
      expect(f.message).toBe(`${(n + DOCS).toLocaleString('en-US')} documents copied, 1 collection failed`)
      expect(f.problem).toContain(`cap.log is incomplete: it holds the ${n} documents copied so far. A capped collection keeps`)
    })

    it('a sorted result and a pipeline', async () => {
      for (const [db, source] of Object.entries({
        sorted: { kind: 'find', db: 'src', coll: 'orders', filter: {}, sort: { n: 1 } },
        piped: { kind: 'aggregate', db: 'src', coll: 'orders', pipeline: [{ $match: { n: { $gte: 0 } } }] },
        cut: { kind: 'find', db: 'src', coll: 'orders', filter: {}, limit: 500 },
        noid: { kind: 'find', db: 'src', coll: 'orders', filter: {}, projection: { _id: 0 } }
      })) {
        const f = await result(source, db)
        expect(f.state, db).toBe('error')
        await holds(f, db, 'orders')
        expect(f.error).toContain('This result cannot be read on from the middle')
      }
    })

    it('a source collection that was dropped meanwhile', async () => {
      await h.a.db('going').collection('orders').insertMany(mixed() as never)
      const f = await run(copies(atWrite(h.b, { 5: async () => (await kill('going')(), await h.a.db('going').collection('orders').drop()) })), 'going', 'abort', { from: 'going' })
      expect(f.state).toBe('error')
      expect(f.error).toContain('going.orders was dropped or replaced on the source during the copy. going.orders is incomplete')
    })
  })

  describe('a broken connection', () => {
    let proxy: CutProxy
    let conn: string
    beforeAll(async () => {
      proxy = await cutProxy(h.uriA, '&serverSelectionTimeoutMS=300&connectTimeoutMS=300')
      conn = (await h.mgr.connect(parseUri(proxy.uri))).connId
    })
    afterAll(() => proxy?.close())

    for (const down of [0, 400])
      it(`that comes back ${down ? 'after a while' : 'at once'}`, async () => {
        proxy.up()
        proxy.afterBytes(40_000, () => {
          proxy.cut(down > 0)
          if (down) setTimeout(() => proxy.up(), down)
        })
        const said: string[] = []
        h.onProgress = (p) => p.message && said.push(p.message)
        try {
          const f = await run(copies(h.b, [50, 200, 400, 800]), `back${down}`, 'abort', { conn })
          expect(f.state, f.error).toBe('done')
          expect(f.message).toBe('600 documents copied')
          expect(f.problems).toBeUndefined()
          expect(await rawHex(h.b, `back${down}`, 'orders')).toEqual(await rawHex(h.a, 'src', 'orders'))
          clean(f)
          if (down) {
            expect(again(f)).toBeGreaterThan(0)
            expect(said.join('\n')).toMatch(/The connection to the source .* was lost after \d+ documents; reading orders again in 1 s \(try \d of 4\)…/)
          }
        } finally {
          h.onProgress = null
        }
      })

    it('that never comes back: says what was lost, what is there and what to do', async () => {
      proxy.up()
      proxy.afterBytes(40_000, () => proxy.cut(true))
      const f = await run(copies(), 'away', 'abort', { conn })
      const n = await h.b.db('away').collection('orders').countDocuments()
      expect(n).toBeGreaterThan(0)
      expect(n).toBeLessThan(DOCS)
      expect(f.state).toBe('error')
      expect(f.error).toMatch(/^The connection to the source New Connection \(127\.0\.0\.1:\d+\) was lost; reading again failed 3 times\. /)
      expect(f.error).toContain(`away.orders is incomplete: it holds the ${n} documents copied so far. Copy again with "Merge (skip duplicates)" to add the rest`)
      expect(f.done).toBe(n)
      clean(f)
      // And that advice works.
      proxy.up()
      const g = await run(copies(), 'away', 'merge')
      expect(g.message).toBe(`${DOCS - n} documents copied, ${n} duplicates skipped`)
      expect(await rawHex(h.b, 'away', 'orders')).toEqual(await rawHex(h.a, 'src', 'orders'))
    })

    it('can be cancelled while it waits', async () => {
      proxy.up()
      proxy.afterBytes(40_000, () => proxy.cut(true))
      const c = copies(h.b, [60_000])
      let at = 0
      h.onProgress = (p) => {
        if (at || !/again in 60 s/.test(p.message ?? '')) return
        at = Date.now()
        c.cancel(p.jobId)
      }
      try {
        const f = await run(c, 'waiting', 'abort', { conn })
        expect(f.state).toBe('cancelled')
        expect(Date.now() - at).toBeLessThan(2000)
        expect(await h.b.db('waiting').collection('orders').countDocuments()).toBe(f.done)
      } finally {
        h.onProgress = null
      }
    })

    it('that the user closed is not tried again', async () => {
      proxy.up()
      const own = (await h.mgr.connect(parseUri(h.uriA))).connId
      const f = await run(copies(atWrite(h.b, { 5: () => h.mgr.get(own).close() })), 'closed', 'abort', { conn: own })
      expect(f.state).toBe('error')
      expect(f.error).toMatch(/^The connection to the source .* was closed/)
      clean(f)
    })
  })
})

describe('a target that loses a reply', () => {
  let rs: MongoMemoryReplSet
  let h: CopyHarness
  beforeAll(async () => {
    ;[h, rs] = await Promise.all([copyHarness(), MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })])
    await h.a.db('src').collection('orders').insertMany(mixed() as never)
  })
  afterAll(async () => {
    await h?.close()
    await rs?.stop()
  })

  for (const conflict of ['abort', 'merge', 'replace', 'newIds'] as const)
    it(`counts the repeated write once (${conflict})`, async () => {
      const proxy = await cutProxy(rs.getUri())
      const direct = await MongoClient.connect(rs.getUri())
      try {
        const db = `once_${conflict}`
        if (conflict !== 'abort') await direct.db(db).collection('orders').insertOne({ _id: 0, old: true } as never)
        const conn = (await h.mgr.connect(parseUri(proxy.uri))).connId
        const lost = proxy.loseReplyTo(conflict === 'replace' ? 'updates' : 'documents')
        const f = await h.copy({ source: { connId: h.connA, db: 'src' }, target: { connId: conn, db }, opts: { conflict } })
        await lost
        expect(f.state, f.error).toBe('done')
        expect(f.problems).toBeUndefined()
        expect(f.message).toBe(conflict === 'merge' ? '599 documents copied, 1 duplicates skipped' : '600 documents copied')
        expect(await direct.db(db).collection('orders').countDocuments()).toBe(conflict === 'newIds' ? 601 : 600)
      } finally {
        await direct.close()
        await proxy.close()
      }
    })

  it('says that the last batches are uncertain where the server cannot repeat a write', async () => {
    const proxy = await cutProxy(h.uriB)
    try {
      const conn = (await h.mgr.connect(parseUri(proxy.uri))).connId
      const lost = proxy.loseReplyTo('documents')
      const f = await h.copy({ source: { connId: h.connA, db: 'src' }, target: { connId: conn, db: 'unsure' } })
      await lost
      expect(f.state).toBe('error')
      expect(f.error).toMatch(/^The connection to the target was lost while writing to unsure\.orders \(.*\)\. The last batches may have arrived without being counted$/)
    } finally {
      await proxy.close()
    }
  })
})

describe('which errors a new read can cure', () => {
  const server = (code: number): MongoServerError => new MongoServerError({ message: 'x', code })
  it('tells them apart', () => {
    expect(sourceTrouble(server(43))).toBe('ended')
    expect(sourceTrouble(server(10107))).toBe('changed')
    expect(sourceTrouble(server(11602))).toBe('changed')
    expect(sourceTrouble(new MongoNetworkError('connection 3 closed'))).toBe('lost')
    expect(sourceTrouble(new MongoCursorExhaustedError())).toBe('lost')
    // No right, bad query, collection dropped under the read, killed by an administrator, time limit, not from the driver.
    for (const e of [server(13), server(2), server(175), server(11601), server(50), new Error('Cursor is exhausted')]) expect(sourceTrouble(e)).toBeNull()
  })
})
