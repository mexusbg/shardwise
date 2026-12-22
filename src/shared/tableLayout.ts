import { isPlainDoc } from './bsonValue'
import { getPath, joinPath } from './docPaths'

/*
 * Columns of the table view and how the user arranged them. Columns are named by their path below the level that is
 * shown (`address`, or `address.city` when nested fields are shown as columns); the layout uses full paths, so every
 * level keeps its own arrangement.
 */

export interface TableLayout {
  /** Fields of nested objects as columns of their own. */
  flat?: boolean
  /** Columns from A to Z instead of the order of the documents; an arrangement by hand (`order`) goes first. */
  byName?: boolean
  /** Full paths, arranged by hand; columns that are not listed follow the column they come after in the documents. */
  order?: string[]
  /** Full paths of the columns that stay on the left. */
  pinned?: string[]
  hidden?: string[]
  /** Pixels by full path. */
  widths?: Record<string, number>
}

/** Column of a level whose values are not objects (inside an array). */
export const SCALAR_COL = '(value)'

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)

function keysOf(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((_, i) => String(i))
  return isPlainDoc(v) ? Object.keys(v) : []
}

/** Objects that can be shown as separate columns: a name with a dot would look like a nested field. */
const canFlatten = (v: unknown): v is Record<string, unknown> => isPlainDoc(v) && Object.keys(v).length > 0 && Object.keys(v).every((k) => k && !k.includes('.'))

/** Columns of the shown level in first-seen order, `_id` first. */
export function naturalColumns(values: readonly unknown[], flat = false): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const add = (c: string): void => {
    if (seen.has(c)) return
    seen.add(c)
    out.push(c)
  }
  // A field that really is named "a.b" must not meet the column of `b` inside `a`.
  const dotted = flat ? new Set(values.flatMap((v) => keysOf(v).filter((k) => k.includes('.')).map((k) => k.split('.')[0]))) : new Set<string>()
  const walk = (v: unknown, path: string): void => {
    if (canFlatten(v) && !dotted.has(path.split('.')[0])) for (const k of Object.keys(v)) walk(v[k], joinPath(path, k))
    else add(path)
  }
  let scalar = false
  for (const v of values) {
    if (v === undefined) continue
    if (!isPlainDoc(v) && !Array.isArray(v)) scalar = true
    for (const k of keysOf(v)) {
      if (flat && !k.includes('.')) walk((v as Record<string, unknown>)[k], k)
      else add(k)
    }
  }
  const ids = out.filter((c) => c === '_id' || c.startsWith('_id.'))
  const rest = ids.length ? out.filter((c) => !ids.includes(c)) : out
  return [...(scalar ? [SCALAR_COL] : []), ...ids, ...rest]
}

/** Value of a column in a row of the shown level. */
export function columnValue(rowValue: unknown, column: string): { v: unknown; missing: boolean } {
  const none = { v: undefined, missing: true }
  if (column === SCALAR_COL) return isPlainDoc(rowValue) || Array.isArray(rowValue) || rowValue === undefined ? none : { v: rowValue, missing: false }
  if (Array.isArray(rowValue)) {
    if (/^\d+$/.test(column)) return Number(column) < rowValue.length ? { v: rowValue[Number(column)], missing: false } : none
  } else if (!isPlainDoc(rowValue)) return none
  else if (hasOwn(rowValue, column)) return { v: rowValue[column], missing: false }
  if (!column.includes('.')) return none
  const at = column.lastIndexOf('.')
  const parent = getPath(rowValue, column.slice(0, at))
  const key = column.slice(at + 1)
  return isPlainDoc(parent) && hasOwn(parent, key) ? { v: parent[key], missing: false } : none
}

export const columnPath = (base: string, column: string): string => (column === SCALAR_COL ? base : joinPath(base, column))

export interface Arranged {
  /** Shown columns, pinned ones first. */
  columns: string[]
  /** How many of them are pinned. */
  pinned: number
  /** All columns of the level in their order, hidden ones too. */
  all: string[]
}

const byName = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })

/** The order the user chose: by hand, by name, or as in the documents. */
export function arrangeColumns(natural: readonly string[], base: string, l: TableLayout, hidden: readonly string[] = l.hidden ?? []): Arranged {
  const start = l.byName ? [...natural.filter((c) => c === SCALAR_COL || c === '_id'), ...natural.filter((c) => c !== SCALAR_COL && c !== '_id').sort(byName)] : [...natural]
  const rank = new Map((l.order ?? []).map((p, i) => [p, i]))
  const known = start.filter((c) => rank.has(columnPath(base, c))).sort((a, b) => rank.get(columnPath(base, a))! - rank.get(columnPath(base, b))!)
  let all = start
  if (known.length) {
    all = [...known]
    start.forEach((c, i) => {
      if (rank.has(columnPath(base, c))) return
      // A field nobody arranged yet stays behind its neighbour in the documents.
      const before = i ? all.indexOf(start[i - 1]) : -1
      all.splice(before + 1, 0, c)
    })
  }
  const pinRank = new Map((l.pinned ?? []).map((p, i) => [p, i]))
  const isPinned = (c: string): boolean => pinRank.has(columnPath(base, c))
  const pinned = all.filter(isPinned).sort((a, b) => pinRank.get(columnPath(base, a))! - pinRank.get(columnPath(base, b))!)
  all = [...pinned, ...all.filter((c) => !isPinned(c))]
  const off = new Set(hidden)
  const shown = (c: string): boolean => !off.has(columnPath(base, c))
  return { columns: all.filter(shown), pinned: pinned.filter(shown).length, all }
}

/**
 * Layout after moving `column` before the shown column at `to` (the end when `to` is the number of columns). Moving
 * into or out of the pinned columns pins or unpins it.
 */
export function moveColumn(l: TableLayout, base: string, a: Arranged, column: string, to: number): TableLayout {
  const from = a.columns.indexOf(column)
  if (from < 0 || to === from) return l
  const path = columnPath(base, column)
  const before = a.columns[to]
  const wasPinned = from < a.pinned
  const pin = wasPinned ? to <= a.pinned : to < a.pinned
  if (wasPinned === pin && to === from + 1) return l
  const all = a.all.filter((c) => c !== column)
  all.splice(before === undefined || before === column ? all.length : all.indexOf(before), 0, column)
  const paths = all.map((c) => columnPath(base, c))
  // The arrangement of other levels stays as it is.
  const here = new Set(paths)
  const order = [...(l.order ?? []).filter((p) => !here.has(p)), ...paths]
  const pins = new Set([...(l.pinned ?? []).filter((p) => p !== path), ...(pin ? [path] : [])])
  const pinned = [...(l.pinned ?? []).filter((p) => !here.has(p)), ...paths.filter((p) => pins.has(p))]
  return { ...l, order, pinned }
}

export function togglePin(l: TableLayout, path: string): TableLayout {
  const pins = l.pinned ?? []
  return { ...l, pinned: pins.includes(path) ? pins.filter((p) => p !== path) : [...pins, path] }
}

/** Nothing arranged. */
export const isDefaultLayout = (l: TableLayout | undefined): boolean =>
  !l || (!l.flat && !l.byName && !l.order?.length && !l.pinned?.length && !l.hidden?.length && !Object.keys(l.widths ?? {}).length)

// ---------------------------------------------------------------------------
// Layouts of all collections, as kept in the renderer
// ---------------------------------------------------------------------------

/** By connection and collection (see `viewKey`), most recent last. */
export type LayoutMap = Record<string, TableLayout>

export const LAYOUTS_MAX = 300

const texts = (v: unknown): string[] | undefined => {
  const out = Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  return out.length ? out : undefined
}

function readLayout(v: unknown): TableLayout | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  const widths = o.widths && typeof o.widths === 'object' && !Array.isArray(o.widths) ? Object.entries(o.widths).filter(([, w]) => typeof w === 'number' && w >= MIN_WIDTH && w <= MAX_WIDTH) : []
  const l: TableLayout = {
    ...(o.flat === true ? { flat: true } : {}),
    ...(o.byName === true ? { byName: true } : {}),
    order: texts(o.order),
    pinned: texts(o.pinned),
    hidden: texts(o.hidden),
    ...(widths.length ? { widths: Object.fromEntries(widths) as Record<string, number> } : {})
  }
  return isDefaultLayout(l) ? null : (JSON.parse(JSON.stringify(l)) as TableLayout)
}

export const MIN_WIDTH = 50
export const MAX_WIDTH = 2000

/** Reads stored JSON; anything malformed is left out. */
export function parseLayouts(text: string | null): LayoutMap {
  if (!text) return {}
  try {
    const raw = JSON.parse(text) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    return Object.fromEntries(
      Object.entries(raw).flatMap(([k, v]) => {
        const l = readLayout(v)
        return l ? [[k, l]] : []
      })
    )
  } catch {
    return {}
  }
}

/** Map with this layout as the most recent one; a default layout is removed. */
export function withLayoutOf(map: LayoutMap, key: string, l: TableLayout, max = LAYOUTS_MAX): LayoutMap {
  const rest = Object.entries(map).filter(([k]) => k !== key)
  if (isDefaultLayout(l)) return Object.fromEntries(rest)
  return Object.fromEntries([...rest.slice(Math.max(0, rest.length - (max - 1))), [key, l]])
}
