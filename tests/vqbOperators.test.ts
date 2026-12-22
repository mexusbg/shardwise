import { describe, expect, it } from 'vitest'
import { Binary, Code, ObjectId, Timestamp } from 'bson'
import { sameValue } from '@shared/docEdit'
import { filterToGroup, groupToFilter } from '@shared/vqb/filter'
import { changeRuleOp, ruleFromField, withKnownType } from '@shared/vqb/tree'
import { newGroup, newRule } from '@shared/vqb/types'
import type { Rule } from '@shared/vqb/types'
import { newUuid, uuidBytes } from '@shared/uuid'

const rule = (p: Partial<Rule>): Rule => ({ ...newRule('f'), ...p })
const filterOf = (p: Partial<Rule>): unknown => groupToFilter({ ...newGroup('and'), children: [rule(p)] })
const back = (f: unknown): unknown => {
  const g = filterToGroup(f)
  return g && groupToFilter(g)
}

describe('size, remainder and places', () => {
  it('writes the conditions', () => {
    expect(filterOf({ op: 'size', value: '3' })).toEqual({ f: { $size: 3 } })
    expect(filterOf({ op: 'mod', value: '4', value2: '1' })).toEqual({ f: { $mod: [4, 1] } })
    expect(filterOf({ op: 'mod', value: '4' })).toEqual({ f: { $mod: [4, 0] } })
    expect(filterOf({ op: 'near', value: '23.32, 42.7', value2: '500' })).toEqual({ f: { $near: { $geometry: { type: 'Point', coordinates: [23.32, 42.7] }, $maxDistance: 500 } } })
    expect(filterOf({ op: 'withinCircle', value: '[23.32 42.7]', value2: '6378100' })).toEqual({ f: { $geoWithin: { $centerSphere: [[23.32, 42.7], 1] } } })
    expect(filterOf({ op: 'intersects', value: "{ type: 'Point', coordinates: [1, 2] }" })).toEqual({ f: { $geoIntersects: { $geometry: { type: 'Point', coordinates: [1, 2] } } } })
  })

  it('explains what is wrong', () => {
    expect(() => filterOf({ op: 'size', value: '1.5' })).toThrow('whole number')
    expect(() => filterOf({ op: 'mod', value: '0' })).toThrow('cannot be 0')
    expect(() => filterOf({ op: 'near', value: '42' })).toThrow('longitude')
    expect(() => filterOf({ op: 'near', value: '42.7, 123' })).toThrow('latitude')
    expect(() => filterOf({ op: 'withinCircle', value: '1, 2' })).toThrow('metres')
    expect(() => filterOf({ op: 'withinShape', value: '{ a: 1 }' })).toThrow('GeoJSON')
  })

  it('reads them back from the query text without a change', () => {
    for (const f of [
      { f: { $size: 0 } },
      { f: { $mod: [10, 3] } },
      { f: { $near: { $geometry: { type: 'Point', coordinates: [1.5, -2] } } } },
      { f: { $geoWithin: { $centerSphere: [[1, 2], 1234.5 / 6378100] } } },
      { f: { $geoWithin: { $geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] } } } }
    ])
      expect(back(f)).toEqual(f)
  })

  it('leaves what it cannot show to the text', () => {
    expect(filterToGroup({ f: { $near: [1, 2] } })).toBeNull()
    expect(filterToGroup({ f: { $near: { $geometry: { type: 'Point', coordinates: [1, 2] }, $minDistance: 5 } } })).toBeNull()
    expect(filterToGroup({ f: { $geoWithin: { $box: [[0, 0], [1, 1]] } } })).toBeNull()
    expect(filterToGroup({ f: { $size: 'x' } })).toBeNull()
  })

  it('starts empty when the kind of value changes', () => {
    const r = changeRuleOp(rule({ op: 'range_gt_lt', valueType: 'int', value: '1', value2: '2' }), 'mod')
    expect(r).toMatchObject({ op: 'mod', value: '', value2: '' })
    expect(withKnownType({ ...r, field: 'n' }, [{ n: 'text' }]).valueType).toBe('int')
  })
})

describe('values that a plain text would change', () => {
  const legacy = new Binary(new Uint8Array(16).fill(7), 3)
  const uuid = newUuid(uuidBytes('00112233-4455-6677-8899-aabbccddeeff')!)

  it('keeps the subtype of old UUIDs', () => {
    for (const v of [legacy, uuid, new Timestamp({ t: 5, i: 6 }), new Binary(new Uint8Array([1, 2]), 0x80)]) {
      expect(sameValue(back({ f: v }), { f: v })).toBe(true)
      const r = ruleFromField('f', v, true, [])
      expect(sameValue(groupToFilter({ ...newGroup('and'), children: [r] }), { f: v })).toBe(true)
    }
  })

  it('shows lists of new UUIDs and ids, and leaves lists of old ones to the text', () => {
    const f = { f: { $in: [uuid, uuid] } }
    expect(sameValue(back(f), f)).toBe(true)
    const ids = { f: { $in: [new ObjectId('650a0b0c0d0e0f1011121314')] } }
    expect(sameValue(back(ids), ids)).toBe(true)
    expect(filterToGroup({ f: { $in: [legacy] } })).toBeNull()
  })

  it('leaves code with a scope to the text', () => {
    expect(filterToGroup({ f: new Code('x', { a: 1 }) })).toBeNull()
    expect(ruleFromField('f', new Code('x', { a: 1 }), true, []).op).toBe('exists')
  })
})
