import { describe, expect, it } from 'vitest'
import { Binary, BSONRegExp, BSONSymbol, Code, DBRef, Decimal128, Double, Int32, Long, MaxKey, MinKey, ObjectId, Timestamp } from 'bson'
import { toJSString } from 'mongodb-query-parser'
import { encodeIpc } from '@shared/ipcCodec'
import { parseShellValue, shellText } from '@shared/bsonValue'

const values: Record<string, unknown> = {
  text: "it's \"quoted\"\n\u2028",
  int: new Int32(-5),
  double: new Double(1.5),
  negZero: new Double(-0),
  nan: new Double(NaN),
  inf: new Double(-Infinity),
  long: Long.fromString('9223372036854775807'),
  decimal: Decimal128.fromString('1.50'),
  date: new Date(5),
  farDate: new Date(8.64e15),
  badDate: new Date(NaN),
  oid: new ObjectId('65a1b2c3d4e5f60718293a4b'),
  re: new BSONRegExp('a/b"c', 'is'),
  oddRe: new BSONRegExp('(?<bad', 'ix'),
  symbol: new BSONSymbol('s'),
  code: new Code('function () { return "x" }'),
  scoped: new Code('f', { a: new Int32(1) }),
  ref: new DBRef('users', new ObjectId('65a1b2c3d4e5f60718293a4b'), undefined, { x: new Int32(1) }),
  uuid: new Binary(Buffer.from('00112233445566778899aabbccddeeff', 'hex'), 4),
  legacy: new Binary(Buffer.from('00112233445566778899aabbccddeeff', 'hex'), 3),
  bin: new Binary(Buffer.from('abc'), 0),
  ts: new Timestamp({ t: 1, i: 2 }),
  min: new MinKey(),
  max: new MaxKey(),
  nul: null,
  list: [1, [], {}, [{ a: 'x' }]],
  'odd key': { class: 1, $gt: 2, 'a.b': 3 },
  fake: { _bsontype: 'ObjectID', id: 'x' }
}

describe('shell syntax', () => {
  for (const [k, v] of Object.entries(values))
    it(`${k} reads back exactly`, () => {
      for (const indent of [0, 2]) expect(encodeIpc(parseShellValue(shellText(v, indent)))).toBe(encodeIpc(v))
    })

  it('writes ordinary values as before', () => {
    const { text, int, double, long, decimal, date, oid, uuid, legacy, bin, ts, list } = values
    const v = { text, int, double, long, decimal, date, oid, uuid, legacy, bin, ts, list, 'odd key': { class: 1, $gt: 2 }, e: {}, r: new BSONRegExp('a', 'i') }
    for (const indent of [0, 2]) expect(shellText(v, indent)).toBe(toJSString(v, indent))
  })

  it('refuses what would be stored as something else', () => {
    for (const [t, message] of [
      ["{ a: Objectid('65a1b2c3d4e5f60718293a4b') }", /Not understood/],
      ['{ a: { b: undefined } }', /a\.b"/],
      ['NumberInt(3000000000)', /Int32 range/],
      ['NumberInt(1.5)', /whole number/],
      ['NumberLong(9007199254740993)', /digits are lost/],
      ["NumberLong('9223372036854775808')", /Int64 range/],
      ["Double('x')", /not a number/],
      ["UUID('123')", /not a UUID/],
      ['/a/g', /option 'g'/]
    ] as const)
      expect(() => parseShellValue(t), t).toThrow(message)
  })

  it('leaves names inside strings, comments and regular expressions alone', () => {
    const v = parseShellValue("{ a: 'NumberInt(5)', /* NumberInt('x' */ b: /['\"]NumberInt(5)/, c: \"UUID('q')\", d: NumberInt(5) // Double('\n}") as Record<string, unknown>
    expect(v.a).toBe('NumberInt(5)')
    expect((v.b as BSONRegExp).pattern).toBe('[\'"]NumberInt(5)')
    expect(v.c).toBe("UUID('q')")
    expect(v.d).toEqual(new Int32(5))
  })

  it('takes the helpers with and without new, and nested in calls', () => {
    expect(parseShellValue('new NumberLong("5")')).toEqual(Long.fromNumber(5))
    expect((parseShellValue('DBRef("a", NumberInt(5))') as DBRef).oid).toEqual(new Int32(5))
    expect((parseShellValue('UUID()') as Binary).sub_type).toBe(4)
  })
})
