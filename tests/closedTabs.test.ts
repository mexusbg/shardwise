import { describe, expect, it } from 'vitest'
import type { SavedTab } from '@shared/api'
import { popClosed, pushClosed, reinsert, replaceClosed, waitingTabs } from '@shared/closedTabs'
import type { ClosedBatch } from '@shared/closedTabs'
import { addRecent, parseRecents, RECENTS_KEPT } from '@shared/recents'
import { toolTitle } from '@shared/toolNames'

const tab = (db: string): SavedTab => ({ kind: 'profiler', configId: 'c', db })
const batch = (...dbs: string[]): ClosedBatch => ({ tabs: dbs.map((d, index) => ({ tab: tab(d), index })), active: 0 })

describe('closed tabs', () => {
  it('gives back the newest batch first', () => {
    const s = pushClosed(pushClosed([], batch('a')), batch('b', 'c'))
    const one = popClosed(s)
    expect(one.batch?.tabs.map((t) => t.tab.db)).toEqual(['b', 'c'])
    expect(popClosed(one.rest).batch?.tabs.map((t) => t.tab.db)).toEqual(['a'])
    expect(popClosed([])).toEqual({ batch: null, rest: [] })
  })

  it('forgets the oldest beyond the limit but keeps a large newest batch whole', () => {
    const s = pushClosed(pushClosed(pushClosed([], batch('a'), 3), batch('b', 'c'), 3), batch('d'), 3)
    expect(s.map((b) => b.tabs.length)).toEqual([2, 1])
    expect(pushClosed(s, batch('1', '2', '3', '4', '5'), 3).map((b) => b.tabs.length)).toEqual([5])
    expect(pushClosed(s, { tabs: [], active: -1 })).toEqual(s)
  })

  it('never forgets tabs that wait for their connection', () => {
    const waits: ClosedBatch = { ...batch('w1', 'w2'), waiting: true }
    const s = [batch('1', '2'), batch('3', '4'), batch('5')].reduce((l, b) => pushClosed(l, b, 3), [waits])
    expect(s.map((b) => b.tabs.map((t) => t.tab.db))).toEqual([['w1', 'w2'], ['3', '4'], ['5']])
    expect(waitingTabs(s).map((t) => t.db)).toEqual(['w1', 'w2'])
    // One of them could be opened: the other one goes on waiting.
    const left = replaceClosed(s, waits, waits.tabs.slice(1))
    expect(left[0]).toMatchObject({ waiting: true, active: -1, tabs: [{ tab: { db: 'w2' } }] })
    expect(replaceClosed(left, left[0], [])).toEqual(s.slice(1))
  })

  it('puts reopened tabs back where they were', () => {
    expect(reinsert(['a', 'd', 'b', 'c'], [{ id: 'b', index: 1 }, { id: 'c', index: 2 }])).toEqual(['a', 'b', 'c', 'd'])
    expect(reinsert(['x'], [{ id: 'x', index: 7 }])).toEqual(['x'])
  })
})

describe('recent collections', () => {
  it('moves a collection to the front and keeps a limited number', () => {
    const a = { configId: 'c', db: 'd', coll: 'a' }
    const b = { configId: 'c', db: 'd', coll: 'b' }
    expect(addRecent([b, a], a)).toEqual([a, b])
    let l = [a]
    for (let i = 0; i < 50; i++) l = addRecent(l, { ...a, coll: `n${i}` })
    expect(l).toHaveLength(RECENTS_KEPT)
  })

  it('reads stored text and leaves out what it cannot use', () => {
    expect(parseRecents(null)).toEqual([])
    expect(parseRecents('{')).toEqual([])
    expect(parseRecents('{"a":1}')).toEqual([])
    expect(parseRecents('[{"configId":"c","db":"d","coll":"x","view":true,"extra":1},{"db":"d"},null]')).toEqual([{ configId: 'c', db: 'd', coll: 'x', view: true }])
  })
})

describe('tool names', () => {
  it('uses one name in the tab for each tool', () => {
    expect(toolTitle('compare', { coll: 'orders' })).toBe('orders · Compare & Sync')
    expect(toolTitle('migration', { init: { direction: 'fromSql' } })).toBe('Import from SQL')
    expect(toolTitle('migration')).toBe('Migrate to SQL')
    expect(toolTitle('sql', { coll: 'orders' })).toBe('SQL Query')
    expect(toolTitle('search', { db: 'shop' })).toBe('Find in shop')
    expect(toolTitle('aggregation', { coll: 'top', init: { view: 'top' } })).toBe('top · Edit View')
  })
})
