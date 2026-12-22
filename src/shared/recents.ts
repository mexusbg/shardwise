/** Collections opened lately, newest first, for the start screen. Connections by their saved id. */
export interface RecentCollection {
  configId: string
  db: string
  coll: string
  view?: boolean
}

export const RECENTS_KEPT = 30

const same = (a: RecentCollection, b: RecentCollection): boolean => a.configId === b.configId && a.db === b.db && a.coll === b.coll

export const addRecent = (list: readonly RecentCollection[], r: RecentCollection): RecentCollection[] => [r, ...list.filter((x) => !same(x, r))].slice(0, RECENTS_KEPT)

/** Stored text to a list; anything unusable is left out. */
export function parseRecents(text: string | null): RecentCollection[] {
  try {
    const v: unknown = JSON.parse(text ?? '[]')
    if (!Array.isArray(v)) return []
    return v
      .filter((x): x is RecentCollection => !!x && typeof x === 'object' && ['configId', 'db', 'coll'].every((k) => typeof (x as Record<string, unknown>)[k] === 'string'))
      .map((x) => ({ configId: x.configId, db: x.db, coll: x.coll, ...(x.view === true ? { view: true } : {}) }))
      .slice(0, RECENTS_KEPT)
  } catch {
    return []
  }
}
