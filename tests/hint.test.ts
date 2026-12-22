import { describe, expect, it } from 'vitest'
import { hintLabel, hintText, isBadHint, NATURAL, NATURAL_BACK, parseHint } from '@shared/hint'
import { shellCommand } from '@shared/pipeline'

describe('index hint', () => {
  it('reads an index name, index keys and the natural order', () => {
    expect(parseHint('  email_1 ')).toBe('email_1')
    expect(parseHint('{ b: 1, a: -1 }')).toEqual({ b: 1, a: -1 })
    expect(Object.keys(parseHint('{ b: 1, a: -1 }') as object)).toEqual(['b', 'a'])
    expect(parseHint(NATURAL)).toEqual({ $natural: 1 })
  })

  it('has no hint for empty text and says what is wrong with an unfinished one', () => {
    expect(parseHint('')).toBeNull()
    expect(parseHint('{ }')).toBeNull()
    expect(() => parseHint('{ a: ')).toThrow()
  })

  it('goes back to the same text', () => {
    for (const t of ['email_1', NATURAL, NATURAL_BACK]) expect(hintText(parseHint(t))).toBe(t)
    expect(hintText(null)).toBe('')
  })

  it('has a short label', () => {
    expect(hintLabel('email_1')).toBe('email_1')
    expect(hintLabel(NATURAL)).toBe('No index')
    expect(hintLabel(NATURAL_BACK)).toBe('No index, reversed')
    expect(hintLabel('{ a: ')).toBe('{ a:')
  })

  it("knows the server's answer to a missing index", () => {
    expect(isBadHint('error processing query: planner returned error :: caused by :: hint provided does not correspond to an existing index')).toBe(true)
    expect(isBadHint('operation exceeded time limit')).toBe(false)
  })

  it('is part of the shell code of a pipeline', () => {
    expect(shellCommand('orders', [], { hint: 'status_1' })).toContain("hint: 'status_1'")
  })
})
