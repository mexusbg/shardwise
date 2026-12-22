import type { SavedTab } from './api'

/** Tabs closed together ("Close all") come back together. */
export interface ClosedBatch {
  tabs: ClosedTab[]
  /** Index of the tab that was the active one, -1 when it was not among them. */
  active: number
  /**
   * The user did not close these: their connection could not be opened, or was lost with unsaved scripts. They stay
   * in the saved session and on this list until they are open again.
   */
  waiting?: true
}

export interface ClosedTab {
  tab: SavedTab
  /** Position in the tab row. */
  index: number
}

/** Tabs kept for "Reopen closed tab", over all batches. */
export const CLOSED_TABS_KEPT = 30

/** The newest batch is the last one. Older batches go once more than the limit is kept; the newest and waiting ones always stay whole. */
export function pushClosed(stack: readonly ClosedBatch[], batch: ClosedBatch, keep = CLOSED_TABS_KEPT): ClosedBatch[] {
  if (!batch.tabs.length) return [...stack]
  const out = [...stack, batch]
  let n = out.reduce((sum, b) => sum + (b.waiting ? 0 : b.tabs.length), 0)
  while (n > keep) {
    const old = out.findIndex((b, i) => !b.waiting && i < out.length - 1)
    if (old < 0) break
    n -= out.splice(old, 1)[0].tabs.length
  }
  return out
}

/** The list after some tabs of a batch were opened again; `left` could not be. */
export const replaceClosed = (stack: readonly ClosedBatch[], batch: ClosedBatch, left: ClosedTab[]): ClosedBatch[] =>
  stack.flatMap((b) => (b !== batch ? [b] : left.length ? [{ ...b, tabs: left, active: -1 }] : []))

export const waitingTabs = (stack: readonly ClosedBatch[]): SavedTab[] => stack.flatMap((b) => (b.waiting ? b.tabs.map((t) => t.tab) : []))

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
