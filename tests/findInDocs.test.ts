import { describe, expect, it } from 'vitest'
import { Binary, Long, ObjectId } from 'bson'
import { findInDocs, matchPath, stepMatch } from '@shared/findInDocs'

const id = new ObjectId('650a0b0c0d0e0f1011121314')
const docs = [
  { _id: id, name: 'Ann Lee', tags: ['red', 'Green'], address: { city: 'Leeds' }, n: Long.fromString('9007199254740993') },
  { _id: 2, name: 'Bob', at: new Date('2026-01-02T03:04:05Z'), raw: new Binary(new Uint8Array(3)) }
]
const at = (text: string, o?: { matchCase?: boolean }): string[] => findInDocs(docs, text, o).map((m) => `${m.row}:${matchPath(m)}`)

describe('find in the shown results', () => {
  it('finds values at every level in reading order, ignoring case', () => {
    expect(at('LEE')).toEqual(['0:name', '0:address.city'])
    expect(at('green')).toEqual(['0:tags.1'])
    expect(at('Lee', { matchCase: true })).toEqual(['0:name', '0:address.city'])
    expect(at('lee', { matchCase: true })).toEqual([])
  })

  it('finds ids, large numbers and dates by their exact text', () => {
    expect(at('0e0f1011')).toEqual(['0:_id'])
    expect(at('740993')).toEqual(['0:n'])
    expect(at('2026-01-02T03')).toEqual(['1:at'])
  })

  it('does not match field names or nothing', () => {
    expect(at('address')).toEqual([])
    expect(at('')).toEqual([])
  })

  it('steps around the ends', () => {
    expect([stepMatch(2, 3, 1), stepMatch(0, 3, -1), stepMatch(0, 0, 1)]).toEqual([0, 2, 0])
  })
})
