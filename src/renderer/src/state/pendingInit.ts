/**
 * What was typed in a tool within the last moments and is not in its tab yet (see keepInit.ts). Closing or duplicating
 * a tab writes it first. Without imports, because the store uses it.
 */
const pending = new Set<{ tabId: string; write: () => void }>()

/** Returns how to take it back. */
export function addPending(tabId: string, write: () => void): () => void {
  const p = { tabId, write }
  pending.add(p)
  return () => void pending.delete(p)
}

export function flushPending(tabIds: readonly string[]): void {
  for (const p of [...pending]) {
    if (!tabIds.includes(p.tabId)) continue
    pending.delete(p)
    p.write()
  }
}
