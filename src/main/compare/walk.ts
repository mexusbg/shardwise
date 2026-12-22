import type { CompareOptions, CompareRequest } from '@shared/compareApi'
import { array, compareNumbers, docVal, document, element, elementBytes, fieldsOf, isContainer, isNumber, numberKey, numbersClose, sameBytes, T } from './raw'
import type { El, Val } from './raw'

/*
 * Field-level comparison of two raw documents, and the merge that a "set the differing fields" sync writes.
 * Both follow the same rules (chosen fields, ignored fields, loose options), so what the comparison calls equal
 * is left alone by the merge.
 */

/** Field paths as a tree; `true` = the whole field. */
export type Tree = Map<string, Tree | true>

export function treeOf(paths: string[][]): Tree {
  const root: Tree = new Map()
  for (const segs of paths) {
    let node = root
    for (let i = 0; i < segs.length; i++) {
      const cur = node.get(segs[i])
      if (cur === true) break
      if (i === segs.length - 1) node.set(segs[i], true)
      else if (cur) node = cur
      else {
        const next: Tree = new Map()
        node.set(segs[i], next)
        node = next
      }
    }
  }
  return root
}

export const splitPath = (p: string): string[] => p.trim().split('.')
/** A path as typed; list items may be written as in the results, `items[].price` or `items[0].price`. */
export const pathForms = (p: string): string[][] =>
  [...new Set([p, p.replace(/\[(\d*)\]/g, (_, n: string) => n && `.${n}`)])].map((f) => splitPath(f).filter(Boolean)).filter((s) => s.length)
const segsOf = (paths: string[]): string[][] => paths.flatMap(pathForms)

/*
 * A path goes through lists without naming positions: `items.price` is the price of every item. A position that is
 * named all the same (`items.0.price`) stands for every item as well, but only in a list; in an object it is a name.
 */
const POSITION = /^\d+$/
/** What a node of a tree means inside a list, where that is something else. */
const inLists = new WeakMap<Tree, Tree | true>()

function joined(a: Tree | true, b: Tree | true): Tree | true {
  if (a === true || b === true) return true
  const out: Tree = new Map(a)
  for (const [name, node] of b) {
    const has = out.get(name)
    const both = has === undefined ? node : joined(has, node)
    out.set(name, both === true ? both : withPositions(both))
  }
  return out
}
function lifted(t: Tree): Tree | true {
  let out: Tree | true = t
  for (const [name, node] of t) if (POSITION.test(name)) out = joined(out, node === true ? node : lifted(node))
  return out
}
function withPositions(t: Tree): Tree {
  for (const node of t.values()) if (node !== true && !inLists.has(node)) withPositions(node)
  if ([...t.keys()].some((k) => POSITION.test(k))) inLists.set(t, lifted(t))
  return t
}

/** Does a document have a field at this path? */
export function hasPath(v: Val, segs: string[], at = 0): boolean {
  if (at === segs.length) return true
  if (!isContainer(v)) return false
  if (v.type === T.doc) return fieldsOf(v).some((e) => e.name === segs[at] && hasPath(e, segs, at + 1))
  return fieldsOf(v).some((e) => hasPath(e, segs, at)) || (POSITION.test(segs[at]) && fieldsOf(v).some((e) => hasPath(e, segs, at + 1)))
}

export interface Rules {
  /** Only these fields; null = all. */
  include: Tree | null
  /** Never compared; null = none. */
  exclude: Tree | null
  numbers: boolean
  tolerance: number
  missingIsNull: boolean
  anyArrayOrder: boolean
  anyFieldOrder: boolean
}

export function rulesOf(fields: CompareRequest['fields'], ignore: string[], o: CompareOptions = LEGACY_OPTIONS): Rules {
  const include = fields.mode === 'include' ? segsOf(fields.paths) : []
  const exclude = segsOf([...ignore, ...(fields.mode === 'exclude' ? fields.paths : [])])
  return {
    include: include.length ? withPositions(treeOf(include)) : null,
    exclude: exclude.length ? withPositions(treeOf(exclude)) : null,
    numbers: !!o.numbers,
    tolerance: Number.isFinite(o.tolerance) ? Math.max(0, o.tolerance ?? 0) : 0,
    missingIsNull: !!o.missingIsNull,
    anyArrayOrder: !!o.ignoreArrayOrder,
    anyFieldOrder: !!o.ignoreFieldOrder
  }
}

/** Requests saved before these options existed were compared without looking at the field order. */
export const LEGACY_OPTIONS: CompareOptions = { ignoreFieldOrder: true }

const isLoose = (r: Rules): boolean => r.numbers || r.tolerance > 0 || r.missingIsNull || r.anyArrayOrder

type Sub = Tree | null
interface Scope {
  inc: Sub
  exc: Sub
}

const down = (t: Sub, e: El): Tree | true | undefined => {
  const node = t?.get(e.name)
  return node && node !== true && e.type === T.array ? (inLists.get(node) ?? node) : node
}
/** Is this field compared at all? A chosen `a.b` skips an `a` that holds no fields. */
function compared(e: El, s: Scope): boolean {
  if (down(s.exc, e) === true) return false
  if (!s.inc) return true
  const i = down(s.inc, e)
  return i === true || (i !== undefined && isContainer(e))
}
const enter = (s: Scope, e: El): Scope => {
  const i = down(s.inc, e)
  const x = down(s.exc, e)
  return { inc: i === undefined || i === true ? null : i, exc: x === undefined || x === true ? null : x }
}
const plain = (s: Scope): boolean => !s.inc && !s.exc
/** With chosen fields inside a list, only its documents are compared. */
const listItems = (v: Val, s: Scope): El[] => (s.inc ? fieldsOf(v).filter((e) => isContainer(e)) : fieldsOf(v))

/*
 * A value that exists on one side only can hold parts that are not compared (ignored, or not chosen). They are no
 * difference, are never deleted, and are not brought along when the value is added.
 */

/** Holds something that is not compared, at any depth. */
function partial(v: Val, s: Scope): boolean {
  if (!isContainer(v) || plain(s)) return false
  if (v.type === T.array) return fieldsOf(v).some((e) => (isContainer(e) ? partial(e, s) : !!s.inc))
  return fieldsOf(v).some((e) => !compared(e, s) || partial(e, enter(s, e)))
}

/** Holds nothing that is compared: the same as not being there. */
function silent(v: Val, s: Scope, r: Rules): boolean {
  if (!isContainer(v) || plain(s) || (!s.inc && !partial(v, s))) return false
  if (v.type === T.array) return listItems(v, s).every((e) => silent(e, s, r))
  return fieldsOf(v).every((e) => !compared(e, s) || (r.missingIsNull && e.type === T.null) || silent(e, enter(s, e), r))
}

export interface RawDiff {
  segs: string[]
  /** The path with list positions as `[]`, for counting ("items[].price"). */
  pattern: string
  /** `added` = only in the target, `removed` = only in the source, `order` = same fields in another order. */
  kind: 'added' | 'removed' | 'changed' | 'order' | 'bytes'
  source?: Val
  target?: Val
  /** What can be taken from one side on its own; undefined = only the whole document. */
  take?: string[]
}

class Enough extends Error {}

/** Differences from `a` (source) to `b` (target); at most `max` are kept, `total` counts all. */
export function diffRaw(a: Buffer, b: Buffer, rules: Rules, max = Infinity): { diffs: RawDiff[]; total: number } {
  const diffs: RawDiff[] = []
  let total = 0
  if (a.equals(b)) return { diffs, total }
  walk(docVal(a), docVal(b), { inc: rules.include, exc: rules.exclude }, rules, [], '', (d) => {
    total++
    if (diffs.length < max) diffs.push(d)
  })
  // Everything reads the same but the bytes differ (list elements with odd names, for example).
  if (!total && plain({ inc: rules.include, exc: rules.exclude }) && !isLoose(rules) && !rules.anyFieldOrder) {
    total = 1
    diffs.push({ segs: [], pattern: '', kind: 'bytes', source: docVal(a), target: docVal(b) })
  }
  return { diffs, total }
}

function same(a: Val, b: Val, s: Scope, r: Rules): boolean {
  if (sameBytes(a, b)) return true
  if (!isContainer(a) || a.type !== b.type) return sameLeaf(a, b, r)
  try {
    walk(a, b, s, r, [], '', () => {
      throw new Enough()
    })
    return true
  } catch (e) {
    if (e instanceof Enough) return false
    throw e
  }
}

function sameLeaf(a: Val, b: Val, r: Rules): boolean {
  if (sameBytes(a, b)) return true
  if (!isNumber(a) || !isNumber(b)) return false
  if (r.numbers && compareNumbers(a, b) === 0) return true
  return r.tolerance > 0 && (r.numbers || (a.type === T.double && b.type === T.double)) && numbersClose(a, b, r.tolerance)
}

type Push = (d: RawDiff) => void

function walk(a: Val, b: Val, s: Scope, r: Rules, segs: string[], pattern: string, push: Push): void {
  if (sameBytes(a, b)) return
  if (a.type === T.doc && b.type === T.doc) return walkDocs(a, b, s, r, segs, pattern, push)
  if (a.type === T.array && b.type === T.array) return walkLists(a, b, s, r, segs, pattern, push)
  if (!sameLeaf(a, b, r)) push({ segs, pattern, kind: 'changed', source: a, target: b, take: segs })
}

const dotted = (pattern: string, name: string): string => (pattern ? `${pattern}.${name}` : name)

function walkDocs(a: Val, b: Val, s: Scope, r: Rules, segs: string[], pattern: string, push: Push): void {
  let x = fieldsOf(a)
  let y = fieldsOf(b)
  if (!plain(s)) {
    x = x.filter((e) => compared(e, s))
    y = y.filter((e) => compared(e, s))
  }
  const child = (p: El, q: El): void => {
    if (!sameBytes(p, q)) walk(p, q, enter(s, p), r, [...segs, p.name], dotted(pattern, p.name), push)
  }
  // The usual case: the same fields in the same order.
  if (x.length === y.length && x.every((e, i) => e.name === y[i].name)) {
    for (let i = 0; i < x.length; i++) child(x[i], y[i])
    return
  }
  const rest = new Map<string, number[]>()
  y.forEach((e, i) => {
    const l = rest.get(e.name)
    if (l) l.push(i)
    else rest.set(e.name, [i])
  })
  const seen = new Map<string, number>()
  const isNull = (e: El): boolean => r.missingIsNull && e.type === T.null
  let last = -1
  let moved = false
  const take = (e: El, n: number): string[] | undefined => {
    // A name used more than once cannot be addressed: only the document around it can be taken.
    if (n === 0) return [...segs, e.name]
    return segs.length ? segs : undefined
  }
  for (const e of x) {
    const n = seen.get(e.name) ?? 0
    seen.set(e.name, n + 1)
    const at = rest.get(e.name)?.[n]
    if (at === undefined) {
      if (!isNull(e)) lone(e, s, r, segs, pattern, 'removed', take(e, n), push)
      continue
    }
    if (at < last) moved = true
    last = at
    child(e, y[at])
  }
  const used = new Map<string, number>()
  for (const e of y) {
    const n = used.get(e.name) ?? 0
    used.set(e.name, n + 1)
    if (n >= (seen.get(e.name) ?? 0) && !isNull(e)) lone(e, s, r, segs, pattern, 'added', take(e, n), push)
  }
  if (moved && !r.anyFieldOrder) push({ segs, pattern, kind: 'order', source: a, target: b, take: segs.length ? segs : undefined })
}

/** A field on one side only: its compared parts, when it holds others as well. */
function lone(e: El, s: Scope, r: Rules, parents: string[], pattern: string, kind: 'added' | 'removed', take: string[] | undefined, push: Push): void {
  const sub = enter(s, e)
  if (silent(e, sub, r)) return
  const segs = [...parents, e.name]
  const p = dotted(pattern, e.name)
  if (e.type !== T.doc || !partial(e, sub)) return push({ segs, pattern: p, kind, ...(kind === 'added' ? { target: e } : { source: e }), take })
  const own = !!take && take.length === segs.length
  for (const c of fieldsOf(e)) if (compared(c, sub) && !(r.missingIsNull && c.type === T.null)) lone(c, sub, r, segs, p, kind, own ? [...segs, c.name] : take, push)
}

function walkLists(a: Val, b: Val, s: Scope, r: Rules, segs: string[], pattern: string, push: Push): void {
  const x = listItems(a, s)
  const y = listItems(b, s)
  const p = `${pattern}[]`
  // Positions count the compared items only; with some left out they do not address the stored list.
  const at = (i: number): string[] => (s.inc ? segs : [...segs, String(i)])
  if (r.anyArrayOrder) {
    const m = matchLists(x, y, s, r)
    for (const i of m.a) push({ segs: [...segs, String(i)], pattern: p, kind: 'removed', source: x[i], take: segs })
    for (const i of m.b) push({ segs: [...segs, String(i)], pattern: p, kind: 'added', target: y[i], take: segs })
    return
  }
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const path = [...segs, String(i)]
    if (i >= y.length) silent(x[i], s, r) || push({ segs: path, pattern: p, kind: 'removed', source: x[i], take: at(i) })
    else if (i >= x.length) silent(y[i], s, r) || push({ segs: path, pattern: p, kind: 'added', target: y[i], take: at(i) })
    else walk(x[i], y[i], s, r, path, p, push)
  }
}

/** Pairs compared one by one with a tolerance, per list; more are paired in sorted order. */
const MAX_PAIRS = 40_000

/** Items of two lists left without an equal partner, whatever the order. */
function matchLists(x: El[], y: El[], s: Scope, r: Rules): { a: number[]; b: number[] } {
  const m = unmatched(x, y, s, r)
  return plain(s) ? m : { a: m.a.filter((i) => !silent(x[i], s, r)), b: m.b.filter((i) => !silent(y[i], s, r)) }
}

function unmatched(x: El[], y: El[], s: Scope, r: Rules): { a: number[]; b: number[] } {
  const spare = new Map<string, number[]>()
  y.forEach((e, i) => {
    const k = valueKey(e, s, r)
    const l = spare.get(k)
    if (l) l.push(i)
    else spare.set(k, [i])
  })
  let a: number[] = []
  x.forEach((e, i) => {
    if (spare.get(valueKey(e, s, r))?.shift() === undefined) a.push(i)
  })
  const b = [...spare.values()].flat().sort((p, q) => p - q)
  if (!r.tolerance || !a.length || !b.length) return { a, b }
  if (a.length * b.length > MAX_PAIRS) {
    // Too many combinations: numbers pair up in sorted order, anything else stays reported as different.
    const nx = a.filter((i) => isNumber(x[i])).sort((p, q) => compareNumbers(x[p], x[q]))
    const ny = b.filter((i) => isNumber(y[i])).sort((p, q) => compareNumbers(y[p], y[q]))
    const ga = new Set<number>()
    const gb = new Set<number>()
    for (let i = 0, j = 0; i < nx.length && j < ny.length; ) {
      if (sameLeaf(x[nx[i]], y[ny[j]], r)) {
        ga.add(nx[i++])
        gb.add(ny[j++])
      } else if (compareNumbers(x[nx[i]], y[ny[j]]) < 0) i++
      else j++
    }
    return { a: a.filter((i) => !ga.has(i)), b: b.filter((i) => !gb.has(i)) }
  }
  // As many pairs as possible: an item gives up its partner when it can have another one.
  const near = new Map<number, boolean>()
  const close = (i: number, k: number): boolean => {
    const id = i * y.length + k
    let is = near.get(id)
    if (is === undefined) near.set(id, (is = same(x[i], y[k], s, r)))
    return is
  }
  const partner = new Map<number, number>()
  const find = (i: number, seen: Set<number>): boolean => {
    let k = b.find((n) => !partner.has(n) && close(i, n))
    k ??= b.find((n) => partner.has(n) && !seen.has(n) && close(i, n) && find(partner.get(n)!, seen.add(n)))
    if (k === undefined) return false
    partner.set(k, i)
    return true
  }
  a = a.filter((i) => !find(i, new Set()))
  return { a, b: b.filter((k) => !partner.has(k)) }
}

/** Values that are equal under the rules (tolerance aside) give the same text. */
function valueKey(v: Val, s: Scope, r: Rules): string {
  if (v.type === T.array) {
    const list = listItems(v, s)
    while (list.length && silent(list[list.length - 1], s, r)) list.pop()
    const items = (r.anyArrayOrder ? list.filter((e) => !silent(e, s, r)) : list).map((e) => valueKey(e, s, r))
    if (r.anyArrayOrder) items.sort()
    return `[${items.map((k) => `${k.length}:${k}`).join('')}]`
  }
  if (v.type === T.doc) {
    let list = fieldsOf(v).filter((e) => compared(e, s) && !silent(e, enter(s, e), r))
    if (r.missingIsNull) list = list.filter((e) => e.type !== T.null)
    const parts = list.map((e) => `${JSON.stringify(e.name)}=${valueKey(e, enter(s, e), r)}`)
    if (r.anyFieldOrder) parts.sort()
    return `{${parts.map((k) => `${k.length}:${k}`).join('')}}`
  }
  if (r.numbers && isNumber(v)) return `n${numberKey(v)}`
  return `${v.type}:${v.buf.toString('latin1', v.at, v.end)}`
}

// ---------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------

export interface Merged {
  /** The whole resulting document. */
  doc: Buffer
  /** The same change as `$set` / `$unset`; null when only replacing the document gives this result. */
  update: { set: { path: string; val: Val }[]; unset: string[] } | null
  changed: boolean
}

interface Ops {
  set: { path: string; val: Val }[]
  unset: string[]
  replace: boolean
}

/** Taking the difference would delete or bring along something that is not compared. */
export class Unmergeable extends Error {}
const holdsMore = (path: string, name: string): Unmergeable =>
  new Unmergeable(`"${join(path, name)}" holds fields that are not compared on one side and is something else on the other. Taking the difference would lose them; overwrite the whole document instead`)

const NOTHING = docVal(document([]))
const NO_ITEMS: Val = { ...NOTHING, type: T.array }

/** Names that update operators cannot address. */
const unsafe = (name: string): boolean => !name || name.includes('.') || name.startsWith('$') || name.includes('\\x')

/**
 * `into` with the differing compared fields taken from `from`. Fields that are ignored, not chosen or equal under
 * the rules keep their bytes. `take`: only these differences (paths from RawDiff.take). `_id` never changes.
 */
export function mergeRaw(from: Buffer, into: Buffer, rules: Rules, take?: Tree): Merged {
  const ops: Ops = { set: [], unset: [], replace: false }
  const doc = mergeDocs(docVal(from), docVal(into), { inc: rules.include, exc: rules.exclude }, rules, take ?? true, '', ops, true)
  const changed = !doc.equals(into)
  const usable = !ops.replace && (ops.set.length > 0 || ops.unset.length > 0)
  return { doc, changed, update: usable ? { set: ops.set, unset: ops.unset } : null }
}

const names = (list: El[]): Map<string, El> => new Map(list.map((e) => [e.name, e]))
const join = (path: string, name: string): string => (path ? `${path}.${name}` : name)

function mergeDocs(a: Val, b: Val, s: Scope, r: Rules, take: Tree | true, path: string, ops: Ops | null, top = false): Buffer {
  const all = take === true
  const isId = (e: El): boolean => top && e.name === '_id'
  const inA = fieldsOf(a)
  const inB = fieldsOf(b)
  const ca = inA.filter((e) => !isId(e) && compared(e, s))
  const cb = inB.filter((e) => !isId(e) && compared(e, s))
  const ma = names(ca)
  const mb = names(cb)
  const wanted = (name: string): Tree | true | undefined => (all ? true : (take as Tree).get(name))
  if (ma.size < ca.length || mb.size < cb.length) {
    // A name used twice cannot be merged field by field: all compared fields come from `a`.
    if (!all) throw new Error('A field name occurs more than once in this document; take the whole document instead')
    const mixed = [...ca, ...cb].find((e) => partial(e, enter(s, e)))
    if (mixed) throw holdsMore(path, mixed.name)
    if (ops) ops.replace = true
    const kept = inB.filter((e) => isId(e) || !compared(e, s))
    return document([...kept.filter(isId), ...ca, ...kept.filter((e) => !isId(e))].map(elementBytes))
  }
  const out = new Map<string, Buffer>()
  const other = new Map<El, Buffer>()
  const order: (string | El)[] = []
  const note = (e: El, val: Val): void => {
    if (!ops) return
    if (unsafe(e.name)) ops.replace = true
    else ops.set.push({ path: join(path, e.name), val })
  }
  for (const e of inB) {
    if (isId(e) || !compared(e, s)) {
      other.set(e, elementBytes(e))
      order.push(e)
      continue
    }
    const w = wanted(e.name)
    const f = ma.get(e.name)
    const sub = enter(s, e)
    const isNull = r.missingIsNull && e.type === T.null
    if (w === undefined || (!f && (isNull || silent(e, sub, r))) || (f && w === true && same(f, e, sub, r))) {
      out.set(e.name, elementBytes(e))
      order.push(e.name)
      continue
    }
    if (!f && !partial(e, sub)) {
      if (ops && unsafe(e.name)) ops.replace = true
      else ops?.unset.push(join(path, e.name))
      continue
    }
    order.push(e.name)
    // Missing on the other side, but with parts that are not compared: only the rest is removed.
    const g = f ?? (e.type === T.doc ? NOTHING : NO_ITEMS)
    if (g.type === T.doc && e.type === T.doc) {
      const inner = ops && !unsafe(e.name) ? ops : null
      if (ops && !inner) ops.replace = true
      const merged = mergeDocs(g, e, sub, r, w, join(path, e.name), inner)
      out.set(e.name, element(e.name, docVal(merged)))
    } else {
      if (g.type !== e.type && partial(e, sub)) throw holdsMore(path, e.name)
      const val = g.type === T.array && e.type === T.array ? mergeLists(g, e, sub, r, w) : chosen(g, sub, r, w)
      out.set(e.name, element(e.name, val))
      note(e, val)
    }
  }
  // New fields go behind the field they follow in the source, so the order of the source is kept.
  let before: string | null = null
  const added: string[] = []
  for (const f of ca) {
    if (!mb.has(f.name)) {
      const w = wanted(f.name)
      const sub = enter(s, f)
      if (w === undefined || (r.missingIsNull && f.type === T.null) || silent(f, sub, r)) continue
      // The place is taken by a value that is not compared.
      if (s.inc && inB.some((e) => e.name === f.name)) throw holdsMore(path, f.name)
      const val = chosen(f, sub, r, w)
      out.set(f.name, element(f.name, val))
      const at: number = before === null ? order.findIndex((o) => typeof o === 'string') : order.indexOf(before) + 1
      // Ignored fields right behind stay with their neighbour only when something follows.
      order.splice(at < 0 ? order.length : at, 0, f.name)
      added.push(f.name)
      note(f, val)
    }
    if (out.has(f.name)) before = f.name
  }
  let sequence = order
  if (!r.anyFieldOrder && all) {
    const common = ca.filter((f) => out.has(f.name)).map((f) => f.name)
    const now = order.filter((o): o is string => typeof o === 'string' && ma.has(o))
    if (common.some((n, i) => n !== now[i])) {
      // Same places, but filled in the order of the source.
      let i = 0
      sequence = order.map((o) => (typeof o === 'string' && ma.has(o) ? common[i++] : o))
      if (ops) ops.replace = true
    }
  }
  if (ops && added.length && !r.anyFieldOrder) {
    // `$set` appends new fields at the end, sorted by name.
    const tail = sequence.slice(-added.length)
    const sorted = [...added].sort((p, q) => Buffer.compare(Buffer.from(p), Buffer.from(q)))
    // (Integer-like names have an order of their own there.)
    if (sorted.some((n, i) => n !== tail[i]) || (added.length > 1 && added.some((n) => /^\d+$/.test(n)))) ops.replace = true
  }
  return document(sequence.map((o) => (typeof o === 'string' ? out.get(o)! : other.get(o)!)))
}

/** The compared parts of a value that is added. */
function chosen(v: Val, s: Scope, r: Rules, take: Tree | true): Val {
  if (!isContainer(v) || plain(s)) return v
  return v.type === T.doc ? docVal(mergeDocs(v, NOTHING, s, r, take, '', null)) : mergeLists(v, NO_ITEMS, s, r, true)
}
/** The parts of a removed value that are not compared. */
const leftOver = (v: Val, s: Scope, r: Rules): Val => (v.type === T.doc ? docVal(mergeDocs(NOTHING, v, s, r, true, '', null)) : mergeLists(NO_ITEMS, v, s, r, true))

function mergeLists(a: Val, b: Val, s: Scope, r: Rules, take: Tree | true): Val {
  const x = fieldsOf(a)
  const y = fieldsOf(b)
  const pair = (p: El, q: El, w: Tree | true): Val => {
    if (p.type === T.doc && q.type === T.doc) return docVal(mergeDocs(p, q, s, r, w, '', null))
    if (p.type === T.array && q.type === T.array) return mergeLists(p, q, s, r, w)
    if (partial(q, s)) throw holdsMore('', `item ${q.name}`)
    return chosen(p, s, r, w)
  }
  if (take !== true) {
    const out: Val[] = []
    y.forEach((q, i) => {
      const w = take.get(String(i))
      if (w === undefined) out.push(q)
      else if (i < x.length) out.push(w === true && plain(s) ? x[i] : pair(x[i], q, w))
      else if (partial(q, s)) out.push(leftOver(q, s, r))
    })
    for (let i = y.length; i < x.length; i++) if (take.has(String(i))) out.push(chosen(x[i], s, r, true))
    return docAs(array(out))
  }
  if (plain(s)) {
    // Items without a fixed place cannot be merged one by one.
    if (!isLoose(r) || r.anyArrayOrder) return a
    return docAs(array(x.map((e, i) => (i < y.length ? (same(e, y[i], s, r) ? y[i] : pair(e, y[i], true)) : e))))
  }
  // Items that are not compared keep their place; what else is left of a removed item stays as well.
  const from = listItems(a, s)
  const mine = y.filter((q) => !s.inc || isContainer(q))
  const partner = new Map<El, El | null>()
  let rest: El[]
  if (r.anyArrayOrder) {
    const m = matchLists(from, mine, s, r)
    rest = m.a.map((i) => from[i])
    for (const i of m.b) {
      const at = rest.findIndex((p) => p.type === mine[i].type || !partial(mine[i], s))
      partner.set(mine[i], at < 0 ? null : rest.splice(at, 1)[0])
    }
  } else {
    mine.forEach((q, i) => partner.set(q, from[i] ?? null))
    rest = from.slice(mine.length)
    while (rest.length && silent(rest[rest.length - 1], s, r)) rest.pop()
  }
  const out: Val[] = []
  for (const q of y) {
    const p = partner.get(q)
    if (p === undefined || (p && same(p, q, s, r)) || (!p && silent(q, s, r))) out.push(q)
    else if (p) out.push(pair(p, q, true))
    else if (partial(q, s)) out.push(leftOver(q, s, r))
  }
  return docAs(array([...out, ...rest.map((p) => chosen(p, s, r, true))]))
}
const docAs = (buf: Buffer): Val => ({ type: T.array, buf, at: 0, end: buf.length })

/** A key usable in a Map for whole documents that are equal under the rules (tolerance aside). */
export const documentKey = (doc: Buffer, rules: Rules): string =>
  plain({ inc: rules.include, exc: rules.exclude }) && !isLoose(rules) && !rules.anyFieldOrder ? doc.toString('latin1') : valueKey(docVal(doc), { inc: rules.include, exc: rules.exclude }, rules)
