import type { SavedSession } from './api'
import type { ClosedBatch } from './closedTabs'

/**
 * Drafts of scripts without a file are kept by title, so no two of them may have the same one: they would overwrite
 * each other's draft.
 */
export function takenTitles(open: readonly string[], closed: readonly ClosedBatch[], pending: SavedSession | null): Set<string> {
  const saved = [...closed.flatMap((b) => b.tabs.map((t) => t.tab)), ...(pending?.tabs ?? [])]
  return new Set([...open, ...saved.flatMap((t) => (t.kind === 'playground' && !t.filePath ? [t.title] : []))])
}

/** "Report", or "Report (2)" when that is taken. */
export function freeTitle(title: string, taken: ReadonlySet<string>): string {
  let out = title
  for (let n = 2; taken.has(out); n++) out = `${title} (${n})`
  return out
}
