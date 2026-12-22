import { BSONRegExp, DBRef, Long } from 'bson'
import type { ObjectId } from 'bson'

/*
 * Documents that keep what a JavaScript object cannot: the order of integer-like field names, repeated field
 * names, fields called `__proto__`, `_bsontype` or `toBSON`, dates outside the JavaScript range and regular
 * expressions with options BSON does not define. Import and export work on these; everything else keeps using
 * plain objects.
 */

/** A document as an ordered list of fields. */
export class ODoc {
  constructor(readonly entries: [string, unknown][] = []) {}

  /** First value of a field; undefined when it is missing (or holds undefined). */
  get(name: string): unknown {
    for (const e of this.entries) if (e[0] === name) return e[1]
    return undefined
  }

  has(name: string): boolean {
    return this.entries.some((e) => e[0] === name)
  }
}

/** A date outside ±8.64e15 ms, which `Date` cannot hold. */
export class ODate {
  constructor(readonly ms: bigint) {}
}

/** A regular expression with pattern and options exactly as stored. */
export class ORegex {
  readonly _bsontype = 'BSONRegExp'
  constructor(
    readonly pattern: string,
    readonly options: string
  ) {}
}

/** The old DBPointer type (`bson` turns it into a DBRef). */
export class ODbPointer {
  readonly _bsontype = 'DBPointer'
  constructor(
    readonly ns: string,
    readonly id: ObjectId
  ) {}
}

const MAX_DATE_MS = 8_640_000_000_000_000n

/** Date for a BSON date, or ODate when `Date` cannot hold it. */
export const dateFromMs = (ms: bigint): Date | ODate => (ms > MAX_DATE_MS || ms < -MAX_DATE_MS ? new ODate(ms) : new Date(Number(ms)))

export const isDateValue = (v: unknown): v is Date => v instanceof Date || Object.prototype.toString.call(v) === '[object Date]'
export const isRegExpValue = (v: unknown): v is RegExp => v instanceof RegExp || Object.prototype.toString.call(v) === '[object RegExp]'

/** `_bsontype` of a BSON wrapper; undefined for documents, arrays and scalars. */
export const bsonTypeTag = (v: unknown): string | undefined => {
  if (v === null || typeof v !== 'object' || v instanceof ODoc) return undefined
  const t = (v as { _bsontype?: unknown })._bsontype
  return typeof t === 'string' ? t : undefined
}

/** A document (ordered or plain), not an array, date, regular expression or BSON wrapper. */
export function isDocValue(v: unknown): v is ODoc | Record<string, unknown> {
  if (v instanceof ODoc) return true
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof ODate) && !bsonTypeTag(v) && !isDateValue(v) && !isRegExpValue(v)
}

export const entriesOf = (v: ODoc | Record<string, unknown>): [string, unknown][] => (v instanceof ODoc ? v.entries : Object.entries(v))

function field(v: ODoc | Record<string, unknown>, name: string): { found: boolean; value?: unknown } {
  if (v instanceof ODoc) {
    for (const e of v.entries) if (e[0] === name) return { found: true, value: e[1] }
    return { found: false }
  }
  return Object.prototype.hasOwnProperty.call(v, name) ? { found: true, value: v[name] } : { found: false }
}

/**
 * Value at a dot path in an ordered or plain document. A field whose name itself contains the dots wins over the
 * nested one; numeric segments index into arrays. `found` tells a missing field from one holding undefined.
 */
export function lookupPath(doc: unknown, path: string): { found: boolean; value?: unknown } {
  if (isDocValue(doc)) {
    const direct = field(doc, path)
    if (direct.found) return direct
    for (let dot = path.indexOf('.'); dot >= 0; dot = path.indexOf('.', dot + 1)) {
      const head = field(doc, path.slice(0, dot))
      if (!head.found) continue
      const r = lookupPath(head.value, path.slice(dot + 1))
      if (r.found) return r
    }
    return { found: false }
  }
  if (Array.isArray(doc)) {
    const m = /^(\d+)(?:\.([\s\S]+))?$/.exec(path)
    if (!m || Number(m[1]) >= doc.length) return { found: false }
    const v = doc[Number(m[1])] as unknown
    return m[2] === undefined ? { found: true, value: v } : lookupPath(v, m[2])
  }
  return { found: false }
}

/** Plain JavaScript object of an ordered document, for previews and Change History. Repeated names keep the last value. */
export function toPlainDoc(doc: ODoc): Record<string, unknown> {
  return plain(doc) as Record<string, unknown>
}

function plain(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(plain)
  if (v instanceof ODoc) {
    const out: Record<string, unknown> = {}
    // defineProperty: a `__proto__` field stays a field.
    for (const [k, x] of v.entries) Object.defineProperty(out, k, { value: plain(x), enumerable: true, configurable: true, writable: true })
    return out
  }
  if (v instanceof ODate) return Long.fromBigInt(v.ms)
  if (v instanceof ORegex) {
    try {
      return new BSONRegExp(v.pattern, v.options)
    } catch {
      return `/${v.pattern}/${v.options}`
    }
  }
  if (v instanceof ODbPointer) return new DBRef(v.ns, v.id)
  return v
}
