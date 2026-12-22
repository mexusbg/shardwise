import { BSON } from 'mongodb'
import { shellText } from '@shared/bsonValue'

/*
 * Reading, comparing and building BSON as bytes, for Diff & Sync. Nothing here turns a document into a
 * JavaScript object to compare or write it, because that is not lossless (see mongo/rawBson.ts).
 *
 * Order: both sides are read with `sort({ key: 1 })` and the simple collation, so the server orders keys by
 * MongoDB's BSON comparison order. `compareVal` reproduces that order: values are ranked by canonical type
 * (MinKey < undefined < null < numbers < strings/symbols < objects < arrays < binary < ObjectId < bool < date
 * < timestamp < regex < DBPointer < code < code with scope < MaxKey); numbers of any type compare by exact
 * numeric value; strings by UTF-8 bytes; binaries by length, subtype, then bytes; objects element by element
 * (type, field name, value).
 */

export const T = {
  minKey: 0xff,
  double: 0x01,
  string: 0x02,
  doc: 0x03,
  array: 0x04,
  binary: 0x05,
  undefined: 0x06,
  oid: 0x07,
  bool: 0x08,
  date: 0x09,
  null: 0x0a,
  regex: 0x0b,
  dbPointer: 0x0c,
  code: 0x0d,
  symbol: 0x0e,
  codeScope: 0x0f,
  int: 0x10,
  timestamp: 0x11,
  long: 0x12,
  decimal: 0x13,
  maxKey: 0x7f
} as const

/** A value inside a buffer: its BSON type and the bytes from `at` to `end`. */
export interface Val {
  type: number
  buf: Buffer
  at: number
  end: number
}

/** A named value of a document or array; the element (type byte, name, value) starts at `from`. */
export interface El extends Val {
  name: string
  from: number
}

const EMPTY = Buffer.alloc(0)
export const NULL: Val = { type: T.null, buf: EMPTY, at: 0, end: 0 }

function valueLength(b: Buffer, type: number, at: number): number {
  switch (type) {
    case T.double:
    case T.date:
    case T.timestamp:
    case T.long:
      return 8
    case T.string:
    case T.code:
    case T.symbol:
      return 4 + b.readInt32LE(at)
    case T.doc:
    case T.array:
    case T.codeScope:
      return b.readInt32LE(at)
    case T.binary:
      return 5 + b.readInt32LE(at)
    case T.undefined:
    case T.null:
    case T.maxKey:
    case T.minKey:
      return 0
    case T.oid:
      return 12
    case T.bool:
      return 1
    case T.regex:
      return b.indexOf(0, b.indexOf(0, at) + 1) + 1 - at
    case T.dbPointer:
      return 4 + b.readInt32LE(at) + 12
    case T.int:
      return 4
    case T.decimal:
      return 16
    default:
      throw new Error(`Unknown BSON type 0x${type.toString(16)}`)
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** Text of UTF-8 bytes; bytes that are not valid UTF-8 are written as `\xNN`, so different bytes stay different. */
export function text(b: Buffer, at: number, end: number): { text: string; valid: boolean } {
  try {
    return { text: utf8.decode(b.subarray(at, end)), valid: true }
  } catch {
    let out = ''
    let i = at
    while (i < end) {
      const c = b[i]
      const n = c < 0x80 ? 1 : c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : 2
      try {
        if (i + n > end) throw new Error()
        out += utf8.decode(b.subarray(i, i + n))
        i += n
      } catch {
        out += `\\x${c.toString(16).padStart(2, '0')}`
        i++
      }
    }
    return { text: out, valid: false }
  }
}

/** The elements of the document or array that starts at `start`, in stored order. */
export function elements(buf: Buffer, start = 0): El[] {
  const out: El[] = []
  const end = start + buf.readInt32LE(start) - 1
  if (end >= buf.length || end < start + 4) throw new Error('Damaged BSON document')
  let from = start + 4
  while (from < end) {
    const type = buf[from]
    let i = from + 1
    let ascii = true
    while (buf[i] !== 0) {
      if (buf[i] > 0x7f) ascii = false
      if (++i >= end) throw new Error('Damaged BSON document')
    }
    const at = i + 1
    const next = at + valueLength(buf, type, at)
    if (next > end || next < at) throw new Error('Damaged BSON document')
    out.push({ type, buf, at, end: next, from, name: ascii ? buf.toString('latin1', from + 1, i) : text(buf, from + 1, i).text })
    from = next
  }
  return out
}

export const fieldsOf = (v: Val): El[] => elements(v.buf, v.at)
export const docVal = (doc: Buffer): Val => ({ type: T.doc, buf: doc, at: 0, end: doc.length })
export const isContainer = (v: Val): boolean => v.type === T.doc || v.type === T.array

export const sameBytes = (a: Val, b: Val): boolean =>
  a.type === b.type && a.end - a.at === b.end - b.at && (a.end - a.at === 0 || a.buf.compare(b.buf, b.at, b.end, a.at, a.end) === 0)

/** Copy with its own memory (values otherwise keep the whole network buffer alive). */
export const own = (v: Val): Val => {
  const buf = Buffer.from(v.buf.subarray(v.at, v.end))
  return { type: v.type, buf, at: 0, end: buf.length }
}

// ---------------------------------------------------------------------------
// Building
// ---------------------------------------------------------------------------

const nameBytes = (type: number, name: string): Buffer => {
  const b = Buffer.allocUnsafe(Buffer.byteLength(name) + 2)
  b[0] = type
  b.write(name, 1)
  b[b.length - 1] = 0
  return b
}

/** An encoded element named `name` with the value's bytes. */
export const element = (name: string, v: Val): Buffer => Buffer.concat([nameBytes(v.type, name), v.buf.subarray(v.at, v.end)])
/** The element as stored, name bytes included. */
export const elementBytes = (e: El): Buffer => e.buf.subarray(e.from, e.end)
export const document = (parts: Buffer[]): Buffer => {
  const size = parts.reduce((n, p) => n + p.length, 5)
  const head = Buffer.allocUnsafe(4)
  head.writeInt32LE(size)
  return Buffer.concat([head, ...parts, Buffer.from([0])], size)
}
export const array = (values: Val[]): Buffer => document(values.map((v, i) => element(String(i), v)))
/** Bytes of a JavaScript object (command parts written by this module, never stored documents). */
export const encode = (d: object): Buffer => {
  const b = BSON.serialize(d)
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength)
}
/** A JavaScript value as raw value. */
export const valOf = (v: unknown): Val => {
  const e = elements(encode({ v }))[0]
  return { type: e.type, buf: e.buf, at: e.at, end: e.end }
}

/**
 * A raw value inside an ordinary filter or command: the driver writes the original bytes. The BSON library has no
 * public way to do that, so this poses as an ObjectId, the one type that serializes itself, and then corrects the
 * type byte in front of the element name. tests/compareRaw.test.ts fails if a library update changes that.
 */
export class RawValue {
  readonly _bsontype = 'ObjectId'
  constructor(readonly v: Val) {}

  serializeInto(out: Uint8Array, index: number): number {
    // The buffer holds: type byte, name, 0, value. The name is not empty and contains no 0.
    let i = index - 2
    while (out[i] !== T.oid) i--
    out[i] = this.v.type
    out.set(this.v.buf.subarray(this.v.at, this.v.end), index)
    return this.v.end - this.v.at
  }
}
for (const mark of ['@@mdb.bson.version', '@@mdb.bson.type'].map(Symbol.for))
  Object.defineProperty(RawValue.prototype, mark, { value: (new BSON.ObjectId() as unknown as Record<symbol, unknown>)[mark] })

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

export const isNumber = (v: Val): boolean => v.type === T.int || v.type === T.double || v.type === T.long || v.type === T.decimal

/** Exact decimal number: coef × 10^exp. */
interface Dec {
  coef: bigint
  exp: number
}
type Num = number | bigint | Dec

const MAX_COEF = 10n ** 34n
const isDec = (n: Num): n is Dec => typeof n === 'object'

function readDecimal(v: Val): number | Dec {
  const lo = v.buf.readBigUInt64LE(v.at)
  const hi = v.buf.readBigUInt64LE(v.at + 8)
  const neg = hi >> 63n === 1n
  const top = Number((hi >> 58n) & 0x1fn)
  if (top === 0x1f) return NaN
  if (top === 0x1e) return neg ? -Infinity : Infinity
  let exp: number
  let coef: bigint
  if (((hi >> 61n) & 3n) === 3n) {
    // The coefficient would be above the maximum of 34 digits: by definition zero.
    exp = Number((hi >> 47n) & 0x3fffn)
    coef = 0n
  } else {
    exp = Number((hi >> 49n) & 0x3fffn)
    coef = ((hi & ((1n << 49n) - 1n)) << 64n) | lo
    if (coef >= MAX_COEF) coef = 0n
  }
  return { coef: neg ? -coef : coef, exp: exp - 6176 }
}

function readNum(v: Val): Num {
  switch (v.type) {
    case T.int:
      return v.buf.readInt32LE(v.at)
    case T.double:
      return v.buf.readDoubleLE(v.at)
    case T.long:
      return v.buf.readBigInt64LE(v.at)
    default:
      return readDecimal(v)
  }
}

const digits = (n: bigint): number => (n < 0n ? -n : n).toString().length

/** Decimal value of a finite number; doubles are rounded to 34 digits, as the server does to compare them. */
function toDec(n: Num): Dec {
  if (isDec(n)) return n
  if (typeof n === 'bigint') return { coef: n, exp: 0 }
  if (Number.isInteger(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER) return { coef: BigInt(n), exp: 0 }
  const b = Buffer.allocUnsafe(8)
  b.writeDoubleBE(Math.abs(n))
  const bits = b.readBigUInt64BE()
  const e = Number(bits >> 52n)
  let coef = (bits & ((1n << 52n) - 1n)) | (e ? 1n << 52n : 0n)
  const pow = (e || 1) - 1075
  let exp = 0
  if (pow >= 0) coef <<= BigInt(pow)
  else {
    coef *= 5n ** BigInt(-pow)
    exp = pow
  }
  const cut = digits(coef) - 34
  if (cut > 0) {
    const d = 10n ** BigInt(cut)
    const rest = coef % d
    coef /= d
    if (rest * 2n > d || (rest * 2n === d && coef % 2n === 1n)) coef++
    exp += cut
  }
  return { coef: n < 0 ? -coef : coef, exp }
}

function cmpDec(a: Dec, b: Dec): number {
  const sa = a.coef < 0n ? -1 : a.coef > 0n ? 1 : 0
  const sb = b.coef < 0n ? -1 : b.coef > 0n ? 1 : 0
  if (sa !== sb || !sa) return Math.sign(sa - sb)
  // Compare magnitudes first, so that the scaling below stays small.
  const ma = digits(a.coef) + a.exp
  const mb = digits(b.coef) + b.exp
  if (ma !== mb) return ma > mb ? sa : -sa
  const low = Math.min(a.exp, b.exp)
  const x = a.coef * 10n ** BigInt(a.exp - low)
  const y = b.coef * 10n ** BigInt(b.exp - low)
  return x < y ? -1 : x > y ? 1 : 0
}

function cmpNum(a: Num, b: Num): number {
  if (typeof a === 'number' && typeof b === 'number') {
    // NaN sorts before every other number and equals itself.
    if (Number.isNaN(a) || Number.isNaN(b)) return Number.isNaN(a) ? (Number.isNaN(b) ? 0 : -1) : 1
    return a < b ? -1 : a > b ? 1 : 0
  }
  if (typeof a === 'bigint' && typeof b === 'bigint') return a < b ? -1 : a > b ? 1 : 0
  if (typeof a === 'number' && !Number.isFinite(a)) return a > 0 ? 1 : -1
  if (typeof b === 'number' && !Number.isFinite(b)) return b > 0 ? -1 : 1
  if (isDec(a) || isDec(b)) return cmpDec(toDec(a), toDec(b))
  // A double and an int64: exact.
  const flip = typeof a === 'number'
  const big = (flip ? b : a) as bigint
  const n = (flip ? a : b) as number
  const floor = BigInt(Math.floor(n))
  const r = big < floor ? -1 : big > floor ? 1 : Number.isInteger(n) ? 0 : -1
  return flip ? -r : r
}

export const compareNumbers = (a: Val, b: Val): number => cmpNum(readNum(a), readNum(b))

/** The decimal number a double was written as (0.1, not its 55 digits). */
function shortDec(n: Num): Dec {
  if (typeof n !== 'number' || Number.isInteger(n)) {
    const d = toDec(n)
    return d.coef ? d : { coef: 0n, exp: 0 }
  }
  const [, whole, part = '', exp = '0'] = /^(-?\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(n))!
  return { coef: BigInt(whole + part), exp: Number(exp) - part.length }
}

/** Both numbers are finite and at most `tolerance` apart. */
export function numbersClose(a: Val, b: Val, tolerance: number): boolean {
  const x = readNum(a)
  const y = readNum(b)
  for (const n of [x, y]) if (typeof n === 'number' && !Number.isFinite(n)) return false
  // The bound itself counts although its last bits may be lost in the subtraction (0.3 - 0.2 > 0.1).
  if (typeof x === 'number' && typeof y === 'number') return Math.abs(x - y) <= tolerance + Number.EPSILON * Math.max(Math.abs(x), Math.abs(y))
  // Int64 and Decimal128 hold more digits than a double: two different ids must not become one.
  const [p, q, t] = [shortDec(x), shortDec(y), shortDec(tolerance)]
  // One far larger than the other two decides alone; what is left has exponents close enough to subtract.
  const [i, j, k] = [p, q, t].map((d) => digits(d.coef) + d.exp)
  if (Math.max(i, j) > Math.max(Math.min(i, j), k) + 1) return false
  const low = Math.max(Math.min(p.exp, q.exp, t.exp), Math.max(p.exp, q.exp, t.exp) - 200)
  const at = (d: Dec): bigint => (d.exp >= low ? d.coef * 10n ** BigInt(d.exp - low) : 0n)
  const apart = at(p) - at(q)
  return (apart < 0n ? -apart : apart) <= at(t)
}

/** Equal numbers of any type give the same text. */
export function numberKey(v: Val): string {
  const n = readNum(v)
  if (typeof n === 'number' && !Number.isFinite(n)) return String(n)
  if (typeof n === 'number' && Number.isInteger(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER) return trim({ coef: BigInt(n), exp: 0 })
  return trim(toDec(n))
}

function trim(d: Dec): string {
  if (d.coef === 0n) return '0'
  const s = d.coef.toString()
  let k = s.length
  while (s.charCodeAt(k - 1) === 48) k--
  return `${s.slice(0, k)}e${d.exp + s.length - k}`
}

// ---------------------------------------------------------------------------
// Order
// ---------------------------------------------------------------------------

function rank(type: number): number {
  switch (type) {
    case T.minKey:
      return -1
    case T.undefined:
      return 0
    case T.null:
      return 5
    case T.int:
    case T.double:
    case T.long:
    case T.decimal:
      return 10
    case T.string:
    case T.symbol:
      return 15
    case T.doc:
      return 20
    case T.array:
      return 25
    case T.binary:
      return 30
    case T.oid:
      return 35
    case T.bool:
      return 40
    case T.date:
      return 45
    case T.timestamp:
      return 47
    case T.regex:
      return 50
    case T.dbPointer:
      return 55
    case T.code:
      return 60
    case T.codeScope:
      return 65
    default:
      return 127
  }
}

const bytes = (a: Val, b: Val, skip = 0, tail = 0): number => a.buf.compare(b.buf, b.at + skip, b.end - tail, a.at + skip, a.end - tail)

const nameSlice = (e: El): Buffer => e.buf.subarray(e.from + 1, e.at - 1)

function compareFields(x: El[], y: El[]): number {
  const n = Math.min(x.length, y.length)
  for (let i = 0; i < n; i++) {
    const c = Math.sign(rank(x[i].type) - rank(y[i].type)) || Buffer.compare(nameSlice(x[i]), nameSlice(y[i])) || compareVal(x[i], y[i])
    if (c) return c
  }
  return Math.sign(x.length - y.length)
}

/** MongoDB's sort order of two values (simple collation): -1, 0 or 1. */
export function compareVal(a: Val, b: Val): number {
  const ra = rank(a.type)
  const rb = rank(b.type)
  if (ra !== rb) return ra < rb ? -1 : 1
  switch (ra) {
    case 10:
      return compareNumbers(a, b)
    case 15:
    case 60:
      return bytes(a, b, 4, 1)
    case 20:
    case 25:
      return compareFields(fieldsOf(a), fieldsOf(b))
    case 30:
      return Math.sign(a.end - a.at - (b.end - b.at)) || bytes(a, b, 4)
    case 35:
    case 40:
      return bytes(a, b)
    case 45: {
      const x = a.buf.readBigInt64LE(a.at)
      const y = b.buf.readBigInt64LE(b.at)
      return x < y ? -1 : x > y ? 1 : 0
    }
    case 47: {
      const x = a.buf.readBigUInt64LE(a.at)
      const y = b.buf.readBigUInt64LE(b.at)
      return x < y ? -1 : x > y ? 1 : 0
    }
    case 50: {
      const [pa, fa] = regexParts(a)
      const [pb, fb] = regexParts(b)
      return Buffer.compare(pa, pb) || Buffer.compare(fa, fb)
    }
    case 55:
      return Math.sign(a.end - a.at - (b.end - b.at)) || bytes(a, b)
    case 65: {
      const x = scopeParts(a)
      const y = scopeParts(b)
      return bytes(x.code, y.code) || compareVal(x.scope, y.scope)
    }
    default:
      return 0
  }
}

const regexParts = (v: Val): [Buffer, Buffer] => {
  const mid = v.buf.indexOf(0, v.at)
  return [v.buf.subarray(v.at, mid), v.buf.subarray(mid + 1, v.end - 1)]
}
const scopeParts = (v: Val): { code: Val; scope: Val } => {
  const at = v.at + 8
  const end = at + v.buf.readInt32LE(v.at + 4)
  return { code: { type: T.code, buf: v.buf, at, end: end - 1 }, scope: { type: T.doc, buf: v.buf, at: end, end: v.end } }
}

export function compareKeys(a: Val[], b: Val[]): number {
  for (let i = 0; i < a.length; i++) {
    const c = compareVal(a[i], b[i])
    if (c) return c
  }
  return 0
}

/** Values that are equal in the sort order (Int32 1 and Double 1) give the same text. */
export function keyText(v: Val): string {
  if (isNumber(v)) return `n${numberKey(v)}`
  if (isContainer(v)) return `${v.type}[${fieldsOf(v).map((e) => `${JSON.stringify(e.name)}:${keyText(e)}`).join()}]`
  const type = v.type === T.symbol ? T.string : v.type
  return `${type}:${v.buf.toString('latin1', v.at, v.end)}`
}
export const keysText = (k: Val[]): string => (k.length === 1 ? keyText(k[0]) : JSON.stringify(k.map(keyText)))

// ---------------------------------------------------------------------------
// Key fields
// ---------------------------------------------------------------------------

/** The key field holds a list, or lies inside one: such a document has no single key value. */
export const LIST = Symbol('list')

/** Value at a path; a missing field reads as null, like the server's sort. */
export function valueAt(doc: Buffer, segs: Buffer[]): Val | typeof LIST {
  let start = 0
  for (let s = 0; s < segs.length; s++) {
    const end = start + doc.readInt32LE(start) - 1
    const name = segs[s]
    let from = start + 4
    let found: Val | null = null
    while (from < end) {
      const type = doc[from]
      let i = from + 1
      while (doc[i] !== 0) i++
      const at = i + 1
      const next = at + valueLength(doc, type, at)
      if (next > end || next < at) throw new Error('Damaged BSON document')
      if (i - from - 1 === name.length && name.compare(doc, from + 1, i) === 0) {
        found = { type, buf: doc, at, end: next }
        break
      }
      from = next
    }
    if (!found) return NULL
    if (found.type === T.array) {
      // `items.0.sku` addresses one element, so it has one value.
      if (s + 1 < segs.length && /^\d+$/.test(segs[s + 1].toString('latin1'))) {
        start = found.at
        continue
      }
      return LIST
    }
    if (s === segs.length - 1) return found
    if (found.type !== T.doc) return NULL
    start = found.at
  }
  return NULL
}

/** Every value at a path, going into lists (what a query on that path looks at). */
export function valuesAt(v: Val, segs: string[]): Val[] {
  if (!segs.length) return v.type === T.array ? [v, ...fieldsOf(v)] : [v]
  if (!isContainer(v)) return []
  return fieldsOf(v).flatMap((e) => {
    if (e.name === segs[0]) return valuesAt(e, segs.slice(1))
    return v.type === T.array && e.type === T.doc ? valuesAt(e, segs) : []
  })
}

// ---------------------------------------------------------------------------
// Showing values
// ---------------------------------------------------------------------------

const MAX_DATE = 8_640_000_000_000_000n
const NAN_BITS = 0x7ff8000000000000n

/** Text of a value that a JavaScript object cannot hold exactly; undefined for all others (and containers). */
export function oddText(v: Val): string | undefined {
  switch (v.type) {
    case T.double: {
      const n = v.buf.readDoubleLE(v.at)
      if (Object.is(n, -0)) return "Double('-0')"
      if (!Number.isNaN(n)) return undefined
      const bits = v.buf.readBigUInt64LE(v.at)
      return bits === NAN_BITS ? undefined : `Double('NaN') /* 0x${bits.toString(16)} */`
    }
    case T.date: {
      const ms = v.buf.readBigInt64LE(v.at)
      return ms > MAX_DATE || ms < -MAX_DATE ? `Date(${ms}) /* outside the range of dates */` : undefined
    }
    case T.string:
    case T.symbol:
    case T.code: {
      const t = text(v.buf, v.at + 4, v.end - 1)
      if (!t.valid) return `${JSON.stringify(t.text)} /* not valid UTF-8 */`
      return v.type === T.symbol ? `BSONSymbol(${JSON.stringify(t.text)})` : undefined
    }
    case T.undefined:
      return 'undefined'
    case T.dbPointer: {
      const end = v.end - 12
      return `DBPointer(${JSON.stringify(text(v.buf, v.at + 4, end - 1).text)}, ObjectId('${v.buf.toString('hex', end, v.end)}'))`
    }
    case T.regex: {
      const [p, f] = regexParts(v)
      const pt = text(p, 0, p.length)
      const flags = f.toString('latin1')
      const sorted = [...flags].sort().join('')
      return pt.valid && flags === sorted ? undefined : `RegExp(${JSON.stringify(pt.text)}, ${JSON.stringify(flags)})`
    }
    case T.codeScope: {
      const { code, scope } = scopeParts(v)
      const t = text(code.buf, code.at, code.end)
      return t.valid && !hasOdd(scope) ? undefined : `Code(${JSON.stringify(t.text)}, ${valText(scope)})`
    }
    default:
      return undefined
  }
}

const DBREF = new Set(['$ref', '$id', '$db'])

/** Would decoding this value and encoding it again change it? */
export function hasOdd(v: Val): boolean {
  if (!isContainer(v)) return oddText(v) !== undefined
  const list = fieldsOf(v)
  const names = new Set<string>()
  let i = 0
  let refs = 0
  let int = -1
  for (const e of list) {
    if (v.type === T.array) {
      if (e.name !== String(i)) return true
    } else {
      if (names.has(e.name) || e.name.includes('\\x') || e.name === '__proto__') return true
      // JavaScript objects list integer-like names first, in ascending order.
      if (/^(0|[1-9]\d{0,9})$/.test(e.name)) {
        if (Number(e.name) < int) return true
        int = Number(e.name)
      } else int = Infinity
      if (DBREF.has(e.name)) refs++
      names.add(e.name)
    }
    if (hasOdd(e)) return true
    i++
  }
  return refs > 0
}

/** The value for display and for filters typed by people: BSON classes keep the number types. */
export function toValue(v: Val): unknown {
  return BSON.deserialize(document([element('v', v)]), { promoteValues: false, promoteLongs: false, bsonRegExp: true, validation: { utf8: false } }).v
}

/** Shell syntax written from the bytes: order, duplicate names and odd values included. */
export function valText(v: Val): string {
  if (v.type === T.doc) return `{${fieldsOf(v).map((e) => `${fieldName(e.name)}:${valText(e)}`).join(',')}}`
  if (v.type === T.array) return `[${fieldsOf(v).map(valText).join(',')}]`
  return oddText(v) ?? shellText(toValue(v))
}
/** The first bytes of a value. */
export const hexOf = (v: Val): string => {
  const h = v.buf.toString('hex', v.at, Math.min(v.end, v.at + 64))
  return v.end - v.at > 64 ? `${h}…` : h
}
export const fieldName = (n: string): string => (/^[A-Za-z_$][\w$]*$/.test(n) ? n : JSON.stringify(n))
