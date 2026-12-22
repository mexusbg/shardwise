import { describe, expect, it } from 'vitest'
import { eachLimited, emptyListState, ListLoader } from '@shared/listLoader'
import type { ListState } from '@shared/listLoader'

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

function setup(o: { limit?: number; now?: () => number } = {}): {
  loader: ListLoader<string[]>
  calls: string[]
  state: () => ListState<string[]>
  answer: (k: string) => Promise<void>
  refuse: (k: string, m: string) => Promise<void>
} {
  const calls: string[] = []
  const open = new Map<string, { ok: (v: string[]) => void; no: (e: Error) => void }>()
  let state = emptyListState<string[]>()
  const loader = new ListLoader<string[]>(
    (k) => {
      calls.push(k)
      return new Promise((ok, no) => open.set(k, { ok, no }))
    },
    (s) => (state = s),
    { limit: o.limit ?? 2, now: o.now }
  )
  return {
    loader,
    calls,
    state: () => state,
    answer: async (k) => (open.get(k)!.ok([k.toUpperCase()]), tick()),
    refuse: async (k, m) => (open.get(k)!.no(new Error(m)), tick())
  }
}

describe('loading many lists', () => {
  it('asks for a few at a time and counts what is left', async () => {
    const t = setup()
    t.loader.want(['a', 'b', 'c'])
    expect(t.calls).toEqual(['a', 'b'])
    expect(t.state()).toMatchObject({ pending: 3, total: 3 })
    await t.answer('b')
    expect(t.calls).toEqual(['a', 'b', 'c'])
    expect(t.state()).toMatchObject({ pending: 2, lists: { b: ['B'] } })
    await t.answer('a')
    await t.answer('c')
    expect(t.state()).toMatchObject({ pending: 0, total: 3, failed: {} })
  })

  it('names what failed, goes on with the rest, and tries again only when asked', async () => {
    const t = setup({ limit: 1 })
    t.loader.want(['a', 'b'])
    await t.refuse('a', 'not authorized')
    expect(t.state()).toMatchObject({ failed: { a: 'not authorized' }, pending: 1 })
    await t.answer('b')
    t.loader.want(['a', 'b'])
    expect(t.calls).toEqual(['a', 'b'])
    t.loader.want(['a', 'b'], true)
    expect(t.calls).toEqual(['a', 'b', 'a'])
    await t.answer('a')
    expect(t.state()).toMatchObject({ failed: {}, pending: 0 })
  })

  it('stops with the queue, keeps what was running, and does not ask twice', async () => {
    const t = setup()
    t.loader.want(['a', 'b', 'c', 'd'])
    t.loader.stop()
    expect(t.state()).toMatchObject({ pending: 2 })
    await t.answer('a')
    await t.answer('b')
    expect(t.calls).toEqual(['a', 'b'])
    expect(t.state()).toMatchObject({ pending: 0, lists: { a: ['A'], b: ['B'] } })
    t.loader.want(['a', 'c'])
    expect(t.calls).toEqual(['a', 'b', 'c'])
    expect(Object.keys(t.state().lists)).toEqual(['a'])
  })

  it('asks again after a while and keeps the old list meanwhile', async () => {
    let now = 0
    const t = setup({ now: () => now })
    t.loader.want(['a'])
    await t.answer('a')
    now = 61_000
    t.loader.want(['a'])
    expect(t.calls).toEqual(['a', 'a'])
    expect(t.state()).toMatchObject({ pending: 0, lists: { a: ['A'] } })
  })

  it('eachLimited works through a list and can be cancelled', async () => {
    const seen: number[] = []
    let most = 0
    let now = 0
    await eachLimited([1, 2, 3, 4, 5], 2, async (n) => {
      most = Math.max(most, ++now)
      await tick()
      now--
      seen.push(n)
    })
    expect(seen).toEqual([1, 2, 3, 4, 5])
    expect(most).toBe(2)
    const some: number[] = []
    await eachLimited([1, 2, 3], 1, async (n) => void some.push(n), () => some.length >= 1)
    expect(some).toEqual([1])
  })
})
