import { describe, expect, it } from 'vitest'
import { idColumns } from '../src/shared/columnTypes'

const id = (n: number): string => n.toString(16).padStart(24, 'a')
const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e'

describe('idColumns', () => {
  it('finds columns that hold only ids', () => {
    const rows = [
      { _id: id(1), ref: { user: id(2) }, u: uuid, name: 'x', n: 5 },
      { _id: id(3), ref: { user: null }, u: uuid.toUpperCase(), name: 'y', n: 6 }
    ]
    expect(idColumns(['_id', 'ref.user', 'u', 'name', 'n'], rows)).toEqual({ _id: 'objectId', 'ref.user': 'objectId', u: 'uuid' })
  })
  it('leaves mixed, empty and missing columns alone', () => {
    const rows = [{ a: id(1), b: '', c: id(1) }, { a: 'none', b: '', c: 12 }]
    expect(idColumns(['a', 'b', 'c', 'd'], rows)).toEqual({})
  })
})
