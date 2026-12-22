import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BSON, MongoClient } from 'mongodb'
import { ByteBudget, pump } from '../src/main/copy/documents'
import type { RawCursor } from '../src/main/copy/documents'
import { asBuffer } from '../src/main/mongo/rawBson'
import { copyHarness, logText, patched, rawHex } from './helpers/copyHarness'
import type { CopyHarness } from './helpers/copyHarness'

const tick = (ms = 1): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Replies of `sizes` bytes each, one document per reply. */
function fakeCursor(sizes: number[], onRead: () => void = () => {}): RawCursor {
  let i = 0
  return {
    next: async () => {
      onRead()
      await tick()
      return i < sizes.length ? Buffer.alloc(sizes[i++]) : null
    },
    readBufferedDocuments: () => [],
    close: async () => {}
  }
}

describe('byte budget', () => {
  it('grants in order and never goes over its limit', async () => {
    const b = new ByteBudget(100)
    const got: string[] = []
    await b.take(60)
    const big = b.take(80).then(() => got.push('big'))
    const small = b.take(10).then(() => got.push('small'))
    await tick()
    // The small one would fit, but it may not overtake.
    expect(got).toEqual([])
    b.give(60)
    await Promise.all([big, small])
    expect(got).toEqual(['big', 'small'])
    expect(b.peak).toBe(90)
    expect(await new ByteBudget(100).take(1000)).toBe(100)
  })
})

describe('pump', () => {
  const MB = 1024 * 1024

  it('writes several batches at once, but keeps to the byte budget over all its users', async () => {
    const budget = new ByteBudget(64 * MB)
    let held = 0
    let peak = 0
    let atOnce = 0
    let most = 0
    let all = (): void => {}
    const three = new Promise<void>((r) => (all = r))
    const run = (sizes: number[]): Promise<void> =>
      pump({
        cursor: fakeCursor(sizes),
        budget,
        writers: 3,
        stop: new AbortController().signal,
        write: async (batch) => {
          const n = batch[0].length
          peak = Math.max(peak, (held += n))
          most = Math.max(most, ++atOnce)
          // The first writes wait for the third one, however slow the reads between them are.
          if (most === 3) all()
          await three
          await tick(5)
          held -= n
          atOnce--
        }
      })
    await run(Array(12).fill(1000) as number[])
    expect(most).toBe(3)
    // Three collections full of the largest documents there are.
    await Promise.all([1, 2, 3].map(() => run(Array(8).fill(16 * MB) as number[])))
    expect(peak).toBeLessThanOrEqual(64 * MB)
    expect(budget.peak).toBeLessThanOrEqual(64 * MB)
  })

  it('keeps the order with one writer and reads ahead meanwhile', async () => {
    const seen: number[] = []
    let reads = 0
    let readsDuringFirstWrite = 0
    await pump({
      cursor: fakeCursor([1, 2, 3, 4, 5], () => reads++),
      budget: new ByteBudget(),
      writers: 1,
      stop: new AbortController().signal,
      write: async (b) => {
        await tick(b[0].length === 1 ? 30 : 1)
        if (b[0].length === 1) readsDuringFirstWrite = reads
        seen.push(b[0].length)
      }
    })
    expect(seen).toEqual([1, 2, 3, 4, 5])
    expect(readsDuringFirstWrite).toBe(2)
  })

  it('throws the first error only after the writes in progress have ended', async () => {
    let ended = 0
    let started = 0
    const p = pump({
      cursor: fakeCursor(Array(50).fill(10) as number[]),
      budget: new ByteBudget(),
      writers: 3,
      stop: new AbortController().signal,
      write: async () => {
        const n = ++started
        await tick(n === 1 ? 5 : 40)
        ended++
        if (n === 1) throw new Error('refused')
      }
    })
    await expect(p).rejects.toThrow('refused')
    expect(ended).toBe(started)
    expect(started).toBeLessThanOrEqual(4)
  })

  it('gives its bytes back when it is stopped', async () => {
    const budget = new ByteBudget(40 * MB)
    const stop = new AbortController()
    const p = pump({ cursor: fakeCursor(Array(50).fill(10 * MB) as number[]), budget, writers: 3, stop: stop.signal, write: () => tick(5) })
    setTimeout(() => stop.abort(), 20)
    await expect(p).rejects.toMatchObject({ name: 'AbortError' })
    await budget.take(40 * MB)
  })
})

describe('parallel copies', () => {
  let h: CopyHarness
  const NAMES = Array.from({ length: 6 }, (_, i) => `c${i}`)

  beforeAll(async () => {
    h = await copyHarness()
    for (const [i, n] of NAMES.entries())
      await h.a
        .db('many')
        .collection(n)
        .insertMany(Array.from({ length: 1000 + i }, (_, k) => ({ _id: k, k, pad: 'x'.repeat(50) })) as never)
  })
  afterAll(() => h?.close())

  const watched = async (): Promise<{ client: MongoClient; busiest: () => number; collections: () => number; close: () => Promise<void> }> => {
    const client = await MongoClient.connect(h.uriB, { monitorCommands: true })
    const open = new Map<number, string>()
    let busiest = 0
    let collections = 0
    client.on('commandStarted', (e) => {
      if (e.commandName !== 'insert') return
      open.set(e.requestId, String(e.command.insert))
      collections = Math.max(collections, new Set(open.values()).size)
      const per = [...open.values()].filter((c) => c === String(e.command.insert)).length
      busiest = Math.max(busiest, per)
    })
    client.on('commandSucceeded', (e) => open.delete(e.requestId))
    client.on('commandFailed', (e) => open.delete(e.requestId))
    return { client, busiest: () => busiest, collections: () => collections, close: () => client.close() }
  }

  for (const atOnce of [1, 4])
    it(`copies every document with exact counts, ${atOnce} at once`, async () => {
      const w = await watched()
      const db = `many${atOnce}`
      try {
        const f = await h.copy(
          { source: { connId: h.connA, db: 'many' }, target: { connId: h.connB, db }, opts: { collectionsAtOnce: atOnce } },
          h.over({ get: (id) => (id === h.connB ? w.client : h.mgr.get(id)) })
        )
        expect(f.state, f.error).toBe('done')
        expect(f.problems).toBeUndefined()
        expect([f.done, f.total]).toEqual([6015, 6015])
        expect(f.message).toBe('6,015 documents copied, 6 collections')
        for (const [i, n] of NAMES.entries()) {
          expect(logText(f)).toContain(`${n} → ${db}.${n}: ${(1000 + i).toLocaleString('en-US')} inserted`)
          expect(await rawHex(h.b, db, n)).toEqual(await rawHex(h.a, 'many', n))
        }
        expect(w.busiest()).toBeGreaterThan(1)
        expect(w.busiest()).toBeLessThanOrEqual(3)
        if (atOnce === 1) expect(w.collections()).toBe(1)
        else expect(w.collections()).toBeGreaterThan(1)
        expect(w.collections()).toBeLessThanOrEqual(atOnce)
      } finally {
        await w.close()
      }
    })

  it('keeps the order of a capped collection', async () => {
    await h.a.db('cap').createCollection('log', { capped: true, size: 1_000_000 })
    await h.a
      .db('cap')
      .collection('log')
      .insertMany(Array.from({ length: 3000 }, (_, i) => ({ _id: (i * 7919) % 3000, i })) as never)
    const w = await watched()
    try {
      const f = await h.copy(
        { source: { connId: h.connA, db: 'cap' }, target: { connId: h.connB, db: 'cap' }, opts: { batchSize: 50 } },
        h.over({ get: (id) => (id === h.connB ? w.client : h.mgr.get(id)) })
      )
      expect(f.state, f.error).toBe('done')
      expect(w.busiest()).toBe(1)
      expect(await rawHex(h.b, 'cap', 'log', true)).toEqual(await rawHex(h.a, 'cap', 'log', true))
    } finally {
      await w.close()
    }
  })

  it('stops every collection at the first refused write and still counts what arrived', async () => {
    let batches = 0
    const refusing = patched(h.b, {
      db: (n: string) =>
        patched(h.b.db(n), {
          collection: (c: string) => {
            const coll = h.b.db(n).collection(c)
            return patched(coll, {
              initializeUnorderedBulkOp: (...a: unknown[]) => {
                if (++batches > 12) throw new Error('not primary')
                return coll.initializeUnorderedBulkOp(...(a as []))
              }
            })
          }
        })
    })
    const f = await h.copy(
      { source: { connId: h.connA, db: 'many' }, target: { connId: h.connB, db: 'refused' } },
      h.over({ get: (id) => (id === h.connB ? refusing : h.mgr.get(id)) })
    )
    expect(f.state).toBe('error')
    expect(f.error).toMatch(/^Cannot write to refused\.c\d on the target: not primary$/)
    expect((f.log ?? []).filter((l) => /Cannot write/.test(l))).toHaveLength(1)
    let there = 0
    for (const n of NAMES) there += await h.b.db('refused').collection(n).countDocuments()
    expect(there).toBe(1200)
    expect(f.done).toBe(1200)
    // A few batches were already on their way, no more.
    expect(batches).toBeLessThan(25)
  })

  it('cancels all collections and says how far each came', async () => {
    h.onProgress = (p) => p.done > 0 && h.copies.cancel(p.jobId)
    try {
      const f = await h.copy({ source: { connId: h.connA, db: 'many' }, target: { connId: h.connB, db: 'cancelled' }, opts: { batchSize: 5 } })
      expect(f.state).toBe('cancelled')
      let there = 0
      for (const n of NAMES) there += await h.b.db('cancelled').collection(n).countDocuments()
      expect(there).toBe(f.done)
      expect(there).toBeLessThan(6000)
      expect(logText(f)).toMatch(/: stopped, \d+ inserted\n/)
      expect((f.log ?? []).at(-1)).toMatch(/Cancelled after/)
    } finally {
      h.onProgress = null
    }
  })

  it('asks for the missing right only once when parallel batches are refused together', async () => {
    const seen = { bypass: 0, plain: 0 }
    const denied = Object.assign(new Error('not authorized on many to execute command'), { code: 13 })
    const strict = patched(h.b, {
      db: (n: string) =>
        patched(h.b.db(n), {
          collection: (c: string) => {
            const coll = h.b.db(n).collection(c)
            return patched(coll, {
              initializeUnorderedBulkOp: (o: { bypassDocumentValidation?: boolean }) => {
                const bulk = coll.initializeUnorderedBulkOp(o)
                if (!o.bypassDocumentValidation) seen.plain++
                else {
                  seen.bypass++
                  bulk.execute = async () => {
                    await tick(10)
                    throw denied
                  }
                }
                return bulk
              }
            })
          }
        })
    })
    const f = await h.copy(
      { source: { connId: h.connA, db: 'many' }, target: { connId: h.connB, db: 'strict' } },
      h.over({ get: (id) => (id === h.connB ? strict : h.mgr.get(id)) })
    )
    expect(f.state, f.error).toBe('done')
    expect(f.message).toBe('6,015 documents copied, 6 collections')
    expect(seen.bypass).toBeGreaterThan(1)
    expect(logText(f).match(/may not bypass document validation/g)).toHaveLength(1)
  })

  it('holds the memory bound with documents of 16 MB in several collections', async () => {
    const pad = Buffer.alloc(16 * 1024 * 1024 - 100, 1)
    for (let i = 0; i < 9; i++) await h.a.db('fat').collection(`f${i % 3}`).insertOne({ _id: i as never, pad })
    expect(BSON.calculateObjectSize({ _id: 0, pad })).toBeLessThanOrEqual(16 * 1024 * 1024)
    const w = await MongoClient.connect(h.uriB, { monitorCommands: true })
    const open = new Map<number, number>()
    let peak = 0
    w.on('commandStarted', (e) => {
      if (e.commandName !== 'insert') return
      open.set(e.requestId, (e.command.documents as unknown[]).length)
      peak = Math.max(
        peak,
        [...open.values()].reduce((x, y) => x + y, 0)
      )
    })
    w.on('commandSucceeded', (e) => open.delete(e.requestId))
    try {
      const f = await h.copy({ source: { connId: h.connA, db: 'fat' }, target: { connId: h.connB, db: 'fat' }, opts: { collectionsAtOnce: 3 } }, h.over({ get: (id) => (id === h.connB ? w : h.mgr.get(id)) }))
      expect(f.message).toMatch(/^9 documents copied/)
      // 64 MB in all: at most three such documents on their way while a fourth is read.
      expect(peak).toBeLessThanOrEqual(4)
      expect(asBuffer((await h.b.db('fat').collection('f1').findOne({ _id: 1 as never }, { raw: true })) as unknown as Uint8Array).length).toBe(BSON.calculateObjectSize({ _id: 0, pad }))
    } finally {
      await w.close()
    }
  })
})
