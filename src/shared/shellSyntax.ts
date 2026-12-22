import { BSONRegExp, Code, DBRef, Decimal128, Double, Int32, Long } from 'bson'
import type { Binary } from 'bson'
import { toJSString } from 'mongodb-query-parser'
import { withNodeBuffer } from './parserBuffer'
import { legacyUuid, legacyUuidCall, newUuid, randomUuid, uuidBytes } from './uuid'
import type { UuidOrder } from './uuid'

/**
 * Shell syntax that survives a round trip. The parser and the printer of mongodb-query-parser are good for queries,
 * but not exact enough for saving documents: -0 is printed as 0, a regular expression JavaScript does not accept
 * and a misspelt `Objectid(…)` read back as nothing (the field would be lost), NumberInt(3000000000) wraps around.
 */

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

const RESERVED = new Set(
  (
    'break else new var case finally return void catch for switch while continue function this with default if throw delete in try ' +
    'do instanceof typeof abstract enum int short boolean export interface static byte extends long super char final native synchronized ' +
    'class float package throws const goto private transient debugger implements protected volatile double import public let yield'
  ).split(' ')
)
const plainKey = (k: string): boolean => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) && !RESERVED.has(k)
const keyText = (k: string): string => (plainKey(k) ? k : toJSString(k as never, 0)!)

/** `_bsontype` as a field of the document (old exports of ObjectIds), not a BSON class of the driver. */
export const hasOwnBsonType = (v: object): boolean => Object.prototype.hasOwnProperty.call(v, '_bsontype')

/** The dates ISODate() reads: years 0 to 9999. */
const isoRange = (ms: number): boolean => ms >= -62167219200000 && ms <= 253402300799999

function regexText(pattern: string, options: string): string {
  let name = 'RegExp'
  try {
    new RegExp(pattern, options)
  } catch {
    name = 'BSONRegExp'
  }
  return `${name}(${JSON.stringify(pattern)}${options ? `, '${options}'` : ''})`
}

/** Shell syntax of a value; reading it with `readShell` gives the same value. `uuids`: how legacy UUIDs are written. */
export function writeShell(v: unknown, indent: number | string = 0, uuids: UuidOrder = 'stored'): string {
  const space = typeof indent === 'number' ? ' '.repeat(indent) : indent
  const eol = space ? '\n' : ''
  const block = (open: string, parts: string[], close: string): string =>
    parts.length ? `${open}${eol}${parts.map((p) => (space ? space + p.replace(/\n/g, `\n${space}`) : p)).join(`,${eol}`)}${eol}${close}` : open + close
  const write = (x: unknown): string => {
    if (x === null || typeof x !== 'object') return toJSString(x as object, 0) ?? String(x)
    if (Array.isArray(x)) return block('[', Array.from(x, write), ']')
    if (x instanceof Date) {
      const ms = x.getTime()
      return isoRange(ms) ? toJSString(x, 0)! : `new Date(${ms})`
    }
    const type = hasOwnBsonType(x) ? undefined : (x as { _bsontype?: string })._bsontype
    switch (type) {
      case undefined:
        break
      case 'Double':
        return Object.is((x as Double).valueOf(), -0) ? "Double('-0')" : toJSString(x, 0)!
      case 'BSONSymbol':
        return `Symbol(${toJSString(String((x as { value?: string }).value) as never, 0)})`
      case 'BSONRegExp':
        return regexText((x as BSONRegExp).pattern, (x as BSONRegExp).options)
      case 'Code': {
        const c = x as Code
        return `Code(${JSON.stringify(String(c.code))}${c.scope ? `, ${writeShell(c.scope, 0, uuids)}` : ''})`
      }
      case 'DBRef': {
        const r = x as DBRef
        const extra = r.fields && Object.keys(r.fields).length > 0
        const args = [JSON.stringify(r.collection), writeShell(r.oid, 0, uuids)]
        if (r.db || extra) args.push(r.db === undefined ? 'undefined' : JSON.stringify(r.db))
        if (extra) args.push(writeShell(r.fields, 0, uuids))
        return `DBRef(${args.join(', ')})`
      }
      case 'Binary':
        return legacyUuidCall(x, uuids) ?? toJSString(x, 0)!
      default:
        return toJSString(x, 0)!
    }
    if (Object.prototype.toString.call(x) !== '[object Object]') return toJSString(x, indent) ?? String(x)
    const parts = Object.entries(x)
      .filter(([, y]) => y !== undefined)
      .map(([k, y]) => `${keyText(k)}:${space ? ' ' : ''}${write(y)}`)
    return block('{', parts, '}')
  }
  return write(v)
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export class ShellSyntaxError extends Error {}

const intText = (v: unknown, what: string): string => {
  const s = String(v ?? 0).trim()
  if (!/^[-+]?\d+$/.test(s)) throw new ShellSyntaxError(`${what}(${JSON.stringify(v)}) is not a whole number`)
  return s.replace(/^\+/, '')
}

const int32 = (v: unknown): Int32 => {
  const n = Number(intText(v, 'NumberInt'))
  if (n < -2147483648 || n > 2147483647) throw new ShellSyntaxError(`NumberInt(${String(v)}) is out of the Int32 range. Use NumberLong('${String(v)}')`)
  return new Int32(n)
}

const long = (v: unknown): Long => {
  if (typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v)) throw new ShellSyntaxError('Write a number this large as text, or digits are lost: NumberLong("…")')
  const s = intText(v, 'NumberLong')
  const n = BigInt(s)
  if (n < -(2n ** 63n) || n >= 2n ** 63n) throw new ShellSyntaxError(`NumberLong(${s}) is out of the Int64 range`)
  return Long.fromString(s)
}

const double = (v: unknown): Double => {
  const n = v === undefined ? 0 : Number(v)
  if (Number.isNaN(n) && !(typeof v === 'number' || /^[-+]?nan$/i.test(String(v).trim()))) throw new ShellSyntaxError(`Double(${JSON.stringify(v)}) is not a number`)
  return new Double(n)
}

const decimal = (v: unknown): Decimal128 => Decimal128.fromString(String(v ?? 0).trim())

const OPTIONS = 'ilmsux'
const regex = (pattern: unknown, options: unknown): BSONRegExp => {
  const inner = pattern instanceof RegExp ? pattern : null
  const o = [...new Set(String(options ?? inner?.flags ?? ''))].sort()
  const bad = o.find((c) => !OPTIONS.includes(c))
  if (bad) throw new ShellSyntaxError(`MongoDB does not support the regular expression option '${bad}'`)
  return new BSONRegExp(inner ? inner.source : String(pattern ?? ''), o.join(''))
}

const uuidArg = (v: unknown, name: string): Uint8Array => {
  const b = uuidBytes(String(v))
  if (!b) throw new ShellSyntaxError(`${name}(${JSON.stringify(v)}) is not a UUID (32 hex digits)`)
  return b
}
const uuid = (v: unknown): Binary => (v === undefined ? randomUuid() : newUuid(uuidArg(v, 'UUID')))
const legacy = (order: UuidOrder) => (v: unknown) => legacyUuid(uuidArg(v, 'UUID'), order)

/** Constructors read here instead of by the parser, because it changes or loses their value in some cases. */
const OWN: Record<string, (a: unknown, b: unknown) => unknown> = {
  RegExp: regex,
  BSONRegExp: regex,
  NumberInt: int32,
  Int32: int32,
  NumberLong: long,
  Int64: long,
  Double: double,
  NumberDecimal: decimal,
  Decimal128: decimal,
  UUID: uuid,
  LegacyJavaUUID: legacy('java'),
  LegacyCSharpUUID: legacy('csharp'),
  LegacyPythonUUID: legacy('python'),
  // Older names of the same.
  JUUID: legacy('java'),
  CSUUID: legacy('csharp'),
  PYUUID: legacy('python')
}

/** Carries an own constructor through the parser as `DBRef('\u0001Name', a, b)`. */
const MARK = '\u0001'
const IDENT = /[A-Za-z0-9_$]/

/** `text` with the calls of OWN constructors marked. Strings, comments, regular expressions and nested calls stay as they are. */
function mark(text: string): string {
  let out = ''
  let i = 0
  /** Last character that is not white space or a comment: tells a regular expression from a division. */
  let last = ''
  let afterWord = false
  /** Open brackets; true = the arguments of a call. */
  const open: boolean[] = []
  const take = (to: number): void => {
    out += text.slice(i, to)
    i = to
  }
  while (i < text.length) {
    const c = text[i]
    if (/\s/.test(c)) {
      take(i + 1)
      continue
    }
    if (c === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      const end = text[i + 1] === '/' ? text.indexOf('\n', i) : text.indexOf('*/', i + 2) + 2
      take(end < i + 2 ? text.length : end)
      continue
    }
    if (c === '"' || c === "'" || c === '`' || (c === '/' && !/[\w$)\]}'"`]/.test(last))) {
      let j = i + 1
      let set = false
      while (j < text.length && (text[j] !== c || set)) {
        if (text[j] === '\\') j++
        else if (c === '/' && text[j] === '[') set = true
        else if (c === '/' && text[j] === ']') set = false
        j++
      }
      take(Math.min(j + 1, text.length))
      last = '"'
      afterWord = false
      continue
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1
      while (j < text.length && IDENT.test(text[j])) j++
      const word = text.slice(i, j)
      const call = /^\s*\(/.exec(text.slice(j, j + 50))
      if (call && last !== '.' && Object.hasOwn(OWN, word) && !open.includes(true)) {
        i = j + call[0].length
        out += `DBRef('\\u0001${word}'${/^\s*\)/.test(text.slice(i, i + 50)) ? '' : ','}`
        open.push(true)
        last = '('
        afterWord = false
        continue
      }
      take(j)
      last = word[word.length - 1]
      afterWord = true
      continue
    }
    if (c === '(' || c === '[' || c === '{') open.push(c === '(' && (afterWord || last === ')'))
    else if (c === ')' || c === ']' || c === '}') open.pop()
    take(i + 1)
    last = c
    afterWord = false
  }
  return out
}

function finish(v: unknown, path: string): unknown {
  if (v === undefined) throw new ShellSyntaxError(`${path ? `The value of "${path}"` : 'The value'} was not understood, or is undefined (which MongoDB cannot store)`)
  if (v === null || typeof v !== 'object') return v
  if (v instanceof RegExp) return regex(v, undefined)
  if (Array.isArray(v)) return v.map((x, i) => finish(x, path ? `${path}.${i}` : String(i)))
  if (Object.prototype.toString.call(v) !== '[object Object]') return v
  if (!hasOwnBsonType(v) && (v as { _bsontype?: string })._bsontype) {
    const r = v as DBRef
    return r._bsontype === 'DBRef' && typeof r.collection === 'string' && r.collection.startsWith(MARK) ? OWN[r.collection.slice(1)](r.oid, r.db) : v
  }
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v)) {
    const y = finish(x, path ? `${path}.${k}` : k)
    if (k === '__proto__') Object.defineProperty(out, k, { value: y, enumerable: true, configurable: true, writable: true })
    else out[k] = y
  }
  return out
}

/** Reads shell syntax with one of the parsers of mongodb-query-parser. Nothing is dropped silently: what is not understood throws. */
export function readShell(text: string, parse: (text: string) => unknown): unknown {
  const v = withNodeBuffer(() => parse(mark(text)))
  // The parsers answer '' (or nothing) to calls and names they do not know.
  if (v === undefined || v === '') throw new ShellSyntaxError('Not understood: check the names of functions such as ObjectId("…") and ISODate("…")')
  return finish(v, '')
}
