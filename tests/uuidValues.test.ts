import { beforeAll, describe, expect, it } from 'vitest'
import { Binary, bsonTypeOf, cellText, Code, convertValue, Double, editText, Long, parseLike, parseShellValue, parseTyped, shellText, Timestamp } from '@shared/bsonValue'
import type { EditableType } from '@shared/bsonValue'
import { legacyUuid, uuidBytes, uuidString } from '@shared/uuid'

const TEXT = '00112233-4455-6677-8899-aabbccddeeff'

// The renderer is not part of this folder's type check, so it is loaded by path and typed here.
let parseQueryParts: (query: string, projection: string, sort: string) => { filter: unknown }
let formatQuery: (v: unknown) => string
beforeAll(async () => {
  const path = '../src/renderer/src/lib/queryText.ts'
  ;({ parseQueryParts, formatQuery } = (await import(/* @vite-ignore */ path)) as { parseQueryParts: typeof parseQueryParts; formatQuery: typeof formatQuery })
})
const hex = (b: Binary): string => b.toString('hex')

describe('UUIDs', () => {
  it('legacy byte orders', () => {
    // The orders the old Java, C# and Python drivers wrote.
    expect(hex(legacyUuid(uuidBytes(TEXT)!, 'java'))).toBe('7766554433221100ffeeddccbbaa9988')
    expect(hex(legacyUuid(uuidBytes(TEXT)!, 'csharp'))).toBe('33221100554477668899aabbccddeeff')
    expect(hex(legacyUuid(uuidBytes(TEXT)!, 'python'))).toBe('00112233445566778899aabbccddeeff')
    for (const o of ['java', 'csharp', 'python', 'stored'] as const) expect(uuidString(legacyUuid(uuidBytes(TEXT)!, o), o)).toBe(TEXT)
  })

  it('are shown as text, legacy ones in the chosen order', () => {
    const v = parseShellValue(`UUID('${TEXT}')`)
    expect([bsonTypeOf(v), cellText(v), cellText(v, 'java')]).toEqual(['uuid', TEXT, TEXT])
    const old = legacyUuid(uuidBytes(TEXT)!, 'java')
    expect([bsonTypeOf(old), cellText(old, 'java'), cellText(old)]).toEqual(['uuid', TEXT, '77665544-3322-1100-ffee-ddccbbaa9988'])
    // Not 16 bytes: no UUID, and no error either.
    expect(bsonTypeOf(new Binary(new Uint8Array(3), 4))).toBe('binary')
    expect(cellText(new Binary(new Uint8Array(3), 4))).toBe('Binary(4) 3 bytes')
  })

  it('shell text reads back as the same bytes and subtype', () => {
    const old = legacyUuid(uuidBytes(TEXT)!, 'csharp')
    for (const o of ['java', 'csharp', 'python', 'stored'] as const) {
      const b = parseShellValue(shellText(old, 0, o)) as Binary
      expect([hex(b), b.sub_type]).toEqual([hex(old), 3])
    }
    expect(shellText({ a: old }, 0, 'csharp')).toBe(`{a:LegacyCSharpUUID('${TEXT}')}`)
    expect(() => parseShellValue("LegacyJavaUUID('12')")).toThrow(/not a UUID/)
    expect(hex(parseShellValue(`CSUUID("${TEXT}")`) as Binary)).toBe(hex(old))
  })

  it('can be typed in filters', () => {
    const f = parseQueryParts(`{ a: UUID('${TEXT}'), b: { $in: [LegacyJavaUUID('${TEXT}')] } }`, '', '').filter as { a: Binary; b: { $in: Binary[] } }
    expect([f.a.sub_type, f.b.$in[0].sub_type]).toEqual([4, 3])
    expect((parseQueryParts(formatQuery(f), '', '').filter as typeof f).b.$in[0].toString('hex')).toBe(hex(f.b.$in[0]))
  })

  it('editing a legacy UUID keeps it a legacy one', () => {
    const old = legacyUuid(uuidBytes(TEXT)!, 'java')
    const next = parseLike(TEXT.replace('00112233', 'ffffffff'), 'uuid', old, 'java') as Binary
    expect([next.sub_type, uuidString(next, 'java')]).toEqual([3, 'ffffffff-4455-6677-8899-aabbccddeeff'])
    expect((parseLike(TEXT, 'uuid', 'text') as Binary).sub_type).toBe(4)
  })
})

describe('a misspelt value in a filter', () => {
  it('is an error, not a query for everything', () => {
    expect(() => parseQueryParts("{ _id: Objectid('5f0000000000000000000000') }", '', '')).toThrow(/names of functions/)
    expect(() => parseQueryParts('{ a: undefined }', '', '')).toThrow(/"a"/)
    expect(() => parseQueryParts('{}', '{ a: foo }', '')).toThrow()
  })
})

describe('typed editors', () => {
  const back = (v: unknown, type: EditableType): unknown => parseLike(editText(v), type, v)

  it('values survive opening and saving', () => {
    const bin = new Binary(Uint8Array.from([1, 2, 255]), 0x80)
    expect(back(bin, 'binary')).toEqual(bin)
    expect(back(new Timestamp({ t: 4294967295, i: 7 }), 'timestamp')).toEqual(new Timestamp({ t: 4294967295, i: 7 }))
    expect(back(new Code('return x', { x: 1 }), 'code')).toEqual(new Code('return x', { x: 1 }))
    expect(Object.is((back(new Double(-0), 'double') as Double).valueOf(), -0)).toBe(true)
    expect(back(Long.fromString('9223372036854775807'), 'long')).toEqual(Long.fromString('9223372036854775807'))
  })

  it('refuse what the type cannot hold', () => {
    const bad: [string, EditableType][] = [
      ['9223372036854775808', 'long'],
      ['2147483648', 'int'],
      ['1.5', 'int'],
      ['abc', 'double'],
      ['/a/gz', 'regex'],
      ['/a/ii', 'regex'],
      ['4294967296, 1', 'timestamp'],
      ['123', 'uuid'],
      ['hello', 'binary']
    ]
    for (const [text, type] of bad) expect(() => parseTyped(text, type), `${type} ${text}`).toThrow()
    expect(parseTyped('1700000000, 2', 'timestamp')).toEqual(new Timestamp({ t: 1700000000, i: 2 }))
  })

  it('convert between related types', () => {
    const d = new Date('2026-01-02T03:04:05Z')
    expect(convertValue(convertValue(d, 'timestamp'), 'date')).toEqual(d)
    expect((convertValue(parseShellValue(`UUID('${TEXT}')`), 'binary') as Binary).sub_type).toBe(0)
  })
})
