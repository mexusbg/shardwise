import { describe, expect, it } from 'vitest'
import { edgeItem, placeMenu, stepItem, tidyMenu, typedItem } from '@shared/menuNav'
import type { MenuNavItem } from '@shared/menuNav'

const sep: MenuNavItem = { separator: true }
const items: MenuNavItem[] = [{ label: 'Paste', disabled: true }, { label: 'Open shell' }, sep, { label: 'Open playground' }, { label: 'Tools', submenu: [1] }, { label: 'Drop', disabled: true }]

describe('menu keyboard model', () => {
  it('opens on the first enabled item; End goes to the last enabled one', () => {
    expect(edgeItem(items, 'first')).toBe(1)
    expect(edgeItem(items, 'last')).toBe(4)
    expect(edgeItem([sep, { label: 'x', disabled: true }], 'first')).toBe(1)
    expect(edgeItem([], 'first')).toBe(-1)
  })

  it('steps over separators, stops on disabled items and wraps around', () => {
    expect(stepItem(items, 1, 1)).toBe(3)
    expect(stepItem(items, 3, -1)).toBe(1)
    expect(stepItem(items, 4, 1)).toBe(5)
    expect(stepItem(items, 5, 1)).toBe(0)
    expect(stepItem(items, 0, -1)).toBe(5)
    expect(stepItem(items, -1, 1)).toBe(1)
    expect(stepItem(items, -1, -1)).toBe(4)
    expect(stepItem([sep], 0, 1)).toBe(-1)
  })

  it('jumps to typed letters: one letter moves on, a longer prefix narrows down', () => {
    expect(typedItem(items, -1, 'o')).toBe(1)
    expect(typedItem(items, 1, 'o')).toBe(3)
    expect(typedItem(items, 3, 'oo')).toBe(1)
    expect(typedItem(items, 1, 'open p')).toBe(3)
    expect(typedItem(items, 0, 'x')).toBeNull()
    expect(typedItem(items, 0, '')).toBeNull()
  })

  it('drops separators at the ends and in a row, and submenus without items', () => {
    const a = { label: 'a' }
    const b = { label: 'b' }
    expect(tidyMenu([sep, a, sep, sep, { label: 'empty', submenu: [] }, b, sep])).toEqual([a, sep, b])
    expect(tidyMenu([a, sep, { label: 'empty', submenu: [] }])).toEqual([a])
  })
})

describe('menu placement', () => {
  const win = { width: 900, height: 600 }
  it('stays inside a 900x600 window', () => {
    expect(placeMenu({ x: 880, y: 590 }, { width: 240, height: 420 }, win)).toEqual({ x: 656, y: 176 })
    expect(placeMenu({ x: 100, y: 50 }, { width: 240, height: 420 }, win)).toEqual({ x: 100, y: 50 })
    // Taller than the window: starts at the top (the menu scrolls inside).
    expect(placeMenu({ x: 100, y: 300 }, { width: 240, height: 700 }, win).y).toBe(4)
  })

  it('opens a submenu to the right, else to the left of its item', () => {
    expect(placeMenu({ x: 0, y: 40 }, { width: 200, height: 100 }, win, { left: 100, right: 340 })).toEqual({ x: 342, y: 40 })
    expect(placeMenu({ x: 0, y: 40 }, { width: 200, height: 100 }, win, { left: 560, right: 800 })).toEqual({ x: 358, y: 40 })
    // No room on either side: inside the window, over the parent.
    expect(placeMenu({ x: 0, y: 40 }, { width: 500, height: 100 }, win, { left: 300, right: 560 })).toEqual({ x: 396, y: 40 })
  })
})
