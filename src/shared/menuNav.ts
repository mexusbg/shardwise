/** Keyboard model and placement of context menus (no DOM): which item gets the focus next, and where a menu fits. */

export interface MenuNavItem {
  separator?: boolean
  label?: string
  disabled?: boolean
  submenu?: readonly unknown[]
}

const usable = (i: MenuNavItem | undefined): boolean => !!i && !i.separator
const enabled = (i: MenuNavItem | undefined): boolean => usable(i) && !i!.disabled

/** First (or last) item to focus when a menu opens: an enabled one, else any item; -1 for an empty menu. */
export function edgeItem(items: readonly MenuNavItem[], end: 'first' | 'last'): number {
  const order = items.map((_, i) => i)
  if (end === 'last') order.reverse()
  return order.find((i) => enabled(items[i])) ?? order.find((i) => usable(items[i])) ?? -1
}

/**
 * Next item up or down, wrapping around. Separators are skipped; disabled items are not, so a screen reader or a
 * keyboard user finds out that the action exists.
 */
export function stepItem(items: readonly MenuNavItem[], from: number, dir: 1 | -1): number {
  const n = items.length
  if (from < 0) return edgeItem(items, dir === 1 ? 'first' : 'last')
  for (let k = 1; k <= n; k++) {
    const i = (from + dir * k + n * k) % n
    if (usable(items[i])) return i
  }
  return -1
}

/** Item to focus for the typed letters, starting after the current one; null when none starts with them. */
export function typedItem(items: readonly MenuNavItem[], from: number, typed: string): number | null {
  const lower = typed.toLocaleLowerCase()
  if (!lower) return null
  const repeated = [...lower].every((c) => c === lower[0])
  const prefix = repeated ? lower[0] : lower
  const n = items.length
  // One letter (or the same one again) moves on; a longer prefix may stay on the current item.
  const start = repeated || from < 0 ? from + 1 : from
  for (let k = 0; k < n; k++) {
    const i = (start + k) % n
    if (usable(items[i]) && items[i].label?.toLocaleLowerCase().startsWith(prefix)) return i
  }
  return null
}

/** Without leading, trailing and doubled separators and without empty submenus (menus are put together from parts). */
export function tidyMenu<T extends object>(items: readonly T[]): T[] {
  const nav = (x: T): MenuNavItem => x as MenuNavItem
  const kept = items.filter((i) => !nav(i).submenu || nav(i).submenu!.length > 0)
  return kept.filter((it, i) => {
    if (!nav(it).separator) return true
    const next = kept[i + 1]
    return i > 0 && !!next && !nav(next).separator && kept.slice(0, i).some((x) => !nav(x).separator)
  })
}

export interface Size {
  width: number
  height: number
}

const EDGE = 4

/**
 * Top-left corner of a menu of `size` in a window of `win`. A submenu passes the left and right edge of its parent
 * item: it opens to the right of it, or to the left when there is no room.
 */
export function placeMenu(at: { x: number; y: number }, size: Size, win: Size, parent?: { left: number; right: number }): { x: number; y: number } {
  const clamp = (v: number, max: number): number => Math.max(EDGE, Math.min(v, max))
  const maxX = win.width - size.width - EDGE
  const y = clamp(at.y, win.height - size.height - EDGE)
  if (!parent) return { x: clamp(at.x, maxX), y }
  const right = parent.right + 2
  if (right <= maxX) return { x: right, y }
  const left = parent.left - size.width - 2
  return { x: left >= EDGE ? left : clamp(right, maxX), y }
}
