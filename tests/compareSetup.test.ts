import { describe, expect, it } from 'vitest'
import { afterFilter, filterChanged, isTicked, NONE, NO_TICKS, retick, pickOf, tick, tickAll, tickedCount, totalTicked } from '@shared/compareSelection'
import { baseOf, chosenPairs, NEW_SETUP, optionsText, parseRename, setupProblem, splitPaths, suggestPairs } from '@shared/compareSetup'

describe('comparison form', () => {
  it('reads field lists', () => {
    expect(splitPaths(' a, b.c ,, a\n d ')).toEqual(['a', 'b.c', 'd'])
    expect(splitPaths('updatedAt __v')).toEqual(['updatedAt', '__v'])
    expect(splitPaths('first name, last name')).toEqual(['first name', 'last name'])
    expect(splitPaths('')).toEqual([])
  })

  it('reads different names', () => {
    expect(parseRename('email = mail, a.zip=a.postcode, x = x')).toEqual({ pairs: [{ source: 'email', target: 'mail' }, { source: 'a.zip', target: 'a.postcode' }] })
    expect(parseRename('email').error).toMatch(/source = target/)
    expect(parseRename('a = b = c').error).toBeDefined()
    expect(parseRename('a.x = b.x').error).toMatch(/different places/)
    expect(parseRename('_id = id').error).toMatch(/_id/)
    expect(parseRename('a = x, b = x').error).toMatch(/twice/)
  })

  it('builds a strict request by default', () => {
    expect(baseOf(NEW_SETUP)).toEqual({ key: '_id', fields: { mode: 'all', paths: [] }, ignore: [], sample: 0, options: {} })
    expect(baseOf({ ...NEW_SETUP, keys: '' }).key).toBe('_id')
    expect(optionsText({})).toEqual([])
    expect(optionsText(undefined)).toEqual(['any field order'])
  })

  it('builds a request with everything set', () => {
    expect(
      baseOf({ ...NEW_SETUP, keys: 'email, country', duplicates: 'byId', fieldMode: 'exclude', fieldPaths: 'big', ignore: '__v', rename: 'email = mail', sampleOn: true, sample: 50.7, numbers: true, toleranceOn: true, tolerance: '0.01', missingIsNull: true, ignoreArrayOrder: true, ignoreFieldOrder: true })
    ).toEqual({
      key: 'email',
      keys: ['email', 'country'],
      fields: { mode: 'exclude', paths: ['big'] },
      ignore: ['__v'],
      sample: 50,
      rename: [{ source: 'email', target: 'mail' }],
      options: { numbers: true, tolerance: 0.01, missingIsNull: true, ignoreArrayOrder: true, ignoreFieldOrder: true },
      duplicates: 'byId'
    })
  })

  it('says what is missing', () => {
    expect(setupProblem(NEW_SETUP)).toBeNull()
    expect(setupProblem({ ...NEW_SETUP, fieldMode: 'include' })).toMatch(/fields to compare/)
    expect(setupProblem({ ...NEW_SETUP, rename: 'a' })).toMatch(/source = target/)
    expect(setupProblem({ ...NEW_SETUP, toleranceOn: true, tolerance: 'x' })).toMatch(/tolerance/)
    expect(setupProblem({ ...NEW_SETUP, sampleOn: true, sample: NaN })).toMatch(/sample/)
  })

  it('pairs collections by name', () => {
    const list = suggestPairs(['b', 'a', 'c'], ['a', 'c', 'x'])
    expect(list).toEqual([{ source: 'a', target: 'a', on: true }, { source: 'b', target: '', on: false }, { source: 'c', target: 'c', on: true }])
    expect(chosenPairs(list).pairs).toEqual([{ source: 'a', target: 'a' }, { source: 'c', target: 'c' }])
    expect(chosenPairs(list.map((p) => ({ ...p, on: true }))).error).toMatch(/target for b/)
    expect(chosenPairs(list.map((p) => (p.source === 'c' ? { ...p, target: 'a' } : p))).error).toMatch(/chosen twice/)
    expect(chosenPairs([]).error).toMatch(/at least one/)
  })
})

describe('ticked documents', () => {
  it('ticks single entries', () => {
    const s = tick(tick(NONE, [3, 1, 2], true), [2], false)
    expect([isTicked(s, 1), isTicked(s, 2), tickedCount(s)]).toEqual([true, false, 2])
    expect(pickOf({ different: s, onlySource: NONE })).toEqual({ different: { indexes: [1, 3] } })
    expect(totalTicked({ different: s, onlyTarget: tick(NONE, [9], true) })).toBe(3)
  })

  it('ticks everything that matches, except some', () => {
    const s = tick(tick(tickAll({ field: 'a' }, 5000), [7, 4], false), [4], true)
    expect([isTicked(s, 4), isTicked(s, 7), tickedCount(s)]).toEqual([true, false, 4999])
    expect(pickOf({ different: s })).toEqual({ different: { filter: { field: 'a' }, except: [7] } })
    expect(afterFilter(s)).toBe(NONE)
    expect(tick(tickAll({}, 2), [0, 1], false)).toBe(NONE)
  })

  it('drops ticks only in the list whose filter changed, and remembers how many', () => {
    const some = tick(NONE, [1, 2], true)
    const start = retick(retick(NO_TICKS, 'different', tickAll({ field: 'price' }, 1200)), 'onlySource', some)
    // Another list is filtered: nothing happens to this one.
    expect(filterChanged(start, 'onlyTarget')).toBe(start)
    expect(filterChanged(start, 'onlySource')).toBe(start)
    const t = filterChanged(start, 'different')
    expect(t).toEqual({ ticked: { different: NONE, onlySource: some }, dropped: { different: 1200 } })
    // A second change has nothing more to drop; new ticks in that list end the matter.
    expect(filterChanged(t, 'different')).toBe(t)
    expect(retick(t, 'different', some).dropped).toEqual({})
    expect(retick(t, 'onlySource', NONE).dropped).toEqual({ different: 1200 })
  })
})
