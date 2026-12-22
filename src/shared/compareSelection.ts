import type { CompareListFilter, SyncCategory, SyncPick, SyncRequest } from './compareApi'

/**
 * Ticked entries of one category: single ones, or everything that matches a filter except some. The second form
 * exists because a category can hold far more entries than the page shows.
 */
export type Selection = { kind: 'some'; ids: ReadonlySet<number> } | { kind: 'all'; filter: CompareListFilter; matched: number; except: ReadonlySet<number> }
export type Selections = Partial<Record<SyncCategory, Selection>>

export const NONE: Selection = { kind: 'some', ids: new Set() }

export const isTicked = (s: Selection, index: number): boolean => (s.kind === 'some' ? s.ids.has(index) : !s.except.has(index))
export const tickedCount = (s: Selection | undefined): number => (!s ? 0 : s.kind === 'some' ? s.ids.size : Math.max(0, s.matched - s.except.size))
export const totalTicked = (all: Selections): number => Object.values(all).reduce((n, s) => n + tickedCount(s), 0)

export function tick(s: Selection, indexes: number[], on: boolean): Selection {
  const set = new Set(s.kind === 'some' ? s.ids : s.except)
  for (const i of indexes) {
    if (on === (s.kind === 'some')) set.add(i)
    else set.delete(i)
  }
  if (s.kind === 'some') return { kind: 'some', ids: set }
  return set.size >= s.matched ? NONE : { ...s, except: set }
}

export const tickAll = (filter: CompareListFilter, matched: number): Selection => ({ kind: 'all', filter, matched, except: new Set() })

/** "All that match" belongs to the filter it was made with: another filter ends it, single ticks stay. */
export const afterFilter = (s: Selection): Selection => (s.kind === 'all' ? NONE : s)

/** Ticks of all lists, and how many a change of the filter took away (told in the Sync dialog). */
export interface Ticks {
  ticked: Selections
  dropped: Partial<Record<SyncCategory, number>>
}
export const NO_TICKS: Ticks = { ticked: {}, dropped: {} }

/** New ticks in one list; what was dropped there before does not matter any more. */
export function retick(t: Ticks, cat: SyncCategory, s: Selection): Ticks {
  const { [cat]: _, ...dropped } = t.dropped
  return { ticked: { ...t.ticked, [cat]: s }, dropped }
}

/** The user filtered one list differently. The other lists keep their filters, and so their ticks. */
export function filterChanged(t: Ticks, cat: SyncCategory): Ticks {
  const s = t.ticked[cat]
  if (!s || afterFilter(s) === s) return t
  return { ticked: { ...t.ticked, [cat]: afterFilter(s) }, dropped: { ...t.dropped, [cat]: tickedCount(s) } }
}

export function pickOf(all: Selections): SyncRequest['pick'] {
  const pick: Partial<Record<SyncCategory, SyncPick>> = {}
  for (const [cat, s] of Object.entries(all) as [SyncCategory, Selection][]) {
    if (!tickedCount(s)) continue
    pick[cat] = s.kind === 'some' ? { indexes: [...s.ids].sort((a, b) => a - b) } : { filter: s.filter, except: [...s.except].sort((a, b) => a - b) }
  }
  return pick
}
