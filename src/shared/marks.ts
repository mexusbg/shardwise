/** Colour and note of a database or collection. Kept in the app, never on the server. */
export interface Mark {
  /** Saved connection. */
  configId: string
  db: string
  /** Missing: the mark of the database. */
  coll?: string
  color?: string
  note?: string
}

export type MarkTarget = Pick<Mark, 'configId' | 'db' | 'coll'>

/** The colours offered for connections, databases and collections. */
export const MARK_COLORS: readonly [string, string][] = [
  ['', 'No colour'],
  ['#13aa52', 'Green'],
  ['#1f6feb', 'Blue'],
  ['#8a3ffc', 'Purple'],
  ['#d1242f', 'Red'],
  ['#e36209', 'Orange'],
  ['#bf8700', 'Yellow'],
  ['#0aa198', 'Teal']
]

export const NOTE_LIMIT = 2000

export const markKey = (t: MarkTarget): string => JSON.stringify([t.configId, t.db, t.coll ?? null])

/** The list with the mark of one target replaced; one without colour and note is removed. */
export function withMark(list: readonly Mark[], mark: Mark): Mark[] {
  const color = MARK_COLORS.some(([c]) => c && c === mark.color) ? mark.color : undefined
  const note = mark.note?.trim().slice(0, NOTE_LIMIT) || undefined
  const rest = list.filter((m) => markKey(m) !== markKey(mark))
  if (!color && !note) return rest
  return [...rest, { configId: mark.configId, db: mark.db, ...(mark.coll ? { coll: mark.coll } : {}), ...(color ? { color } : {}), ...(note ? { note } : {}) }]
}

/** A renamed collection keeps its mark. */
export const renamedMarks = (list: readonly Mark[], t: MarkTarget, name: string): Mark[] => {
  const old = list.find((m) => markKey(m) === markKey(t))
  return old && t.coll ? withMark(list.filter((m) => m !== old), { ...old, coll: name }) : [...list]
}
