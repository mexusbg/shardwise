import { describe, expect, it } from 'vitest'
import { arrangeColumns, columnValue, isDefaultLayout, moveColumn, naturalColumns, parseLayouts, SCALAR_COL, togglePin, withLayoutOf } from '@shared/tableLayout'

describe('columns of the documents', () => {
  const docs = [
    { name: 'A', _id: 1, address: { city: 'X', geo: { lat: 1 } }, tags: ['a'] },
    { _id: 2, address: null, extra: {} }
  ]

  it('shows top level fields with _id first', () => {
    expect(naturalColumns(docs)).toEqual(['_id', 'name', 'address', 'tags', 'extra'])
  })

  it('shows nested fields as columns; arrays, empty objects and other values keep their own', () => {
    const cols = naturalColumns(docs, true)
    expect(cols).toEqual(['_id', 'name', 'address.city', 'address.geo.lat', 'tags', 'address', 'extra'])
    expect(columnValue(docs[0], 'address.geo.lat')).toEqual({ v: 1, missing: false })
    expect(columnValue(docs[1], 'address.city')).toEqual({ v: undefined, missing: true })
    expect(columnValue(docs[1], 'address')).toEqual({ v: null, missing: false })
  })

  it('never mixes a field named "a.b" with b inside a', () => {
    const odd = [{ 'a.b': 1, a: { b: 2 } }]
    expect(naturalColumns(odd, true)).toEqual(['a.b', 'a'])
    expect(columnValue(odd[0], 'a.b').v).toBe(1)
    expect(columnValue({ x: { 'p.q': 1 } }, 'x')).toEqual({ v: { 'p.q': 1 }, missing: false })
    expect(naturalColumns([{ x: { 'p.q': 1 } }], true)).toEqual(['x'])
  })

  it('has a column for plain values inside arrays', () => {
    expect(naturalColumns([1, { a: 2 }])).toEqual([SCALAR_COL, 'a'])
    expect(columnValue(1, SCALAR_COL)).toEqual({ v: 1, missing: false })
    expect(columnValue([{ a: 1 }], '0.a')).toEqual({ v: 1, missing: false })
  })
})

describe('arrangement', () => {
  const natural = ['_id', 'b', 'a', 'c']

  it('orders by name on request and by hand first', () => {
    expect(arrangeColumns(natural, '', { byName: true }).columns).toEqual(['_id', 'a', 'b', 'c'])
    expect(arrangeColumns(natural, '', { order: ['c', '_id'] }).columns).toEqual(['c', '_id', 'b', 'a'])
  })

  it('keeps new fields next to their neighbour', () => {
    const l = moveColumn({}, '', arrangeColumns(natural, '', {}), 'c', 1)
    expect(arrangeColumns(natural, '', l).columns).toEqual(['_id', 'c', 'b', 'a'])
    expect(arrangeColumns(['_id', 'b', 'new', 'a', 'c'], '', l).columns).toEqual(['_id', 'c', 'b', 'new', 'a'])
  })

  it('pins, hides and moves across the pinned edge', () => {
    let l = togglePin({}, 'a')
    let a = arrangeColumns(natural, '', l)
    expect(a).toMatchObject({ columns: ['a', '_id', 'b', 'c'], pinned: 1 })
    l = moveColumn(l, '', a, 'c', 0)
    a = arrangeColumns(natural, '', l)
    expect(a).toMatchObject({ columns: ['c', 'a', '_id', 'b'], pinned: 2 })
    l = moveColumn(l, '', a, 'c', 4)
    a = arrangeColumns(natural, '', l)
    expect(a).toMatchObject({ columns: ['a', '_id', 'b', 'c'], pinned: 1 })
    expect(arrangeColumns(natural, '', l, ['a', 'b'])).toMatchObject({ columns: ['_id', 'c'], pinned: 0 })
  })

  it('moves one step to the right', () => {
    const a = arrangeColumns(natural, '', {})
    expect(arrangeColumns(natural, '', moveColumn({}, '', a, 'b', 3)).columns).toEqual(['_id', 'a', 'b', 'c'])
  })

  it('leaves the arrangement of other levels alone', () => {
    const top = moveColumn({}, '', arrangeColumns(natural, '', {}), 'c', 0)
    const sub = arrangeColumns(['x', 'y'], 'b', top)
    const l = moveColumn(top, 'b', sub, 'y', 0)
    expect(arrangeColumns(['x', 'y'], 'b', l).columns).toEqual(['y', 'x'])
    expect(arrangeColumns(natural, '', l).columns).toEqual(['c', '_id', 'b', 'a'])
  })
})

describe('remembered layouts', () => {
  it('round trips and drops what is malformed', () => {
    const map = withLayoutOf({}, 'k', { flat: true, widths: { a: 120 }, order: ['a'] })
    expect(parseLayouts(JSON.stringify(map))).toEqual(map)
    expect(parseLayouts('{"k":{"order":[1,"a"],"widths":{"a":"x","b":9}},"z":5}')).toEqual({ k: { order: ['a'] } })
    expect(parseLayouts('nonsense')).toEqual({})
  })

  it('forgets a reset layout and the oldest ones', () => {
    expect(withLayoutOf({ k: { flat: true } }, 'k', {})).toEqual({})
    expect(isDefaultLayout({ flat: false, widths: {} })).toBe(true)
    let map = {}
    for (let i = 0; i < 5; i++) map = withLayoutOf(map, `k${i}`, { flat: true }, 3)
    expect(Object.keys(map)).toEqual(['k2', 'k3', 'k4'])
  })
})
