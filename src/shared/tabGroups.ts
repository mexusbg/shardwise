/**
 * Tabs in one group, or in two side by side (no DOM, no store).
 *
 * There is always at most one active tab: the one shortcuts, the status bar and the assistant act on. With two groups
 * the other group shows its most recently used tab. All tabs share one order; a group shows its own tabs in it.
 */
export type TabSide = 'left' | 'right'

export interface TabLayout {
  /** Every tab id, in display order. */
  order: string[]
  /** Tabs of the right group; empty = one group. */
  right: string[]
  active: string | null
  /** Used tabs, most recent first. */
  recent: string[]
}

export const isSplit = (l: TabLayout): boolean => l.right.length > 0

export const sideOf = (l: TabLayout, id: string | null): TabSide => (id !== null && l.right.includes(id) ? 'right' : 'left')

export const tabsOn = (l: TabLayout, side: TabSide): string[] => l.order.filter((id) => sideOf(l, id) === side)

export const otherSide = (s: TabSide): TabSide => (s === 'left' ? 'right' : 'left')

/** The tab a group shows: the active one, or its most recently used one in the group without the focus. */
export function shownOn(l: TabLayout, side: TabSide): string | null {
  if (l.active !== null && l.order.includes(l.active) && sideOf(l, l.active) === side) return l.active
  const mine = tabsOn(l, side)
  return l.recent.find((id) => mine.includes(id)) ?? mine[mine.length - 1] ?? null
}

/** No unknown ids, and never an empty left group next to a filled right one. */
function tidy(l: TabLayout): TabLayout {
  const known = new Set(l.order)
  const right = l.right.filter((id) => known.has(id))
  return { ...l, right: right.length === l.order.length ? [] : right, recent: l.recent.filter((id) => known.has(id)) }
}

export function activate(l: TabLayout, id: string | null): TabLayout {
  if (id !== null && !l.order.includes(id)) return l
  return { ...l, active: id, recent: id === null ? l.recent : [id, ...l.recent.filter((x) => x !== id)] }
}

/** A new tab opens in the group that has the focus and becomes the active one. */
export function addTab(l: TabLayout, id: string, side: TabSide = sideOf(l, l.active)): TabLayout {
  const right = side === 'right' && isSplit(l) ? [...l.right, id] : l.right
  return activate({ ...l, order: [...l.order, id], right }, id)
}

/** The active tab moves to the neighbour in the same group; an emptied group closes and the other one takes over. */
export function removeTabs(l: TabLayout, ids: readonly string[]): TabLayout {
  const gone = new Set(ids)
  const next = tidy({ ...l, order: l.order.filter((id) => !gone.has(id)), right: l.right.filter((id) => !gone.has(id)) })
  if (l.active === null || !gone.has(l.active)) return next
  const side = sideOf(l, l.active)
  const group = tabsOn(l, side)
  const at = group.indexOf(l.active)
  const rest = group.filter((id) => !gone.has(id))
  const before = group.slice(0, at).filter((id) => !gone.has(id)).length
  const neighbour = rest.length ? rest[Math.min(before, rest.length - 1)] : shownOn({ ...l, active: null, order: next.order }, otherSide(side))
  return activate({ ...next, active: null }, neighbour)
}

/**
 * Puts a tab into a group, before the tab `before` (at the end without one), and makes it the active tab.
 * The last tab of the left group cannot leave it: the right group then becomes the only one.
 */
export function moveTab(l: TabLayout, id: string, side: TabSide, before: string | null = null): TabLayout {
  if (!l.order.includes(id) || before === id) return l
  const order = l.order.filter((x) => x !== id)
  const at = before === null ? -1 : order.indexOf(before)
  if (at >= 0) order.splice(at, 0, id)
  else {
    // At the end of its new group, which is the end of the row when that group is the last to have tabs there.
    order.push(id)
  }
  const others = l.right.filter((x) => x !== id)
  return activate(tidy({ ...l, order, right: side === 'right' ? [...others, id] : others }), id)
}

/** Back to one group; the order and the active tab stay. */
export const joinGroups = (l: TabLayout): TabLayout => ({ ...l, right: [] })

/** Next or previous tab of the active tab's group (of all tabs when only one group is shown), wrapping around. */
export function stepTab(l: TabLayout, delta: 1 | -1, all = false): string | null {
  const list = all ? l.order : tabsOn(l, sideOf(l, l.active))
  if (list.length < 2 || l.active === null) return null
  const at = list.indexOf(l.active)
  return list[(at + delta + list.length) % list.length]
}

/** Tabs whose shown name another open tab has too: they need the database or connection beside it. */
export function ambiguousTabs(tabs: readonly { id: string; label: string; db: string; conn: string }[]): Map<string, 'db' | 'conn'> {
  const out = new Map<string, 'db' | 'conn'>()
  for (const t of tabs) {
    const same = tabs.filter((x) => x.id !== t.id && x.label === t.label)
    if (!same.length) continue
    // The database tells them apart unless a namesake has the same one on another connection.
    out.set(t.id, same.some((x) => x.db === t.db && x.conn !== t.conn) ? 'conn' : 'db')
  }
  return out
}

/** Below this window width two groups would be too narrow to use: one group is shown (the split is remembered). */
export const SPLIT_MIN_WIDTH = 1100

export const SPLIT_RATIO = { min: 0.2, max: 0.8, start: 0.5 }

export const clampRatio = (r: number): number => (Number.isFinite(r) ? Math.min(SPLIT_RATIO.max, Math.max(SPLIT_RATIO.min, r)) : SPLIT_RATIO.start)
