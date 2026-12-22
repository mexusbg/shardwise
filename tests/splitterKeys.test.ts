import { describe, expect, it } from 'vitest'
import { splitterKey } from '@shared/splitterKeys'

const cols = { value: 300, min: 180, max: 600, step: 20, between: 'columns' as const }

describe('splitter keys', () => {
  it('moves with the arrows of its direction, stops at the limits', () => {
    expect(splitterKey('ArrowRight', cols)).toBe(320)
    expect(splitterKey('ArrowLeft', { ...cols, value: 190 })).toBe(180)
    expect(splitterKey('ArrowUp', cols)).toBeNull()
    expect(splitterKey('ArrowDown', { ...cols, between: 'rows' })).toBe(320)
    expect(splitterKey('PageDown', cols)).toBe(400)
    expect(splitterKey('Home', cols)).toBe(180)
    expect(splitterKey('End', cols)).toBe(600)
    expect(splitterKey('a', cols)).toBeNull()
  })

  it('a splitter before its panel grows the panel when moved back', () => {
    expect(splitterKey('ArrowLeft', { ...cols, after: true })).toBe(320)
    expect(splitterKey('Home', { ...cols, after: true })).toBe(600)
  })
})
