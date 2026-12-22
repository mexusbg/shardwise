import { Binary, Decimal128, Double, Int32, Long, ObjectId, UUID } from 'bson'
import type { CsvColumnType } from './api'
import { INT32_MAX, INT32_MIN } from './bsonText'

/*
 * Typed values from the text of a CSV cell, an Excel cell or the clipboard.
 */

/** Order of day, month and year in dates; `iso` is 2026-12-31 and milliseconds since 1970. */
export type DateOrder = 'iso' | 'dmy' | 'mdy' | 'ymd'

export interface TextValueOptions {
  dateOrder?: DateOrder
  /** Zone of times written without one. Unset (tasks saved before this option): whatever `Date` does. */
  zone?: 'utc' | 'local'
  /** 1.234,56 instead of 1234.56 */
  decimalComma?: boolean
  /** Reads `{…}` / `[…]` written by an export; undefined when the text is something else. */
  json?: (text: string) => unknown
}

export class CellError extends Error {}

/** Sentinel: leave the field out of the document. */
export const OMIT = Symbol('omit')

export const daysInMonth = (year: number, month: number): number => (month < 1 || month > 12 ? 0 : new Date(Date.UTC(2000 + (year % 400), month, 0)).getUTCDate())

const NUMERIC = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/
/** Text only a number looks like: no plus sign (phone numbers), no leading zeros (codes), `1e5` alone is a code too. */
const PLAIN_NUMBER = /^-?(?:(?:0|[1-9]\d*)(?:\.\d+)?|\.\d+)(?:[eE][-+]\d+)?$|^-?\d\.\d+[eE]\d+$/
const INTEGER = /^[-+]?\d+$/
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/
const GROUPED_COMMA = /^[-+]?(?:\d{1,3}(?:[.\u00a0\u202f ]\d{3})+|\d+)(?:,\d+)?(?:[eE][-+]?\d+)?$/
const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n

/** Int32 for an int32-range integer, else Double. */
export function toNumber(n: number): Int32 | Double {
  return Number.isInteger(n) && n >= INT32_MIN && n <= INT32_MAX && !Object.is(n, -0) ? new Int32(n) : new Double(n)
}

/** Number text with a decimal point and without grouping, or null when it is no number. */
function normalNumber(s: string, o: TextValueOptions): string | null {
  const t = s.trim()
  if (o.decimalComma) return GROUPED_COMMA.test(t) ? t.replace(/[.\u00a0\u202f ]/g, '').replace(',', '.') : null
  return NUMERIC.test(t) ? t : null
}

/** Int32, Int64 or Double: the smallest that holds the text. */
function smallestNumber(t: string): Int32 | Long | Double {
  if (INTEGER.test(t)) {
    const big = BigInt(t.replace(/^\+/, ''))
    if ((big < INT32_MIN || big > INT32_MAX) && big >= INT64_MIN && big <= INT64_MAX) return Long.fromBigInt(big)
  }
  return toNumber(Number(t))
}

function need(s: string, o: TextValueOptions): string {
  const t = normalNumber(s, o)
  if (t === null) throw new CellError(`'${s}' is not a number`)
  return t
}

function whole(s: string, o: TextValueOptions, min: bigint, max: bigint, what: string): bigint {
  const t = need(s, o).replace(/\.0*$/, '')
  if (!INTEGER.test(t)) throw new CellError(`'${s}' is not a whole number`)
  const v = BigInt(t.replace(/^\+/, ''))
  if (v < min || v > max) throw new CellError(`'${s}' does not fit into ${what}`)
  return v
}

function parseDouble(s: string, o: TextValueOptions): Double {
  const t = s.trim()
  if (/^nan$/i.test(t)) return new Double(NaN)
  const inf = /^([-+]?)infinity$/i.exec(t)
  return new Double(inf ? (inf[1] === '-' ? -Infinity : Infinity) : Number(need(s, o)))
}

function parseBool(s: string): boolean {
  const t = s.trim().toLowerCase()
  if (t === 'true' || t === '1' || t === 'yes') return true
  if (t === 'false' || t === '0' || t === 'no') return false
  throw new CellError(`'${s}' is not a boolean`)
}

const DMY = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4}|\d{2})(?:\s*г\.?)?(?:[\sT,]+(.+))?$/
const YMD = /^(\d{4})[./-](\d{1,2})[./-](\d{1,2})(?:\s*г\.?)?(?:[\sT,]+(.+))?$/
const TIME = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,3})\d*)?)?\s*([AaPp]\.?[Mm]\.?)?(?:\s*(Z|[+-]\d{2}:?\d{2}))?$/

/** Date with the parts in the chosen order; null when the text has another form or no such day exists. */
function orderedDate(s: string, order: Exclude<DateOrder, 'iso'>, zone: 'utc' | 'local'): Date | null {
  const m = (order === 'ymd' ? YMD : DMY).exec(s.trim())
  if (!m) return null
  const [y, mo, d] = (order === 'dmy' ? [m[3], m[2], m[1]] : order === 'mdy' ? [m[3], m[1], m[2]] : [m[1], m[2], m[3]]).map(Number)
  // Two-digit years as in Excel: 00-29 → 2000s, 30-99 → 1900s.
  const year = order !== 'ymd' && m[3].length === 2 ? y + (y < 30 ? 2000 : 1900) : y
  if (d < 1 || d > daysInMonth(year, mo)) return null
  let [h, min, sec, ms] = [0, 0, 0, 0]
  let offset: number | null = null
  if (m[4] !== undefined) {
    const t = TIME.exec(m[4].trim())
    if (!t) return null
    ;[h, min, sec, ms] = [Number(t[1]), Number(t[2]), Number(t[3] ?? 0), Number((t[4] ?? '0').padEnd(3, '0'))]
    if (t[5]) {
      if (h < 1 || h > 12) return null
      h = (h % 12) + (/^p/i.test(t[5]) ? 12 : 0)
    }
    if (h > 23 || min > 59 || sec > 59) return null
    if (t[6]) offset = /^z$/i.test(t[6]) ? 0 : (t[6][0] === '-' ? -1 : 1) * (Number(t[6].slice(1, 3)) * 60 + Number(t[6].slice(-2)))
  }
  const utc = new Date(0)
  if (offset === null && zone === 'local') {
    utc.setFullYear(year, mo - 1, d)
    utc.setHours(h, min, sec, ms)
    return utc
  }
  utc.setUTCFullYear(year, mo - 1, d)
  utc.setUTCHours(h, min, sec, ms)
  return new Date(utc.getTime() - (offset ?? 0) * 60_000)
}

function isoDate(t: string, zone: TextValueOptions['zone']): Date | null {
  const m = ISO_DATE.exec(t)
  if (!m || Number(m[3]) < 1 || Number(m[3]) > daysInMonth(Number(m[1]), Number(m[2]))) return null
  const hasTime = t.length > 10
  const text = zone && !m[4] ? `${t.replace(' ', 'T')}${hasTime ? '' : 'T00:00'}${zone === 'utc' ? 'Z' : ''}` : t
  const d = new Date(text)
  return Number.isNaN(d.getTime()) ? null : d
}

function parseDate(s: string, o: TextValueOptions): Date {
  const t = s.trim()
  let d: Date | null
  if (o.dateOrder && o.dateOrder !== 'iso') d = orderedDate(t, o.dateOrder, o.zone ?? 'utc') ?? isoDate(t, o.zone ?? 'utc')
  else if (/^-?\d+$/.test(t)) d = new Date(Number(t))
  // `Date` would read these month first without a word. Tasks saved before the option keep that.
  else if (o.dateOrder === 'iso' && /^\d{1,2}[./ -]\d{1,2}[./ -]\d{2,4}\b/.test(t)) throw new CellError(`'${s}' can be read in two ways: choose the order of day and month`)
  else d = ISO_DATE.test(t) ? isoDate(t, o.zone) : new Date(t)
  if (!d || Number.isNaN(d.getTime())) throw new CellError(`'${s}' is not a date`)
  return d
}

export function parseObjectId(s: string): ObjectId {
  const t = s.trim()
  if (!/^[0-9a-fA-F]{24}$/.test(t)) throw new CellError(`'${s}' is not an ObjectId`)
  return new ObjectId(t)
}

function parseUuid(s: string): Binary {
  const t = s.trim()
  if (!/^\{?[0-9a-fA-F]{8}-?(?:[0-9a-fA-F]{4}-?){3}[0-9a-fA-F]{12}\}?$/.test(t)) throw new CellError(`'${s}' is not a UUID`)
  const hex = t.replace(/[{}-]/g, '')
  return new UUID(`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`).toBinary()
}

/** Could be an IP address, a version or a phone number: only the decimal comma shows that this is a grouped number. */
const GROUPED_ONLY = /^[^,]*[.\u00a0\u202f ][^,]*$/

/**
 * Auto-detected value of a text cell: number, boolean, date, JSON object / array, else the text. Text that would
 * change on the way (leading zeros, a plus sign, more digits than a number holds) stays text.
 */
export function autoValue(s: string, o: TextValueOptions = {}): unknown {
  const t = s.trim()
  const n = o.decimalComma && GROUPED_ONLY.test(t) ? null : normalNumber(t, o)
  if (n !== null && PLAIN_NUMBER.test(n)) {
    const v = smallestNumber(n)
    if (v._bsontype !== 'Double') return v
    const digits = n.replace(/[eE].*$/, '').replace(/[-.]/g, '').replace(/^0+/, '')
    if (Number.isFinite(v.valueOf()) && digits.length <= 17) return v
    return s
  }
  if (t === 'true') return true
  if (t === 'false') return false
  const d = o.dateOrder && o.dateOrder !== 'iso' ? (orderedDate(t, o.dateOrder, o.zone ?? 'utc') ?? isoDate(t, o.zone ?? 'utc')) : isoDate(t, o.zone)
  if (d) return d
  const j = o.json?.(t)
  return j === undefined ? s : j
}

/** Convert text to a typed value. Empty text omits the field (except for `string`). */
export function convertText(s: string, type: CsvColumnType, o: TextValueOptions = {}): unknown {
  if (type === 'skip') return OMIT
  if (s === '') return type === 'string' ? '' : OMIT
  switch (type) {
    case 'string':
      return s
    case 'number':
      return smallestNumber(need(s, o))
    case 'int32':
      return new Int32(Number(whole(s, o, BigInt(INT32_MIN), BigInt(INT32_MAX), 'Int32')))
    case 'long':
      return Long.fromBigInt(whole(s, o, INT64_MIN, INT64_MAX, 'Int64'))
    case 'double':
      return parseDouble(s, o)
    case 'decimal':
      try {
        return Decimal128.fromString(/^[-+]?(nan|inf(inity)?)$/i.test(s.trim()) ? s.trim() : need(s, o))
      } catch (e) {
        throw e instanceof CellError ? e : new CellError(`'${s}' does not fit into Decimal128`)
      }
    case 'bool':
      return parseBool(s)
    case 'date':
      return parseDate(s, o)
    case 'objectId':
      return parseObjectId(s)
    case 'uuid':
      return parseUuid(s)
    case 'json': {
      const v = o.json?.(s.trim())
      if (v === undefined) throw new CellError(`'${s.length > 60 ? `${s.slice(0, 60)}…` : s}' is not a JSON object or array`)
      return v
    }
    case 'auto':
      return autoValue(s, o)
  }
}
