import type { SavedTab } from './api'

/** Tabs closed together ("Close all") come back together. */
export interface ClosedBatch {
  tabs: ClosedTab[]
  /** Index of the tab that was the active one, -1 when it was not among them. */
  active: number
}

export interface ClosedTab {
  tab: SavedTab
  /** Position in the tab row. */
  index: number
}

/** Tabs kept for "Reopen closed tab", over all batches. */
export const CLOSED_TABS_KEPT = 30

/** The newest batch is the last one. Older batches go once more than the limit is kept; the newest always stays whole. */
export function pushClosed(stack: readonly ClosedBatch[], batch: ClosedBatch, keep = CLOSED_TABS_KEPT): ClosedBatch[] {
  if (!batch.tabs.length) return [...stack]
  const out = [...stack, batch]
  let n = out.reduce((sum, b) => sum + b.tabs.length, 0)
  while (out.length > 1 && n > keep) n -= out.shift()!.tabs.length
  return out
}

export function popClosed(stack: readonly ClosedBatch[]): { batch: ClosedBatch | null; rest: ClosedBatch[] } {
  return stack.length ? { batch: stack[stack.length - 1], rest: stack.slice(0, -1) } : { batch: null, rest: [] }
}

/** Ids of `order` with the reopened tabs put back at their old positions (or at the end, when the row is shorter now). */
export function reinsert(order: readonly string[], back: readonly { id: string; index: number }[]): string[] {
  const ids = new Set(back.map((b) => b.id))
  const out = order.filter((id) => !ids.has(id))
  for (const b of [...back].sort((x, y) => x.index - y.index)) out.splice(Math.min(b.index, out.length), 0, b.id)
  return out
}
