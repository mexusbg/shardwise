import { Binary } from 'bson'

/**
 * UUIDs as text. Subtype 4 has one byte order. Older drivers wrote subtype 3, each with its own order, and nothing
 * in the data says which one: the user chooses it per connection.
 */
export type UuidOrder = 'stored' | 'java' | 'csharp' | 'python'

export const UUID_ORDERS: { value: UuidOrder; label: string }[] = [
  { value: 'stored', label: 'As stored' },
  { value: 'java', label: 'Java (old driver)' },
  { value: 'csharp', label: 'C# / .NET (old driver)' },
  { value: 'python', label: 'Python (old driver)' }
]

/** Shell constructors of the legacy orders, as in mongosh. */
export const LEGACY_UUID_CALLS: Record<Exclude<UuidOrder, 'stored'>, string> = {
  java: 'LegacyJavaUUID',
  csharp: 'LegacyCSharpUUID',
  python: 'LegacyPythonUUID'
}

const LEGACY = Binary.SUBTYPE_UUID_OLD

/** Swaps between the stored bytes and the order they are read in; applying it twice gives the same bytes. */
function reorder(b: Uint8Array, order: UuidOrder): Uint8Array {
  const part = (from: number, to: number, reverse = true): number[] => {
    const x = Array.from(b.subarray(from, to))
    return reverse ? x.reverse() : x
  }
  if (order === 'java') return Uint8Array.from([...part(0, 8), ...part(8, 16)])
  if (order === 'csharp') return Uint8Array.from([...part(0, 4), ...part(4, 6), ...part(6, 8), ...part(8, 16, false)])
  return b
}

export const isLegacyUuid = (v: unknown): v is Binary => (v as Binary)?._bsontype === 'Binary' && (v as Binary).sub_type === LEGACY && (v as Binary).length() === 16
export const isUuid = (v: unknown): v is Binary => (v as Binary)?._bsontype === 'Binary' && (v as Binary).length() === 16 && ((v as Binary).sub_type === Binary.SUBTYPE_UUID || (v as Binary).sub_type === LEGACY)

const dashed = (b: Uint8Array): string => {
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

/** The bytes a Binary really holds (its buffer may be larger). */
export const binaryBytes = (b: Binary): Uint8Array => b.buffer.subarray(0, b.position)

/** Text of a UUID; `order` only matters for legacy ones. */
export const uuidString = (b: Binary, order: UuidOrder = 'stored'): string => dashed(b.sub_type === LEGACY ? reorder(binaryBytes(b), order) : binaryBytes(b))

/** Bytes of a UUID written as 32 hex digits, with or without dashes and braces. */
export function uuidBytes(text: string): Uint8Array | null {
  const hex = text.trim().replace(/^\{(.*)\}$/, '$1')
  if (!/^([0-9a-f]{32}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(hex)) return null
  return Uint8Array.from(hex.replace(/-/g, '').match(/../g)!, (h) => parseInt(h, 16))
}

export const newUuid = (bytes: Uint8Array): Binary => new Binary(bytes, Binary.SUBTYPE_UUID)
export const legacyUuid = (bytes: Uint8Array, order: UuidOrder): Binary => new Binary(reorder(bytes, order), LEGACY)

export function randomUuid(): Binary {
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  return newUuid(b)
}

/** `LegacyJavaUUID('…')`; null when the value is no legacy UUID or the order is not known. */
export function legacyUuidCall(v: unknown, order: UuidOrder): string | null {
  return order !== 'stored' && isLegacyUuid(v) ? `${LEGACY_UUID_CALLS[order]}('${uuidString(v, order)}')` : null
}
