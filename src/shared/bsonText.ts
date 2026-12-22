import type { Binary, BSONSymbol, Code, DBRef, Decimal128, Double, Int32, Long, ObjectId, Timestamp } from 'bson'
import type { JsonFlavor } from './api'
import type { LossNotes } from './lossNotes'
import { bsonTypeTag, entriesOf, isDateValue, isDocValue, isRegExpValue, ODate, ODbPointer, ODoc } from './orderedDoc'

/*
 * Text of BSON values: mongo shell syntax, extended JSON and plain JSON. Works on ordered documents (ODoc) and on
 * plain objects, without Node APIs, so export files and the clipboard give the same text.
 */

export const INT32_MIN = -2147483648
export const INT32_MAX = 2147483647
const MAX_SAFE = Number.MAX_SAFE_INTEGER

type AnyDoc = ODoc | Record<string, unknown>
export type RegexLike = { pattern: string; options: string }

export function regexParts(v: unknown): RegexLike {
  if (isRegExpValue(v)) return { pattern: v.source, options: v.flags }
  const r = v as RegexLike
  return { pattern: r.pattern, options: r.options }
}

const isUuid = (b: Binary): boolean => b.sub_type === 4 && b.length() === 16

export function uuidText(b: Binary): string {
  const hex = b.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

const base64 = (b: Binary): string => b.toString('base64')

/** Double literal that re-parses as a Double (always has a `.` or exponent). */
export function doubleLiteral(n: number): string {
  if (Number.isNaN(n)) return 'NaN'
  if (n === Infinity) return 'Infinity'
  if (n === -Infinity) return '-Infinity'
  if (Object.is(n, -0)) return '-0.0'
  const s = String(n)
  return /[.eE]/.test(s) ? s : `${s}.0`
}

/** A plain JS number is stored by the driver as Int32 when it is an int32-range integer, else as Double. */
export const isInt32Number = (n: number): boolean => Number.isInteger(n) && n >= INT32_MIN && n <= INT32_MAX && !Object.is(n, -0)

function isoOrNull(d: Date): string | null {
  if (Number.isNaN(d.getTime())) return null
  const y = d.getUTCFullYear()
  return y >= 0 && y <= 9999 ? d.toISOString() : null
}

/** A `$ref` / `$id` / `$db` document without other fields, in the usual order. */
function dbRefParts(v: unknown): { ref: string; id: unknown; db?: string } | null {
  if (!isDocValue(v)) return null
  const e = entriesOf(v)
  if (e.length < 2 || e.length > 3 || e[0][0] !== '$ref' || e[1][0] !== '$id' || typeof e[0][1] !== 'string') return null
  if (e.length === 2) return { ref: e[0][1], id: e[1][1] }
  return e[2][0] === '$db' && typeof e[2][1] === 'string' ? { ref: e[0][1], id: e[1][1], db: e[2][1] } : null
}

const dbRefDoc = (r: DBRef): ODoc =>
  new ODoc([['$ref', r.collection], ['$id', r.oid], ...(r.db ? ([['$db', r.db]] as [string, unknown][]) : []), ...Object.entries(r.fields ?? {})])

function hasRepeatedName(entries: [string, unknown][]): boolean {
  if (entries.length < 2) return false
  return new Set(entries.map((e) => e[0])).size !== entries.length
}

// ---------------------------------------------------------------------------
// Extended JSON type markers
// ---------------------------------------------------------------------------

/** Fields that mark a type in extended JSON; a document made of them reads back as that type. */
export const EJSON_KEYS = new Set([
  '$oid',
  '$date',
  '$numberInt',
  '$numberLong',
  '$numberDouble',
  '$numberDecimal',
  '$binary',
  '$uuid',
  '$regularExpression',
  '$regex',
  '$timestamp',
  '$symbol',
  '$code',
  '$minKey',
  '$maxKey',
  '$undefined',
  '$dbPointer'
])

const looksLikeMarker = (entries: [string, unknown][]): boolean =>
  entries.length > 0 && entries.length <= 2 && EJSON_KEYS.has(entries[0][0]) && (entries.length === 1 || ['$options', '$scope', '$type'].includes(entries[1][0]))

function inspect(v: AnyDoc, entries: [string, unknown][], notes: LossNotes | undefined): void {
  if (!notes) return
  if (v instanceof ODoc && hasRepeatedName(entries)) notes.add('duplicateFields')
  if (looksLikeMarker(entries)) notes.add('typeMarker')
}

// ---------------------------------------------------------------------------
// Shell syntax
// ---------------------------------------------------------------------------

export type ShellStyle = 'shell' | 'legacyShell'

/** Can `/pattern/options` stand for exactly this pattern? Otherwise a constructor with strings is written. */
function literalRegex(r: RegexLike): string | null {
  if (!r.pattern || r.pattern[0] === '*' || /[\n\r\0\u2028\u2029]/.test(r.pattern) || !/^i?m?s?$/.test(r.options)) return null
  let out = ''
  let inClass = false
  for (let i = 0; i < r.pattern.length; i++) {
    const c = r.pattern[i]
    if (c === '\\') {
      const next = r.pattern[++i]
      // `\/` in a literal is read as a bare `/`.
      if (next === undefined || next === '/') return null
      out += c + next
      continue
    }
    if (c === '[') inClass = true
    else if (c === ']') inClass = false
    out += c === '/' ? '\\/' : c
  }
  return inClass ? null : `/${out}/${r.options}`
}

function shellScalar(v: unknown, style: ShellStyle, nested: (x: unknown) => string, notes?: LossNotes): string | undefined {
  if (v === null) return 'null'
  if (v === undefined) return 'undefined'
  switch (typeof v) {
    case 'string':
      return JSON.stringify(v)
    case 'boolean':
      return v ? 'true' : 'false'
    case 'number':
      return isInt32Number(v) ? `NumberInt(${v})` : doubleLiteral(v)
    case 'bigint':
      return `NumberLong(${JSON.stringify(v.toString())})`
  }
  if (v instanceof ODate) {
    notes?.add('farDate')
    return `new Date(${v.ms})`
  }
  if (isDateValue(v)) {
    const iso = isoOrNull(v)
    return iso ? `ISODate(${JSON.stringify(iso)})` : `new Date(${v.getTime()})`
  }
  if (isRegExpValue(v) || bsonTypeTag(v) === 'BSONRegExp') {
    const r = regexParts(v)
    return literalRegex(r) ?? `BSONRegExp(${JSON.stringify(r.pattern)}, ${JSON.stringify(r.options)})`
  }
  switch (bsonTypeTag(v)) {
    case 'ObjectId':
      return `ObjectId(${JSON.stringify((v as ObjectId).toHexString())})`
    case 'Int32':
      return `NumberInt(${(v as Int32).valueOf()})`
    case 'Double':
      return doubleLiteral((v as Double).valueOf())
    case 'Long': {
      const s = (v as Long).toString()
      if (style === 'legacyShell' && Math.abs(Number(s)) <= MAX_SAFE) return `NumberLong(${s})`
      return `NumberLong(${JSON.stringify(s)})`
    }
    case 'Decimal128':
      return `NumberDecimal(${JSON.stringify((v as Decimal128).toString())})`
    case 'Binary': {
      const b = v as Binary
      if (isUuid(b)) return `UUID(${JSON.stringify(uuidText(b))})`
      return `BinData(${b.sub_type}, ${JSON.stringify(base64(b))})`
    }
    case 'Timestamp': {
      const t = v as Timestamp
      return style === 'legacyShell' ? `Timestamp(${t.t}, ${t.i})` : `Timestamp({ t: ${t.t}, i: ${t.i} })`
    }
    case 'Code': {
      const c = v as Code
      return c.scope ? `Code(${JSON.stringify(c.code)}, ${nested(c.scope)})` : `Code(${JSON.stringify(c.code)})`
    }
    case 'DBRef':
      return nested(dbRefDoc(v as DBRef))
    case 'MinKey':
      return 'MinKey()'
    case 'MaxKey':
      return 'MaxKey()'
    case 'BSONSymbol':
    case 'DBPointer':
      // No shell constructor; canonical EJSON is understood by our importer.
      return ejsonText(v, { relaxed: false, pretty: false })
  }
  return undefined
}

function shellValue(v: unknown, style: ShellStyle, pretty: boolean, level: number, notes?: LossNotes): string {
  const nested = (x: unknown): string => shellValue(x, style, pretty, level, notes)
  const scalar = shellScalar(v, style, nested, notes)
  if (scalar !== undefined) return scalar
  const unit = style === 'legacyShell' ? '\t' : '  '
  const pad = pretty ? unit.repeat(level + 1) : ''
  const endPad = pretty ? unit.repeat(level) : ''
  const nl = pretty ? '\n' : ''
  const colon = style === 'legacyShell' ? ' : ' : ': '
  if (Array.isArray(v)) {
    if (!v.length) return style === 'legacyShell' ? '[ ]' : '[]'
    const items = v.map((x) => pad + shellValue(x, style, pretty, level + 1, notes))
    if (!pretty) return style === 'legacyShell' ? `[ ${items.join(', ')} ]` : `[${items.join(', ')}]`
    return `[${nl}${items.join(`,${nl}`)}${nl}${endPad}]`
  }
  const ref = dbRefParts(v)
  if (ref) return `DBRef(${[JSON.stringify(ref.ref), nested(ref.id), ...(ref.db === undefined ? [] : [JSON.stringify(ref.db)])].join(', ')})`
  const entries = entriesOf(v as AnyDoc)
  if (!entries.length) return style === 'legacyShell' ? '{ }' : '{}'
  inspect(v as AnyDoc, entries, notes)
  const items = entries.map(([k, x]) => `${pad}${JSON.stringify(k)}${colon}${shellValue(x, style, pretty, level + 1, notes)}`)
  if (!pretty) return style === 'legacyShell' ? `{ ${items.join(', ')} }` : `{${items.join(', ')}}`
  return `{${nl}${items.join(`,${nl}`)}${nl}${endPad}}`
}

// ---------------------------------------------------------------------------
// Extended and plain JSON
// ---------------------------------------------------------------------------

/** A number or keyword already in JSON syntax. */
class Raw {
  constructor(readonly text: string) {}
}

/** JSON text laid out like JSON.stringify, from ordered documents; `map` turns BSON values into JSON nodes. */
function emitJson(v: unknown, pretty: boolean, level: number, map: (v: unknown) => unknown): string {
  const x = map(v)
  if (x instanceof Raw) return x.text
  if (x === null || typeof x === 'string' || typeof x === 'boolean') return JSON.stringify(x)
  const nl = pretty ? `\n${'  '.repeat(level + 1)}` : ''
  const end = pretty ? `\n${'  '.repeat(level)}` : ''
  if (Array.isArray(x)) return x.length ? `[${x.map((y) => nl + emitJson(y, pretty, level + 1, map)).join(',')}${end}]` : '[]'
  const entries = entriesOf(x as AnyDoc)
  if (!entries.length) return '{}'
  return `{${entries.map(([k, y]) => `${nl}${JSON.stringify(k)}:${pretty ? ' ' : ''}${emitJson(y, pretty, level + 1, map)}`).join(',')}${end}}`
}

const doc = (...entries: [string, unknown][]): ODoc => new ODoc(entries)

function ejsonNode(v: unknown, relaxed: boolean, notes?: LossNotes): unknown {
  if (v instanceof Raw || v === null || typeof v === 'string' || typeof v === 'boolean') return v
  if (v === undefined) return doc(['$undefined', true])
  if (typeof v === 'number') return isInt32Number(v) ? int(v, relaxed) : dbl(v, relaxed)
  if (typeof v === 'bigint') return long(v.toString(), relaxed, notes)
  if (v instanceof ODate) return doc(['$date', doc(['$numberLong', v.ms.toString()])])
  if (isDateValue(v)) {
    const ms = v.getTime()
    if (relaxed && ms >= 0 && ms <= 253402300799999) return doc(['$date', ms % 1000 ? v.toISOString() : v.toISOString().replace('.000Z', 'Z')])
    return doc(['$date', doc(['$numberLong', String(ms)])])
  }
  if (isRegExpValue(v) || bsonTypeTag(v) === 'BSONRegExp') {
    const r = regexParts(v)
    return doc(['$regularExpression', doc(['pattern', r.pattern], ['options', r.options])])
  }
  switch (bsonTypeTag(v)) {
    case 'ObjectId':
      return doc(['$oid', (v as ObjectId).toHexString()])
    case 'Int32':
      return int((v as Int32).valueOf(), relaxed)
    case 'Double':
      return dbl((v as Double).valueOf(), relaxed)
    case 'Long':
      return long((v as Long).toString(), relaxed, notes)
    case 'Decimal128':
      return doc(['$numberDecimal', (v as Decimal128).toString()])
    case 'Binary': {
      const b = v as Binary
      return doc(['$binary', doc(['base64', base64(b)], ['subType', b.sub_type.toString(16).padStart(2, '0')])])
    }
    case 'Timestamp': {
      const t = v as Timestamp
      return doc(['$timestamp', doc(['t', new Raw(String(t.t))], ['i', new Raw(String(t.i))])])
    }
    case 'Code': {
      const c = v as Code
      return c.scope ? doc(['$code', c.code], ['$scope', c.scope]) : doc(['$code', c.code])
    }
    case 'DBRef':
      return dbRefDoc(v as DBRef)
    case 'DBPointer': {
      const p = v as ODbPointer
      return doc(['$dbPointer', doc(['$ref', p.ns], ['$id', p.id])])
    }
    case 'MinKey':
      return doc(['$minKey', new Raw('1')])
    case 'MaxKey':
      return doc(['$maxKey', new Raw('1')])
    case 'BSONSymbol':
      return doc(['$symbol', (v as BSONSymbol).valueOf()])
  }
  if (!Array.isArray(v)) inspect(v as AnyDoc, entriesOf(v as AnyDoc), notes)
  return v
}

const int = (n: number, relaxed: boolean): unknown => (relaxed ? new Raw(String(n)) : doc(['$numberInt', String(n)]))
const dbl = (n: number, relaxed: boolean): unknown => (relaxed && Number.isFinite(n) ? new Raw(doubleLiteral(n)) : doc(['$numberDouble', doubleLiteral(n)]))
function long(s: string, relaxed: boolean, notes?: LossNotes): unknown {
  if (!relaxed) return doc(['$numberLong', s])
  notes?.add('relaxedLong')
  return new Raw(s)
}

/** Extended JSON v2 of a value; relaxed numbers keep `1.0` apart from `1`. */
export function ejsonText(v: unknown, o: { relaxed: boolean; pretty: boolean; notes?: LossNotes }): string {
  // The markers made here are documents too: only documents of the source are inspected for look-alikes.
  const made = new WeakSet<object>()
  const map = (x: unknown): unknown => {
    if (x instanceof ODoc && made.has(x)) return x
    const n = ejsonNode(x, o.relaxed, o.notes)
    if (n !== x && n instanceof ODoc) mark(n, made)
    return n
  }
  return emitJson(v, o.pretty, 0, map)
}

/** Marks a type marker and the documents it is made of, but not the user's values inside (`$scope`, `$id`). */
function mark(n: ODoc, made: WeakSet<object>): void {
  made.add(n)
  for (const [k, x] of n.entries) if (x instanceof ODoc && k !== '$scope' && k !== '$id') mark(x, made)
}

function numberOrString(s: string): number | string {
  const n = Number(s)
  return Number.isFinite(n) && Math.abs(n) <= MAX_SAFE && String(n) === s.replace(/^\+/, '') ? n : s
}

/** One level of a BSON value as plain JSON data (ObjectId → hex, Date → ISO, numbers → numbers, …). */
function pureNode(v: unknown, notes?: LossNotes): unknown {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v
  if (v === undefined) {
    notes?.add('undefinedNull')
    return null
  }
  const num = (n: number): number | null => {
    if (Number.isFinite(n)) return n
    notes?.add('pureNumbers')
    return null
  }
  if (typeof v === 'number') return num(v)
  if (typeof v === 'bigint') return numberOrString(v.toString())
  if (v instanceof ODate) {
    notes?.add('farDateText')
    return v.ms.toString()
  }
  if (Array.isArray(v)) return v
  const tag = bsonTypeTag(v)
  if (tag === 'Int32' || tag === 'Double') return num((v as Double).valueOf())
  if (isDateValue(v)) {
    notes?.add('pureTypes')
    return Number.isNaN(v.getTime()) ? null : v.toISOString()
  }
  if (isRegExpValue(v) || tag === 'BSONRegExp') {
    notes?.add('pureTypes')
    const r = regexParts(v)
    return `/${r.pattern}/${r.options}`
  }
  if (tag) notes?.add('pureTypes')
  switch (tag) {
    case 'ObjectId':
      return (v as ObjectId).toHexString()
    case 'Long':
      return numberOrString((v as Long).toString())
    case 'Decimal128': {
      const s = (v as Decimal128).toString()
      const n = Number(s)
      return Number.isFinite(n) && Math.abs(n) <= MAX_SAFE && /^[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?$/.test(s) && s.replace(/[-+.eE]/g, '').length <= 15 ? n : s
    }
    case 'Binary':
      return isUuid(v as Binary) ? uuidText(v as Binary) : base64(v as Binary)
    case 'Timestamp':
      return doc(['t', (v as Timestamp).t], ['i', (v as Timestamp).i])
    case 'Code': {
      const c = v as Code
      return c.scope ? doc(['code', c.code], ['scope', c.scope]) : c.code
    }
    case 'DBRef':
      return dbRefDoc(v as DBRef)
    case 'DBPointer':
      return doc(['$ref', (v as ODbPointer).ns], ['$id', (v as ODbPointer).id])
    case 'MinKey':
    case 'MaxKey':
      return tag
    case 'BSONSymbol':
      return (v as BSONSymbol).valueOf()
  }
  if (notes && v instanceof ODoc && hasRepeatedName(v.entries)) notes.add('duplicateFields')
  return v
}

/** Convert a BSON value to plain JSON data. */
export function toPure(v: unknown): unknown {
  const x = pureNode(v)
  if (Array.isArray(x)) return x.map(toPure)
  return x !== null && typeof x === 'object' ? Object.fromEntries(entriesOf(x as AnyDoc).map(([k, y]) => [k, toPure(y)])) : x
}

const pureText = (v: unknown, pretty: boolean, notes?: LossNotes): string =>
  emitJson(v, pretty, 0, (x) => {
    const n = pureNode(x, notes)
    return typeof n === 'number' ? new Raw(Object.is(n, -0) ? '-0.0' : String(n)) : n
  })

/** Format one document in the given flavour. `pretty` indents with newlines. */
export function formatDoc(d: AnyDoc, flavor: JsonFlavor, pretty = false, notes?: LossNotes): string {
  switch (flavor) {
    case 'shell':
    case 'legacyShell':
      return shellValue(d, flavor, pretty, 0, notes)
    case 'canonical':
      return ejsonText(d, { relaxed: false, pretty, notes })
    case 'relaxed':
      return ejsonText(d, { relaxed: true, pretty, notes })
    case 'pure':
      return pureText(d, pretty, notes)
  }
}
