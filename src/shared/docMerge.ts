import type { Doc } from './api'
import { isPlainDoc } from './bsonValue'
import { sameValue } from './docEdit'

/**
 * Two people changed the same document: `mine` and `theirs` both started from `base`. The result is `theirs` with
 * only my own change applied to it. Where that is not clear without doubt, nothing is guessed: `lost` names the
 * places where the other person's change would disappear.
 */
export type MergeResult = { doc: Doc; lost?: undefined } | { doc?: undefined; lost: string[] }

const has = (o: Doc, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)
/** JavaScript puts these first, so their position says nothing. */
const numberLike = (k: string): boolean => /^(0|[1-9]\d{0,9})$/.test(k)
const sameOrder = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i])

export function mergeEdit(base: Doc, mine: Doc, theirs: Doc): MergeResult {
  const lost: string[] = []
  const doc = fields(base, mine, theirs, [], lost)
  return lost.length ? { lost: [...new Set(lost)] } : { doc }
}

const at = (path: readonly string[]): string => path.join('.') || 'the whole document'

function value(base: unknown, mine: unknown, theirs: unknown, path: string[], lost: string[]): unknown {
  if (sameValue(mine, theirs) || sameValue(base, mine)) return theirs
  if (sameValue(base, theirs)) return mine
  if (isPlainDoc(base) && isPlainDoc(mine) && isPlainDoc(theirs)) return fields(base, mine, theirs, path, lost)
  if (Array.isArray(base) && Array.isArray(mine) && Array.isArray(theirs)) return elements(base, mine, theirs, path, lost)
  lost.push(at(path))
  return theirs
}

function fields(base: Doc, mine: Doc, theirs: Doc, path: string[], lost: string[]): Doc {
  const out = new Map<string, unknown>()
  for (const k of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
    const here = [...path, k]
    if (has(mine, k) && has(theirs, k)) {
      // Added by both, or changed by one or both.
      if (has(base, k)) out.set(k, value(base[k], mine[k], theirs[k], here, lost))
      else if (sameValue(mine[k], theirs[k])) out.set(k, theirs[k])
      else lost.push(at(here))
    } else if (has(mine, k)) {
      // They removed it (then it stays removed, unless I changed it), or I added it.
      if (!has(base, k)) out.set(k, mine[k])
      else if (!sameValue(base[k], mine[k])) lost.push(at(here))
    } else if (!has(base, k)) out.set(k, theirs[k])
    else if (!sameValue(base[k], theirs[k])) lost.push(at(here))
  }

  const common = (o: Doc): string[] => Object.keys(o).filter((k) => !numberLike(k) && has(base, k) && has(mine, k) && has(theirs, k))
  const reordered = (o: Doc): boolean => !sameOrder(common(base), common(o))
  if (reordered(mine) && reordered(theirs) && !sameOrder(common(mine), common(theirs))) lost.push(`${at(path)} (order of the fields)`)
  // The order of whoever changed it; the other one's new fields go behind the field they stood behind.
  const [first, second] = reordered(mine) ? [mine, theirs] : [theirs, mine]
  const order = Object.keys(first).filter((k) => out.has(k))
  let after = -1
  for (const k of Object.keys(second)) {
    if (!out.has(k)) continue
    const i = order.indexOf(k)
    if (i >= 0) after = i
    else order.splice(++after, 0, k)
  }
  return Object.fromEntries(order.map((k) => [k, out.get(k)]))
}

/** What somebody did to a list, by the positions it had before. */
interface ListEdit {
  /** Position → new value. */
  changed: Map<number, unknown>
  removed: Set<number>
  /** Added at the end. */
  added: unknown[]
}

const includes = (list: readonly unknown[], v: unknown): boolean => list.some((x) => sameValue(x, v))

/** Null when the edit can be read in more than one way (elements moved, inserted in the middle, equal elements). */
function listEdit(base: readonly unknown[], next: readonly unknown[]): ListEdit | null {
  // Only added at the end.
  if (next.length >= base.length && base.every((x, i) => sameValue(x, next[i]))) return { changed: new Map(), removed: new Set(), added: next.slice(base.length) }
  if (base.some((x, i) => includes(base.slice(i + 1), x))) return null
  const from = next.map((x) => base.findIndex((b) => sameValue(b, x)))
  const known = from.filter((i) => i >= 0)
  // Elements that were there before moved, or are there twice.
  if (known.some((x, i) => i > 0 && x <= known[i - 1])) return null
  // Changed in place: everything that is still there kept its position.
  if (next.length >= base.length && from.every((b, i) => b < 0 || b === i)) {
    return { changed: new Map(base.flatMap((_, i) => (from[i] < 0 ? [[i, next[i]] as const] : []))), removed: new Set(), added: next.slice(base.length) }
  }
  // Removed, and perhaps added at the end.
  if (from.slice(0, known.length).some((i) => i < 0)) return null
  return { changed: new Map(), removed: new Set(base.map((_, i) => i).filter((i) => !known.includes(i))), added: next.slice(known.length) }
}

/** The same element for sure: both still carry the id it had. */
function sameElement(base: unknown, mine: unknown, theirs: unknown): boolean {
  if (!isPlainDoc(base) || !isPlainDoc(mine) || !isPlainDoc(theirs)) return false
  return ['_id', 'id'].some((k) => has(base, k) && has(mine, k) && has(theirs, k) && sameValue(base[k], mine[k]) && sameValue(base[k], theirs[k]))
}

function elements(base: unknown[], mine: unknown[], theirs: unknown[], path: string[], lost: string[]): unknown[] {
  const m = listEdit(base, mine)
  const t = listEdit(base, theirs)
  const onlyAdded = (e: ListEdit): boolean => !e.changed.size && !e.removed.size
  const unclear = (): unknown[] => {
    lost.push(at(path))
    return theirs
  }
  // Something both added may be meant once or twice.
  const twice = (a: readonly unknown[], b: readonly unknown[]): boolean => a.some((x) => includes(b, x))
  if (t && onlyAdded(t)) return twice(t.added, m ? m.added : mine) ? unclear() : m ? [...applied(base, m), ...t.added, ...m.added] : [...mine, ...t.added]
  if (m && onlyAdded(m)) return twice(m.added, t ? t.added : theirs) ? unclear() : [...theirs, ...m.added]
  if (!m || !t || twice(t.added, m.added)) return unclear()

  const out: unknown[] = []
  base.forEach((b, i) => {
    const [gone, theirsGone] = [m.removed.has(i), t.removed.has(i)]
    if ((gone && t.changed.has(i)) || (theirsGone && m.changed.has(i))) return void lost.push(at([...path, String(i)]))
    if (gone || theirsGone) return
    const [a, c] = [m.changed.has(i) ? m.changed.get(i) : b, t.changed.has(i) ? t.changed.get(i) : b]
    if (m.changed.has(i) && t.changed.has(i) && !sameValue(a, c) && !sameElement(b, a, c)) return void lost.push(at([...path, String(i)]))
    out.push(value(b, a, c, [...path, String(i)], lost))
  })
  return [...out, ...t.added, ...m.added]
}

const applied = (base: readonly unknown[], e: ListEdit): unknown[] => base.flatMap((b, i) => (e.removed.has(i) ? [] : [e.changed.has(i) ? e.changed.get(i) : b]))
