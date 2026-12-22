import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Document, MongoClient } from 'mongodb'
import { impactOf, targetInfos } from '@shared/copyTargets'
import type { CopyConflict } from '@shared/copyApi'
import type { Copies } from '../src/main/copy/copy'
import { mapReads } from '../src/main/copy/collections'
import { copyHarness, logText, patched } from './helpers/copyHarness'
import type { CopyHarness } from './helpers/copyHarness'

let h: CopyHarness
beforeAll(async () => {
  h = await copyHarness()
})
afterAll(() => h?.close())

const docs = (n: number): Document[] => Array.from({ length: n }, (_, i) => ({ _id: i, n: i }))
const seed = async (c: MongoClient, db: string, coll: string, n: number): Promise<void> => {
  await c.db(db).collection(coll).drop()
  await c.db(db).collection(coll).insertMany(docs(n) as never)
}
const count = (c: MongoClient, db: string, coll: string): Promise<number> => c.db(db).collection(coll).countDocuments()
const names = async (c: MongoClient, db: string): Promise<string[]> => (await c.db(db).listCollections().toArray()).map((x) => x.name).sort()

/** The target client, telling `on` about each call before (or after) it is made. */
const watching = (on: { before?: (call: string) => Promise<unknown> | void; after?: (call: string) => Promise<unknown> | void }): MongoClient => {
  const hook =
    (name: string, f: (...a: unknown[]) => unknown) =>
    async (...a: unknown[]) => {
      await on.before?.(name)
      const r = await f(...a)
      await on.after?.(name)
      return r
    }
  return patched(h.b, {
    db: (n: string) => {
      const db = h.b.db(n)
      return patched(db, {
        createCollection: hook('create', (...a) => db.createCollection(...(a as [string]))),
        collection: (c: string) => {
          const coll = db.collection(c)
          return patched(coll, {
            drop: hook(`drop ${c.startsWith('shardwise_check_') ? 'trial' : c}`, () => coll.drop()),
            deleteMany: hook(`deleteMany ${c}`, (f) => coll.deleteMany(f as Document)),
            estimatedDocumentCount: hook('estimate', (o) => coll.estimatedDocumentCount(o as Document)),
            initializeUnorderedBulkOp: (...a: unknown[]) => {
              const bulk = coll.initializeUnorderedBulkOp(...(a as []))
              const execute = bulk.execute.bind(bulk)
              bulk.execute = hook(`write ${c}`, () => execute()) as typeof bulk.execute
              return bulk
            }
          })
        }
      })
    }
  })
}
const over = (target: MongoClient): Copies => h.over({ get: (id) => (id === h.connB ? target : h.mgr.get(id)) })
const sides = (db: string): { source: { connId: string; db: string }; target: { connId: string; db: string } } => ({ source: { connId: h.connA, db }, target: { connId: h.connB, db } })
const once = (act: () => Promise<unknown>): (() => Promise<unknown>) => {
  let p: Promise<unknown> | null = null
  return () => (p ??= act())
}

describe('the target is kept when its source has gone', () => {
  for (const conflict of ['drop', 'empty'] as const)
    for (const how of ['dropped', 'replaced'] as const)
      it(`${conflict}: a waiting collection was ${how}`, async () => {
        const db = `gone_${conflict}_${how}`
        await seed(h.a, db, 'a1', 50)
        await seed(h.a, db, 'z9', 20)
        await seed(h.b, db, 'z9', 40)
        const lose = once(async () => {
          await h.a.db(db).collection('z9').drop()
          if (how === 'replaced') await h.a.db(db).createCollection('z9')
        })
        const f = await h.copy({ ...sides(db), opts: { conflict, collectionsAtOnce: 1 } }, over(watching({ before: (c) => (c === 'write a1' ? lose() : undefined) })))
        expect(await count(h.b, db, 'z9')).toBe(40)
        expect(await count(h.b, db, 'a1')).toBe(50)
        expect(f.state).toBe('done')
        expect(f.message).toBe('50 documents copied, 1 collection failed')
        expect(f.problem).toBe(`${db}.z9 was dropped or replaced on the source after the copy began; ${db}.z9 on the target was left as it is`)
        expect(await names(h.b, db)).toEqual(['a1', 'z9'])
      })

  it('also when it goes between the first check and the drop', async () => {
    await seed(h.a, 'late', 'x', 20)
    await seed(h.b, 'late', 'x', 40)
    const f = await h.copy({ ...sides('late'), opts: { conflict: 'drop' } }, over(watching({ after: (c) => (c === 'drop trial' ? h.a.db('late').collection('x').drop() : undefined) })))
    expect(await count(h.b, 'late', 'x')).toBe(40)
    expect(f.message).toContain('1 collection failed')
  })

  it('a view that is gone does not replace what the target has', async () => {
    await seed(h.a, 'goneview', 'a1', 50)
    await h.a.db('goneview').createCollection('v', { viewOn: 'a1', pipeline: [] })
    await seed(h.b, 'goneview', 'v', 40)
    const f = await h.copy({ ...sides('goneview'), opts: { conflict: 'drop' } }, over(watching({ before: (c) => (c === 'write a1' ? h.a.db('goneview').collection('v').drop() : undefined) })))
    expect(await count(h.b, 'goneview', 'v')).toBe(40)
    expect(f.message).toContain('1 view failed')
  })

  it('a result of a collection that does not exist', async () => {
    await seed(h.b, 'goneresult', 'x', 40)
    for (const conflict of ['drop', 'empty'] as CopyConflict[]) {
      const id = await h.copies.startResult({ source: { connId: h.connA, db: 'goneresult', coll: 'nothing', kind: 'find' }, target: { connId: h.connB, db: 'goneresult', coll: 'x' }, conflict })
      const f = await h.wait(id)
      expect(f.state).toBe('error')
      expect(f.error).toMatch(/goneresult\.nothing does not exist on the source; goneresult\.x on the target was left as it is/)
    }
    expect(await count(h.b, 'goneresult', 'x')).toBe(40)
  })
})

describe('nothing is deleted after the copy was stopped', () => {
  /** Cancels the running job at the first call that matches. */
  const cancelling = (at: string, when: 'before' | 'after' = 'after'): { copies: Copies; calls: string[] } => {
    const calls: string[] = []
    let id = ''
    h.onProgress = (p) => (id = p.jobId)
    const copies: Copies = over(
      watching({
        before: (c) => void calls.push(c),
        [when]: (c: string) => {
          if (when === 'before') calls.push(c)
          if (c === at) copies.cancel(id)
        }
      })
    )
    return { copies, calls }
  }
  beforeEach(() => {
    h.onProgress = null
  })

  for (const at of ['create', 'drop trial', 'estimate'])
    it(`cancelled at "${at}" before the drop`, async () => {
      const db = `cancel_${at.replace(' ', '_')}`
      await seed(h.a, db, 'x', 20)
      await seed(h.b, db, 'x', 40)
      const c = cancelling(at)
      const f = await h.copy({ ...sides(db), opts: { conflict: 'drop' } }, c.copies)
      expect(f.state).toBe('cancelled')
      expect(c.calls).not.toContain('drop x')
      expect(await count(h.b, db, 'x')).toBe(40)
      expect(await names(h.b, db)).toEqual(['x'])
    })

  it('another collection failed before the drop', async () => {
    await seed(h.a, 'stop', 'a', 20)
    await seed(h.a, 'stop', 'b', 20)
    await seed(h.b, 'stop', 'b', 40)
    let failed: () => void
    const afterFailure = new Promise<void>((r) => (failed = r))
    h.onProgress = (p) => (p.log ?? []).some((l) => /a → stop\.a: stopped|Cannot write/.test(l)) && failed()
    // b waits in its trial creation until a has failed.
    const target = watching({
      before: (c) => {
        if (c !== 'write a') return
        setTimeout(() => failed(), 50)
        throw new Error('disk full')
      },
      after: (c) => (c === 'drop trial' ? afterFailure : undefined)
    })
    const f = await h.copy({ ...sides('stop'), opts: { conflict: 'drop', collectionsAtOnce: 2 } }, over(target))
    expect(f.state).toBe('error')
    expect(f.error).toMatch(/disk full/)
    expect(await count(h.b, 'stop', 'b')).toBe(40)
  })

  it('in the views', async () => {
    await h.a.db('cancelview').createCollection('v', { viewOn: 'x', pipeline: [] })
    await seed(h.b, 'cancelview', 'v', 40)
    const f = await h.copy({ ...sides('cancelview'), opts: { conflict: 'drop' } }, cancelling('drop trial').copies)
    expect(f.state).toBe('cancelled')
    expect(await count(h.b, 'cancelview', 'v')).toBe(40)
  })
})

describe('what views read', () => {
  const renamed = (p: unknown): unknown => mapReads(p, (n) => `${n}_2`)

  it('renames collections in every stage that reads one, and nothing else', () => {
    expect(
      renamed([
        { $match: { from: 'a', coll: 'b' } },
        { $lookup: { from: 'a', localField: 'from', foreignField: 'a', as: 'a', pipeline: [{ $unionWith: 'b' }] } },
        { $lookup: { as: 'x', pipeline: [{ $documents: [{ from: 'a' }] }] } },
        { $graphLookup: { from: 'a', startWith: '$a', connectFromField: 'a', connectToField: 'b', as: 'a' } },
        { $unionWith: { coll: 'a', pipeline: [{ $lookup: { from: 'b', as: 'b' } }] } },
        { $facet: { from: [{ $unionWith: 'a' }], a: [{ $project: { from: 'a' } }] } }
      ])
    ).toEqual([
      { $match: { from: 'a', coll: 'b' } },
      { $lookup: { from: 'a_2', localField: 'from', foreignField: 'a', as: 'a', pipeline: [{ $unionWith: 'b_2' }] } },
      { $lookup: { as: 'x', pipeline: [{ $documents: [{ from: 'a' }] }] } },
      { $graphLookup: { from: 'a_2', startWith: '$a', connectFromField: 'a', connectToField: 'b', as: 'a' } },
      { $unionWith: { coll: 'a_2', pipeline: [{ $lookup: { from: 'b_2', as: 'b' } }] } },
      { $facet: { from: [{ $unionWith: 'a_2' }], a: [{ $project: { from: 'a' } }] } }
    ])
  })

  it('keeps the order of the fields', () => {
    const p = [new Map<string, unknown>([['$lookup', new Map<string, unknown>([['as', 'x'], ['from', 'a']])]])]
    expect(renamed(p)).toEqual([new Map([['$lookup', new Map([['as', 'x'], ['from', 'a_2']])]])])
  })

  it('a renamed copy reads the copied collections, in an order that fits, and names what is missing', async () => {
    const s = h.a.db('reads')
    await s.collection('orders').insertMany([{ _id: 1, customer: 1 }] as never)
    await s.collection('customers').insertMany([{ _id: 1, name: 'Ann' }] as never)
    await s.collection('left').insertOne({ _id: 1 } as never)
    // "a" comes first by name and reads "z", which is a view itself.
    await s.createCollection('z', { viewOn: 'customers', pipeline: [{ $match: { name: 'Ann' } }] })
    await s.createCollection('a', { viewOn: 'orders', pipeline: [{ $lookup: { from: 'z', localField: 'customer', foreignField: '_id', as: 'c' } }, { $facet: { all: [{ $unionWith: 'left' }] } }] })
    const items = ['a', 'z', 'orders', 'customers'].map((n) => ({ source: n, target: `${n}_new` }))
    const f = await h.copy({ ...sides('reads'), items })
    expect(f.state, f.error).toBe('done')
    const view = (await h.b.db('reads').listCollections({ name: 'a_new' }).next()) as { options: Document }
    expect(view.options.viewOn).toBe('orders_new')
    expect(view.options.pipeline[0].$lookup.from).toBe('z_new')
    expect(view.options.pipeline[1].$facet.all).toEqual([{ $unionWith: 'left' }])
    expect(await h.b.db('reads').collection('a_new').find().toArray()).toEqual([{ all: [{ _id: 1, customer: 1, c: [{ _id: 1, name: 'Ann' }] }] }])
    const log = logText(f)
    expect(log.indexOf('View reads.z_new')).toBeLessThan(log.indexOf('View reads.a_new'))
    expect(log).toContain('reads.a_new reads left, which does not exist in reads')
    expect(log.match(/does not exist in/g)).toHaveLength(1)
  })
})

describe('collections named like something every object has', () => {
  const ODD = ['constructor', 'toString', '__proto__', 'hasOwnProperty']

  it('are found only when they are there', async () => {
    const none = await h.copies.checkTarget({ connId: h.connA, db: 'odd' }, { connId: h.connB, db: 'odd' }, ODD)
    expect(targetInfos(none).size).toBe(0)
    expect(impactOf(ODD.map((target) => ({ target, type: 'collection', count: 1, conflict: 'drop' })), targetInfos(none))).toEqual([])
    for (const n of ODD) await seed(h.b, 'odd', n, 3)
    const all = targetInfos(structuredClone(await h.copies.checkTarget({ connId: h.connA, db: 'odd' }, { connId: h.connB, db: 'odd' }, ODD)))
    expect([...all.keys()].sort()).toEqual([...ODD].sort())
    expect(all.get('__proto__')).toMatchObject({ type: 'collection', count: 3 })
  })

  it('are copied like any other', async () => {
    for (const n of ODD) await seed(h.a, 'oddcopy', n, 5)
    const f = await h.copy(sides('oddcopy'))
    expect(f.message).toBe('20 documents copied, 4 collections')
    expect(f.problems).toBeUndefined()
    for (const n of ODD) expect(await count(h.b, 'oddcopy', n)).toBe(5)
  })
})
