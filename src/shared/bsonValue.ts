import { dataDateEditText, dataDateText, getDataDateDisplay, parseDateInZone, resolveZone } from './dateFormat'
import {
  Binary,
  BSONRegExp,
  BSONSymbol,
  Code,
  DBRef,
  Decimal128,
  Double,
  Int32,
  Long,
  MaxKey,
  MinKey,
  ObjectId,
  Timestamp,
  UUID
} from 'bson'
import { parseFilter } from 'mongodb-query-parser'
import { hasOwnBsonType, readShell, writeShell } from './shellSyntax'
import { binaryBytes, isLegacyUuid, isUuid, legacyUuid, newUuid, randomUuid, uuidBytes, uuidString } from './uuid'
import type { UuidOrder } from './uuid'

/** Value types the user can pick when entering or converting a value. */
export const EDITABLE_TYPES = [
  'string',
  'int',
  'long',
  'double',
  'decimal',
  'bool',
  'date',
  'objectId',
  'null',
  'regex',
  'array',
  'object',
  'uuid',
  'binary',
  'timestamp',
  'code'
] as const
export type EditableType = (typeof EDITABLE_TYPES)[number]

/** Every BSON type we can recognise in a document. */
export type BsonTypeName =
  | EditableType
  | 'symbol'
  | 'dbref'
  | 'minKey'
  | 'maxKey'
  | 'undefined'

export const TYPE_LABELS: Record<BsonTypeName, string> = {
  string: 'String',
  int: 'Int32',
  long: 'Int64',
  double: 'Double',
  decimal: 'Decimal128',
  bool: 'Boolean',
  date: 'Date',
  objectId: 'ObjectId',
  null: 'Null',
  regex: 'Regex',
  array: 'Array',
  object: 'Object',
  binary: 'Binary',
  uuid: 'UUID',
  timestamp: 'Timestamp',
  code: 'Code',
  symbol: 'Symbol',
  dbref: 'DBRef',
  minKey: 'MinKey',
  maxKey: 'MaxKey',
  undefined: 'Undefined'
}

/** `$type` aliases accepted by MongoDB, used by the has-type operator. */
export const MONGO_TYPE_ALIASES = [
  'double',
  'string',
  'object',
  'array',
  'binData',
  'objectId',
  'bool',
  'date',
  'null',
  'regex',
  'javascript',
  'int',
  'timestamp',
  'long',
  'decimal',
  'minKey',
  'maxKey',
  'number'
]

export class ValueParseError extends Error {}

/** ISO date-times without an offset are UTC, like ISODate() in mongosh (JS would use local time). */
export function parseUtcDate(s: string): Date {
  const t = s.trim().replace(/^(\d{4}-\d{2}-\d{2}) (\d)/, '$1T$2')
  return new Date(/T\d{2}:\d{2}/.test(t) && !/(Z|[+-]\d{2}:?\d{2})$/i.test(t) ? `${t}Z` : t)
}

export function bsonTypeOf(v: unknown): BsonTypeName {
  if (v === null) return 'null'
  if (v === undefined) return 'undefined'
  if (typeof v === 'string') return 'string'
  if (typeof v === 'boolean') return 'bool'
  if (typeof v === 'number') return Number.isInteger(v) && Math.abs(v) <= 0x7fffffff ? 'int' : 'double'
  if (typeof v === 'bigint') return 'long'
  if (v instanceof Date || Object.prototype.toString.call(v) === '[object Date]') return 'date'
  if (v instanceof RegExp || Object.prototype.toString.call(v) === '[object RegExp]') return 'regex'
  if (Array.isArray(v)) return 'array'
  // A document may have a field of that name; the BSON classes inherit theirs.
  if (hasOwnBsonType(v as object)) return 'object'
  const t = (v as { _bsontype?: string })._bsontype
  switch (t) {
    case 'ObjectId':
      return 'objectId'
    case 'Int32':
      return 'int'
    case 'Long':
      return 'long'
    case 'Double':
      return 'double'
    case 'Decimal128':
      return 'decimal'
    case 'BSONRegExp':
      return 'regex'
    case 'Binary':
      return isUuid(v) ? 'uuid' : 'binary'
    case 'Timestamp':
      return 'timestamp'
    case 'Code':
      return 'code'
    case 'BSONSymbol':
      return 'symbol'
    case 'DBRef':
      return 'dbref'
    case 'MinKey':
      return 'minKey'
    case 'MaxKey':
      return 'maxKey'
  }
  return 'object'
}

/** True for a plain document (not an array, Date, RegExp or BSON wrapper). */
export function isPlainDoc(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && bsonTypeOf(v) === 'object'
}

const numberText = (v: unknown): string => {
  if (typeof v === 'number') return Object.is(v, -0) ? '-0' : String(v)
  const t = (v as { _bsontype?: string } | null)?._bsontype
  if (t === 'Double' || t === 'Int32') return numberText((v as Double).valueOf())
  return String(v)
}

/** Shell-syntax text of any value, e.g. `ObjectId('…')`. */
// ISODate('…Z') as toJSString writes it; inside a string literal the quote would be escaped ('), so text never matches.
const UTC_ISODATE = /ISODate\('(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)'\)/g

/**
 * mongosh syntax of a value. Dates are written in the zone of Settings → Dates & time zones with its offset
 * (`ISODate('2026-10-30T16:00:00.000+02:00')`), which parses back to the same instant.
 */
export function shellText(v: unknown, indent: number | string = 0, uuids: UuidOrder = 'stored'): string {
  if (v === undefined) return 'undefined'
  const text = writeShell(v, indent, uuids)
  const zone = resolveZone(getDataDateDisplay().zone)
  return zone === 'UTC' ? text : text.replace(UTC_ISODATE, (_, iso: string) => `ISODate('${dataDateEditText(new Date(iso))}')`)
}

/** Text the user sees in an editor for a value of an editable type (inverse of parseTyped). */
export function editText(v: unknown, uuids: UuidOrder = 'stored'): string {
  const t = bsonTypeOf(v)
  switch (t) {
    case 'string':
      return v as string
    case 'int':
    case 'double':
      return numberText(v)
    case 'long':
    case 'decimal':
      return String(v)
    case 'bool':
      return v ? 'true' : 'false'
    case 'date':
      return dataDateEditText(v as Date)
    case 'objectId':
      return (v as ObjectId).toHexString()
    case 'null':
      return ''
    case 'regex': {
      if (v instanceof RegExp || Object.prototype.toString.call(v) === '[object RegExp]') {
        const r = v as RegExp
        return `/${r.source}/${r.flags}`
      }
      const r = v as BSONRegExp
      return `/${r.pattern}/${r.options}`
    }
    case 'uuid':
      return uuidString(v as Binary, uuids)
    case 'timestamp': {
      const x = v as Timestamp
      return `Timestamp({ t: ${x.t}, i: ${x.i} })`
    }
    case 'code':
      return String((v as Code).code)
    default:
      return shellText(v, 2, uuids)
  }
}

/** Compact one-line text for table cells. */
export function cellText(v: unknown, uuids: UuidOrder = 'stored'): string {
  const t = bsonTypeOf(v)
  switch (t) {
    case 'string':
      return v as string
    case 'object':
      return `{ ${Object.keys(v as object).length} fields }`
    case 'array':
      return `[ ${(v as unknown[]).length} elements ]`
    case 'date':
      return dataDateText(v as Date)
    case 'objectId':
      return (v as ObjectId).toHexString()
    case 'null':
      return 'null'
    case 'undefined':
      return 'undefined'
    case 'double': {
      const n = Number((v as Double).valueOf())
      return Number.isInteger(n) && Math.abs(n) < 1e21 ? n.toFixed(1) : String(n)
    }
    case 'binary': {
      const b = v as Binary
      return `Binary(${b.sub_type}) ${b.length()} bytes`
    }
    case 'uuid':
      return uuidString(v as Binary, uuids)
    case 'dbref': {
      const r = v as DBRef
      return `DBRef(${r.collection}, ${shellText(r.oid, 0, uuids)})`
    }
    default:
      return editText(v, uuids)
  }
}

const INT32_MIN = -2147483648
const INT32_MAX = 2147483647

function parseRegexText(text: string): BSONRegExp {
  const m = /^\/(.*)\/([a-z]*)$/s.exec(text.trim())
  const bad = m && [...m[2]].find((c) => !'ilmsux'.includes(c))
  if (bad) throw new ValueParseError(`MongoDB does not support the regular expression option '${bad}'`)
  if (m && new Set(m[2]).size !== m[2].length) throw new ValueParseError('A regular expression option is given twice')
  return m ? new BSONRegExp(m[1], m[2]) : new BSONRegExp(text, '')
}

/** Parse editor text as a value of the given type. Throws ValueParseError on bad input. */
export function parseTyped(text: string, type: EditableType): unknown {
  const s = text.trim()
  switch (type) {
    case 'string':
      return text
    case 'int': {
      if (!/^[-+]?\d+$/.test(s)) throw new ValueParseError(`'${text}' is not a valid Int32`)
      const n = Number(s)
      if (n < INT32_MIN || n > INT32_MAX) throw new ValueParseError(`'${text}' is out of Int32 range`)
      return new Int32(n)
    }
    case 'long':
      if (!/^[-+]?\d+$/.test(s)) throw new ValueParseError(`'${text}' is not a valid Int64`)
      if (BigInt(s.replace(/^\+/, '')) !== BigInt.asIntN(64, BigInt(s.replace(/^\+/, '')))) throw new ValueParseError(`'${text}' is out of Int64 range`)
      return Long.fromString(s.replace(/^\+/, ''))
    case 'double': {
      const n = Number(s)
      if (s === '' || Number.isNaN(n)) {
        if (/^nan$/i.test(s)) return new Double(NaN)
        throw new ValueParseError(`'${text}' is not a valid Double`)
      }
      return new Double(n)
    }
    case 'decimal':
      try {
        return Decimal128.fromString(s)
      } catch {
        throw new ValueParseError(`'${text}' is not a valid Decimal128`)
      }
    case 'bool':
      if (/^(true|1|yes)$/i.test(s)) return true
      if (/^(false|0|no)$/i.test(s)) return false
      throw new ValueParseError(`'${text}' is not a valid Boolean`)
    case 'date': {
      const d = parseDateInZone(s)
      if (s === '' || isNaN(d.getTime())) throw new ValueParseError(`'${text}' is not a valid Date`)
      return d
    }
    case 'objectId': {
      const m = /^(?:ObjectId\(\s*)?["']?([0-9a-fA-F]{24})["']?(?:\s*\))?$/.exec(s)
      if (!m) throw new ValueParseError(`'${text}' is not a valid ObjectId`)
      return new ObjectId(m[1])
    }
    case 'null':
      return null
    case 'regex':
      return parseRegexText(text)
    case 'uuid': {
      const bytes = uuidBytes(s)
      if (bytes) return newUuid(bytes)
      const v = tryShell(s)
      if (isUuid(v)) return v
      throw new ValueParseError(`'${text}' is not a valid UUID`)
    }
    case 'binary': {
      const v = tryShell(s)
      if (bsonTypeOf(v) === 'binary' || bsonTypeOf(v) === 'uuid') return v
      throw new ValueParseError('Not a binary value')
    }
    case 'timestamp':
      return parseTimestampText(s)
    case 'code':
      return new Code(text)
    case 'array':
    case 'object': {
      let v: unknown
      try {
        v = parseShellValue(s)
      } catch (e) {
        throw new ValueParseError((e as Error).message)
      }
      if (type === 'array' && !Array.isArray(v)) throw new ValueParseError('Value is not an array')
      if (type === 'object' && !isPlainDoc(v)) throw new ValueParseError('Value is not an object')
      return v
    }
  }
}

function tryShell(s: string): unknown {
  try {
    return parseShellValue(s)
  } catch {
    return undefined
  }
}

const UINT32_MAX = 0xffffffff

/** `Timestamp({ t: 1700000000, i: 1 })`, `Timestamp(1700000000, 1)` or `1700000000, 1`. */
function parseTimestampText(s: string): Timestamp {
  const m = /^(?:Timestamp\()?\s*(?:\{\s*t:\s*)?(\d+)\s*(?:[,:]\s*(?:i:\s*)?(\d+)\s*)?\}?\s*\)?$/.exec(s)
  const t = Number(m?.[1])
  const i = Number(m?.[2] ?? 0)
  if (!m || t > UINT32_MAX || i > UINT32_MAX) throw new ValueParseError(`'${s}' is not a valid Timestamp (seconds and a counter, both up to ${UINT32_MAX})`)
  return new Timestamp({ t, i })
}

/**
 * parseTyped for a value that replaces `old`: what the text does not show is kept. A legacy UUID stays a legacy one
 * (typed in the byte order it is shown in), Code keeps its scope.
 */
export function parseLike(text: string, type: EditableType, old: unknown, uuids: UuidOrder = 'stored'): unknown {
  if (type === 'uuid' && isLegacyUuid(old)) {
    const bytes = uuidBytes(text)
    if (bytes) return legacyUuid(bytes, uuids)
  }
  const v = parseTyped(text, type)
  if (type === 'code' && bsonTypeOf(old) === 'code' && (old as Code).scope) return new Code((v as Code).code, (old as Code).scope)
  return v
}

/** Parse any shell-syntax expression (object, array or scalar). */
export function parseShellValue(text: string): unknown {
  return readShell(`{"v": ${text}\n}`, (t) => (parseFilter(t) as { v?: unknown } | undefined)?.v)
}

/** Convert a value to another type, keeping as much meaning as possible. `uuids`: how old UUIDs are shown as text. */
export function convertValue(v: unknown, to: EditableType, uuids: UuidOrder = 'stored'): unknown {
  if (to === 'null') return null
  const from = bsonTypeOf(v)
  if (from === to) return v
  if (to === 'string') return from === 'object' || from === 'array' ? shellText(v, 0, uuids) : from === 'binary' ? (v as Binary).toString('base64') : editText(v, uuids)
  if (from === 'uuid' && to === 'binary') return new Binary(binaryBytes(v as Binary), Binary.SUBTYPE_DEFAULT)
  if (from === 'date' && to === 'timestamp') return new Timestamp({ t: Math.floor((v as Date).getTime() / 1000), i: 0 })
  if (from === 'timestamp' && to === 'date') return new Date((v as Timestamp).t * 1000)
  if (from === 'binary' && to === 'uuid' && (v as Binary).length() === 16) return newUuid(binaryBytes(v as Binary))
  if (to === 'date' && from === 'objectId') return (v as ObjectId).getTimestamp()
  if (to === 'array') return [v]
  return parseTyped(editText(v, uuids), to)
}

/** Default value for a newly chosen type. */
export function defaultValue(type: EditableType): unknown {
  switch (type) {
    case 'string':
      return ''
    case 'int':
      return new Int32(0)
    case 'long':
      return Long.fromNumber(0)
    case 'double':
      return new Double(0)
    case 'decimal':
      return Decimal128.fromString('0')
    case 'bool':
      return false
    case 'date':
      return new Date()
    case 'objectId':
      return new ObjectId()
    case 'null':
      return null
    case 'regex':
      return new BSONRegExp('', '')
    case 'array':
      return []
    case 'object':
      return {}
    case 'uuid':
      return randomUuid()
    case 'binary':
      return new Binary(new Uint8Array(0), Binary.SUBTYPE_DEFAULT)
    case 'timestamp':
      return new Timestamp({ t: Math.floor(Date.now() / 1000), i: 1 })
    case 'code':
      return new Code('function () {\n  \n}')
  }
}

/** Types edited in the one line of a table or tree cell; the others need the value dialog. */
export const isInlineType = (t: BsonTypeName): t is EditableType => isEditableType(t) && !['array', 'object', 'null', 'binary', 'code'].includes(t)

export function isEditableType(t: BsonTypeName): t is EditableType {
  return (EDITABLE_TYPES as readonly string[]).includes(t)
}

// Re-exported so renderer code imports BSON classes from one place.
export {
  Binary,
  BSONRegExp,
  BSONSymbol,
  Code,
  DBRef,
  Decimal128,
  Double,
  Int32,
  Long,
  MaxKey,
  MinKey,
  ObjectId,
  Timestamp,
  UUID
}
