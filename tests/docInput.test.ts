import { describe, expect, it } from 'vitest'
import { bsonTypeOf } from '@shared/bsonValue'
import { fromBase64, fromHex, toBase64, toHex } from '@shared/binaryText'
import { readDocuments, repeatedField } from '@shared/docInput'

describe('documents typed or pasted', () => {
  it('Extended JSON becomes real types', () => {
    const r = readDocuments('[{"_id":{"$oid":"5f0000000000000000000001"},"n":{"$numberLong":"5"},"d":{"$date":"2026-01-01T00:00:00Z"},"x":1.5}]')
    expect(r.extendedJson).toBe(true)
    expect(Object.values(r.docs[0]).map(bsonTypeOf)).toEqual(['objectId', 'long', 'date', 'double'])
  })

  it('plain JSON and shell syntax stay as they are', () => {
    expect(readDocuments('{"a": {"$gt": 1}}').extendedJson).toBe(false)
    const r = readDocuments("{ a: ObjectId('5f0000000000000000000001'), b: [1, 2] }")
    expect([r.extendedJson, bsonTypeOf(r.docs[0].a)]).toEqual([false, 'objectId'])
    expect(readDocuments('').docs).toEqual([{}])
    for (const bad of ['5', '[]', '[1]', '"x"']) expect(() => readDocuments(bad), bad).toThrow()
  })

  it('a field written twice is an error', () => {
    expect(repeatedField('{ a: 1, "a": 2 }')).toBe('a')
    expect(repeatedField('{ a: { b: 1, c: [ { b: 2, b: 3 } ] } }')).toBe('b')
    expect(repeatedField('{ поле: 1, поле: 2 }')).toBe('поле')
    for (const ok of ['{ a: 1, b: { a: 2 } }', '{ a: "a: 1, a: 2", b: /a:,a:/ }', '{ a: ObjectId("x"), b: "\\"a:" }', '[{ a: 1 }, { a: 1 }]', '{ a: 1, // a: 2\n b: 2 }', '{ d: Timestamp({ t: 1, i: 1 }), t: 1 }'])
      expect(repeatedField(ok), ok).toBeNull()
    expect(() => readDocuments('{ a: 1, a: 2 }')).toThrow(/"a" is written twice/)
  })
})

describe('bytes as text', () => {
  it('hex and base64 both ways', () => {
    const b = Uint8Array.from({ length: 70_000 }, (_, i) => i % 256)
    expect(fromHex(toHex(b))).toEqual(b)
    expect(fromBase64(toBase64(b))).toEqual(b)
    expect(fromHex('0x01 fF\n00')).toEqual(Uint8Array.from([1, 255, 0]))
    expect(fromBase64('-_8=')).toEqual(Uint8Array.from([251, 255]))
    expect([fromHex('123'), fromHex('zz'), fromBase64('a'), fromBase64('a*b=')]).toEqual([null, null, null, null])
    expect([fromHex(''), fromBase64('')]).toEqual([new Uint8Array(0), new Uint8Array(0)])
  })
})
