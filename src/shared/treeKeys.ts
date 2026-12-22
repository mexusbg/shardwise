/**
 * The connection tree as a flat list of visible rows, and what the keys do on it (WAI-ARIA tree pattern; no DOM).
 *
 * Two rows matter: the selected one, and the cursor, which moves away from it only with Ctrl or Shift held (to build a
 * multi-selection). Without a cursor of its own the selected row is the current one.
 */
import type { CollectionInfo } from './api'

export type TreeRowKind = 'conn' | 'db' | 'coll'

export interface TreeRow {
  kind: TreeRowKind
  key: string
  /** Key of the parent row ('' for connections). */
  parent: string
  name: string
  /** 1 = connection, 2 = database, 3 = collection. */
  level: number
  expandable: boolean
  expanded: boolean
  connId: string
  db?: string
  /** Set on collection rows. */
  view?: boolean
  /** 1-based position among the rows with the same parent, and their number. */
  pos: number
  size: number
}

export interface TreeNote {
  kind: 'note'
  key: string
  level: number
  text: string
  error?: boolean
}

export interface TreeSource {
  connId: string
  name: string
  databases?: readonly { name: string }[]
  loading?: boolean
  error?: string
}

export interface TreeInput {
  conns: readonly TreeSource[]
  expanded: Readonly<Record<string, boolean>>
  /** Collection lists by "connId/db", from the tree and from the filter's own search. */
  lists: Readonly<Record<string, readonly CollectionInfo[] | undefined>>
  filter: string
}

/** Collection matches the filter text: by its name, or as "db.coll" when the text has a dot. */
export function filterMatches(db: string, coll: string, filter: string): boolean {
  const f = filter.trim().toLocaleLowerCase()
  if (!f) return true
  return coll.toLocaleLowerCase().includes(f) || (f.includes('.') && `${db}.${coll}`.toLocaleLowerCase().includes(f))
}

/** Every visible row from top to bottom. With a filter, only databases with a match (or a matching name) are shown; matches are opened. */
export function treeRows({ conns, expanded, lists, filter }: TreeInput): (TreeRow | TreeNote)[] {
  const out: (TreeRow | TreeNote)[] = []
  const f = filter.trim().toLocaleLowerCase()
  conns.forEach((c, ci) => {
    const dbs = (c.databases ?? []).flatMap((d) => {
      const key = `${c.connId}/${d.name}`
      const all = lists[key]
      if (!f) return [{ key, name: d.name, open: !!expanded[key], colls: all }]
      const hits = all?.filter((x) => filterMatches(d.name, x.name, f)) ?? []
      if (hits.length) return [{ key, name: d.name, open: true, colls: hits }]
      // The database itself matches: its collections show as usual when it is opened.
      return d.name.toLocaleLowerCase().includes(f) ? [{ key, name: d.name, open: !!expanded[key], colls: all }] : []
    })
    // A match in a folded connection must not stay hidden.
    const open = !!expanded[c.connId] || (!!f && dbs.length > 0)
    out.push({ kind: 'conn', key: c.connId, parent: '', name: c.name, level: 1, expandable: true, expanded: open, connId: c.connId, pos: ci + 1, size: conns.length })
    if (!open) return
    if (c.error) out.push({ kind: 'note', key: `${c.connId}!error`, level: 2, text: c.error, error: true })
    dbs.forEach((d, di) => {
      out.push({ kind: 'db', key: d.key, parent: c.connId, name: d.name, level: 2, expandable: true, expanded: d.open, connId: c.connId, db: d.name, pos: di + 1, size: dbs.length })
      if (!d.open) return
      if (!d.colls) out.push({ kind: 'note', key: `${d.key}!loading`, level: 3, text: 'Loading…' })
      else if (!d.colls.length) out.push({ kind: 'note', key: `${d.key}!empty`, level: 3, text: 'no collections' })
      const n = d.colls?.length ?? 0
      d.colls?.forEach((x, xi) => {
        out.push({ kind: 'coll', key: `${d.key}/${x.name}`, parent: d.key, name: x.name, level: 3, expandable: false, expanded: false, connId: c.connId, db: d.name, view: x.type === 'view', pos: xi + 1, size: n })
      })
    })
  })
  return out
}

export const isTreeRow = (r: TreeRow | TreeNote): r is TreeRow => r.kind !== 'note'

export type TreeAction =
  /** Select this row alone. */
  | { do: 'select'; key: string }
  /** Move the cursor only. */
  | { do: 'cursor'; key: string }
  /** Select from the selected row to this one. */
  | { do: 'range'; key: string }
  /** Add this row to the selection, or take it out. */
  | { do: 'pick'; key: string }
  | { do: 'expand'; key: string; open: boolean }
  /** Open the collection, or fold / unfold the row. */
  | { do: 'open'; key: string }

export interface TreeKeyEvent {
  key: string
  ctrl?: boolean
  shift?: boolean
}

/** Rows PageUp and PageDown move by. */
export const TREE_PAGE = 10

/** What a key does with `current` as the current row; null = the tree does not use this key. */
export function treeKey(rows: readonly TreeRow[], current: string | null, e: TreeKeyEvent): TreeAction | null {
  if (!rows.length) return null
  const at = rows.findIndex((r) => r.key === current)
  const row = rows[at] as TreeRow | undefined
  const go = (i: number): TreeAction => {
    const key = rows[Math.min(rows.length - 1, Math.max(0, i))].key
    if (e.shift) return { do: 'range', key }
    return { do: e.ctrl ? 'cursor' : 'select', key }
  }
  switch (e.key) {
    case 'ArrowDown':
      return go(at + 1)
    case 'ArrowUp':
      return go(at < 0 ? rows.length - 1 : at - 1)
    case 'Home':
      return go(0)
    case 'End':
      return go(rows.length - 1)
    case 'PageDown':
      return go(at + TREE_PAGE)
    case 'PageUp':
      return go(at - TREE_PAGE)
  }
  if (e.ctrl && e.key !== ' ') return null
  if (!row) return e.key === 'ArrowRight' || e.key === 'ArrowLeft' ? go(0) : null
  switch (e.key) {
    case 'ArrowRight': {
      if (!row.expandable) return null
      if (!row.expanded) return { do: 'expand', key: row.key, open: true }
      const child = rows[at + 1]
      return child?.parent === row.key ? { do: 'select', key: child.key } : null
    }
    case 'ArrowLeft':
      if (row.expandable && row.expanded) return { do: 'expand', key: row.key, open: false }
      return row.parent ? { do: 'select', key: row.parent } : null
    case 'Enter':
      return { do: 'open', key: row.key }
    case ' ':
      return e.shift ? { do: 'range', key: row.key } : { do: 'pick', key: row.key }
  }
  return null
}

/** Rows that can be selected together with `key`: the collections of one database, or the databases of one connection. */
export function selectableSiblings(rows: readonly TreeRow[], key: string): string[] {
  const row = rows.find((r) => r.key === key)
  if (!row || row.kind === 'conn') return []
  return rows.filter((r) => r.parent === row.parent).map((r) => r.key)
}
