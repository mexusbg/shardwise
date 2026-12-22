import { describe, expect, it } from 'vitest'
import { activate, addTab, ambiguousTabs, clampRatio, isSplit, joinGroups, moveTab, removeTabs, shownOn, sideOf, stepTab, tabsOn } from '@shared/tabGroups'
import type { TabLayout } from '@shared/tabGroups'

const start = (n: number): TabLayout => Array.from({ length: n }, (_, i) => `t${i + 1}`).reduce<TabLayout>((l, id) => addTab(l, id), { order: [], right: [], active: null, recent: [] })

describe('one tab group', () => {
  it('adds at the end and activates', () => {
    const l = start(3)
    expect(l.order).toEqual(['t1', 't2', 't3'])
    expect(l.active).toBe('t3')
    expect(isSplit(l)).toBe(false)
    expect(shownOn(l, 'left')).toBe('t3')
    expect(shownOn(l, 'right')).toBeNull()
  })

  it('closing the active tab goes to the tab that takes its place', () => {
    expect(removeTabs(activate(start(3), 't2'), ['t2']).active).toBe('t3')
    expect(removeTabs(start(3), ['t3']).active).toBe('t2')
    expect(removeTabs(start(3), ['t1']).active).toBe('t3')
    expect(removeTabs(start(3), ['t1', 't2', 't3'])).toEqual({ order: [], right: [], active: null, recent: [] })
  })

  it('steps through the tabs and wraps around', () => {
    expect(stepTab(start(3), 1)).toBe('t1')
    expect(stepTab(start(3), -1)).toBe('t2')
    expect(stepTab(start(1), 1)).toBeNull()
  })
})

describe('two tab groups', () => {
  const split = moveTab(start(4), 't4', 'right')

  it('moves a tab to the right group and keeps the other group on its last used tab', () => {
    expect(tabsOn(split, 'left')).toEqual(['t1', 't2', 't3'])
    expect(tabsOn(split, 'right')).toEqual(['t4'])
    expect(split.active).toBe('t4')
    expect(shownOn(split, 'left')).toBe('t3')
    const l = activate(split, 't1')
    expect(shownOn(l, 'left')).toBe('t1')
    expect(shownOn(l, 'right')).toBe('t4')
  })

  it('opens new tabs in the group with the focus', () => {
    expect(sideOf(addTab(split, 'n'), 'n')).toBe('right')
    expect(sideOf(addTab(activate(split, 't1'), 'n'), 'n')).toBe('left')
    // Not split: a requested right side stays one group.
    expect(isSplit(addTab(start(1), 'n', 'right'))).toBe(false)
  })

  it('never leaves an empty group', () => {
    const l = removeTabs(split, ['t4'])
    expect(isSplit(l)).toBe(false)
    expect(l.active).toBe('t3')
    const only = removeTabs(split, ['t1', 't2', 't3'])
    expect(only.right).toEqual([])
    expect(only.active).toBe('t4')
    // The only tab cannot be split off.
    expect(isSplit(moveTab(start(1), 't1', 'right'))).toBe(false)
    // Moving the last left tab over joins the groups.
    const two = moveTab(start(2), 't2', 'right')
    expect(isSplit(moveTab(two, 't1', 'right'))).toBe(false)
  })

  it('closing the active tab of a group keeps the focus there', () => {
    const l = moveTab(moveTab(start(4), 't3', 'right'), 't4', 'right')
    const after = removeTabs(l, ['t4'])
    expect(after.active).toBe('t3')
    expect(sideOf(after, after.active)).toBe('right')
  })

  it('drops a tab before another one, within a group or across', () => {
    expect(tabsOn(moveTab(start(3), 't3', 'left', 't1'), 'left')).toEqual(['t3', 't1', 't2'])
    const l = moveTab(split, 't1', 'right', 't4')
    expect(tabsOn(l, 'right')).toEqual(['t1', 't4'])
    expect(tabsOn(l, 'left')).toEqual(['t2', 't3'])
    expect(moveTab(split, 't1', 'left', 't1')).toBe(split)
  })

  it('steps inside the group, or through all tabs when only one group fits', () => {
    const l = activate(split, 't3')
    expect(stepTab(l, 1)).toBe('t1')
    expect(stepTab(l, 1, true)).toBe('t4')
    expect(stepTab(split, 1)).toBeNull()
  })

  it('joins without losing order or focus', () => {
    const l = joinGroups(split)
    expect(l.order).toEqual(['t1', 't2', 't3', 't4'])
    expect(l.active).toBe('t4')
    expect(shownOn(l, 'left')).toBe('t4')
  })
})

describe('tab names and split size', () => {
  it('marks tabs with equal names by database, or by connection when that is equal too', () => {
    const t = (id: string, label: string, db: string, conn: string): { id: string; label: string; db: string; conn: string } => ({ id, label, db, conn })
    const m = ambiguousTabs([t('a', 'orders', 'shop', 'c1'), t('b', 'orders', 'shop', 'c2'), t('c', 'orders', 'archive', 'c1'), t('d', 'users', 'shop', 'c1')])
    expect(m.get('a')).toBe('conn')
    expect(m.get('b')).toBe('conn')
    expect(m.get('c')).toBe('db')
    expect(m.has('d')).toBe(false)
  })

  it('keeps the split between a fifth and four fifths', () => {
    expect(clampRatio(0.05)).toBe(0.2)
    expect(clampRatio(0.95)).toBe(0.8)
    expect(clampRatio(Number('x'))).toBe(0.5)
  })
})
