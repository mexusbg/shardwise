import { describe, expect, it } from 'vitest'
import { Double, Int32 } from 'bson'
import type { Doc } from '@shared/api'
import { mergeEdit } from '@shared/docMerge'

/** The result as text, so that the order of the fields counts; or the places that are not clear. */
const merge = (base: Doc, mine: Doc, theirs: Doc): string => {
  const r = mergeEdit(base, mine, theirs)
  return r.lost ? `lost: ${r.lost.join(', ')}` : JSON.stringify(r.doc)
}
const list = (base: unknown[], mine: unknown[], theirs: unknown[]): string => merge({ l: base }, { l: mine }, { l: theirs }).replace(/^\{"l":(.*)\}$/, '$1')

describe('my change on top of a document somebody else changed', () => {
  it('keeps the other changes when a field is changed, inserted, renamed or removed', () => {
    const base = { _id: 1, name: 'x', price: 1 }
    const theirs = { _id: 1, name: 'x', price: 99, paid: true }
    expect(merge(base, { _id: 1, name: 'y', price: 1 }, theirs)).toBe('{"_id":1,"name":"y","price":99,"paid":true}')
    expect(merge(base, { _id: 1, name: 'x', note: 'n', price: 1 }, theirs)).toBe('{"_id":1,"name":"x","note":"n","price":99,"paid":true}')
    expect(merge(base, { _id: 1, title: 'x', price: 1 }, theirs)).toBe('{"_id":1,"title":"x","price":99,"paid":true}')
    expect(merge(base, { _id: 1, price: 1 }, theirs)).toBe('{"_id":1,"price":99,"paid":true}')
    expect(merge(base, { _id: 1, name: 'y', price: 1 }, { _id: 1, name: 'x' })).toBe('{"_id":1,"name":"y"}')
  })
  it('works inside nested objects and follows the order that was changed', () => {
    expect(merge({ a: { b: 1, c: 1 } }, { a: { b: 2, c: 1 } }, { a: { b: 1, c: 2, d: 3 } })).toBe('{"a":{"b":2,"c":2,"d":3}}')
    expect(merge({ a: 1, b: 1, c: 1 }, { c: 1, a: 1, b: 1 }, { a: 1, b: 2, n: 0, c: 1 })).toBe('{"c":1,"a":1,"b":2,"n":0}')
    expect(merge({ a: 1, b: 1, c: 1 }, { a: 2, b: 1, c: 1 }, { c: 1, a: 1, b: 1 })).toBe('{"c":1,"a":2,"b":1}')
    expect(merge({ a: 1, b: 1, c: 1 }, { c: 1, a: 1, b: 1 }, { b: 1, a: 1, c: 1 })).toBe('lost: the whole document (order of the fields)')
  })
  it('names what would be lost and decides nothing', () => {
    expect(merge({ a: 1, b: 1 }, { a: 2, b: 2 }, { a: 3, b: 1 })).toBe('lost: a')
    expect(merge({ a: 1 }, {}, { a: 3 })).toBe('lost: a')
    expect(merge({ a: 1 }, { b: 1 }, { a: 3 })).toBe('lost: a')
    expect(merge({ a: 1 }, { a: 2 }, {})).toBe('lost: a')
    expect(merge({}, { a: 2 }, { a: 1 })).toBe('lost: a')
    expect(merge({ o: { a: 1, b: 1 } }, { o: { a: 2, b: 2 } }, { o: { a: 3, b: 4 } })).toBe('lost: o.a, o.b')
    expect(merge({ o: { a: 1 } }, { o: 5 }, { o: { a: 2 } })).toBe('lost: o')
  })
  it('takes the same change by both as one, and counts types', () => {
    expect(merge({ a: 1 }, { a: 2, n: 1 }, { a: 2 })).toBe('{"a":2,"n":1}')
    expect(merge({ a: 1 }, { a: 1, n: 1 }, { a: 1, n: 1 })).toBe('{"a":1,"n":1}')
    expect(merge({ a: new Int32(1) }, { a: new Int32(2) }, { a: new Double(1) })).toBe('lost: a')
  })
  it('keeps a field that is named like a built-in', () => {
    expect(merge({ a: 1 }, { a: 1, constructor: 5 }, { a: 2 })).toBe('{"a":2,"constructor":5}')
  })
})

describe('lists', () => {
  it('keeps what others pushed, whatever I did', () => {
    expect(list(['a', 'b'], ['b'], ['a', 'b', 'c'])).toBe('["b","c"]')
    expect(list(['a', 'b'], ['b', 'a'], ['a', 'b', 'c'])).toBe('["b","a","c"]')
    expect(list(['a', 'b'], ['a', 'x', 'b'], ['a', 'b', 'c'])).toBe('["a","x","b","c"]')
    expect(list(['a', 'a'], ['a'], ['a', 'a', 'c'])).toBe('["a","c"]')
    expect(list(['a'], ['a', 'x'], ['a', 'y'])).toBe('["a","y","x"]')
  })
  it('adds mine to a list others rearranged', () => {
    expect(list(['a', 'b'], ['a', 'b', 'x'], ['b', 'a'])).toBe('["b","a","x"]')
  })
  it('joins changes of different elements', () => {
    expect(list(['a', 'b', 'c'], ['A', 'b', 'c'], ['a', 'b', 'C'])).toBe('["A","b","C"]')
    expect(list(['a', 'b', 'c'], ['A', 'b', 'c'], ['a', 'c'])).toBe('["A","c"]')
    expect(list(['a', 'b', 'c'], ['b', 'c'], ['a', 'b'])).toBe('["b"]')
    expect(list(['a', 'b', 'c'], ['b', 'c'], ['a', 'b', 'C', 'd'])).toBe('["b","C","d"]')
  })
  it('joins changes inside one element only when it is the same one for sure', () => {
    const [b, m, t] = [{ id: 7, q: 1, p: 1 }, { id: 7, q: 2, p: 1 }, { id: 7, q: 1, p: 9 }]
    expect(list([b], [m], [t])).toBe('[{"id":7,"q":2,"p":9}]')
    const bare = ({ q, p }: { q: number; p: number }): object => ({ q, p })
    expect(list([bare(b)], [bare(m)], [bare(t)])).toBe('lost: l.0')
  })
  it('refuses what can be read in two ways', () => {
    // Taken off the front and pushed: position 0 is another element now.
    expect(list([{ id: 1, q: 5 }, { id: 2, q: 5 }], [{ id: 1, q: 9 }, { id: 2, q: 5 }], [{ id: 2, q: 5 }, { id: 3, q: 5 }])).toBe('lost: l.0')
    expect(list(['x', 'x', 'y'], ['X', 'x', 'y'], ['x', 'y', 'z'])).toBe('lost: l')
    expect(list(['a', 'b'], ['b', 'a'], ['a', 'B'])).toBe('lost: l')
    expect(list(['a', 'b'], ['b'], ['A', 'b'])).toBe('lost: l.0')
    expect(list(['a'], ['a', 'x'], ['a', 'x', 'y'])).toBe('lost: l')
    expect(list(['a', 'b'], ['a', 'm', 'b'], ['b', 'c'])).toBe('lost: l')
  })
})
