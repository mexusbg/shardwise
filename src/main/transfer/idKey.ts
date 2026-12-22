import type { Decimal128, Double, Int32, Long } from 'bson'
import { bsonTypeTag, entriesOf, isDocValue } from '@shared/orderedDoc'
import { docIdText } from '../changes/recorder'

/*
 * One text per `_id` value the server takes for the same: 5, 5.0, NumberLong(5) and NumberDecimal("5.00") are equal,
 * also inside an embedded document, while two neighbouring 64-bit integers are not. Every number is compared exactly.
 */

/** digits × 10^exp without trailing zeros. */
function decimalKey(digits: bigint, exp: number): string {
  if (!digits) return 'n0'
  const text = digits.toString()
  const kept = text.replace(/0+$/, '')
  return `n${kept}E${exp + text.length - kept.length}`
}

const doubleBits = new DataView(new ArrayBuffer(8))

function doubleKey(n: number): string {
  if (!Number.isFinite(n)) return `n${n}`
  doubleBits.setFloat64(0, n)
  const bits = doubleBits.getBigUint64(0)
  const biased = Number((bits >> 52n) & 0x7ffn)
  const fraction = bits & 0xfffffffffffffn
  const mantissa = (biased ? fraction | (1n << 52n) : fraction) * (n < 0 ? -1n : 1n)
  const exp = (biased || 1) - 1075
  // m / 2^k = m × 5^k / 10^k
  return exp >= 0 ? decimalKey(mantissa << BigInt(exp), 0) : decimalKey(mantissa * 5n ** BigInt(-exp), exp)
}

function decimal128Key(s: string): string {
  const m = /^(-?)(\d*)\.?(\d*)(?:E([-+]?\d+))?$/i.exec(s)
  if (!m) return `n${s}`
  return decimalKey(BigInt(`${m[1]}${m[2]}${m[3]}`), Number(m[4] ?? 0) - m[3].length)
}

export function idKey(id: unknown): string {
  if (typeof id === 'string') return JSON.stringify(id)
  if (typeof id === 'number') return doubleKey(id)
  if (typeof id === 'bigint') return decimalKey(id, 0)
  if (Array.isArray(id)) return `[${id.map(idKey).join()}]`
  if (isDocValue(id)) return `{${[...entriesOf(id)].map(([k, v]) => `${JSON.stringify(k)}:${idKey(v)}`).join()}}`
  switch (bsonTypeTag(id)) {
    case 'Int32':
    case 'Double':
      return doubleKey((id as Int32 | Double).valueOf())
    case 'Long':
      return decimalKey((id as Long).toBigInt(), 0)
    case 'Decimal128':
      return decimal128Key((id as Decimal128).toString())
    case 'BSONSymbol':
      return JSON.stringify(String(id))
  }
  return docIdText(id)
}
