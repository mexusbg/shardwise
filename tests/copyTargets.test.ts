import { describe, expect, it } from 'vitest'
import type { CopyConflict, CopyTargetInfo } from '@shared/copyApi'
import { collNameProblem, conflictProblem, dbNameProblem, documentsLost, freeName, impactOf, wholeNumber } from '@shared/copyTargets'
import type { PlannedCopy } from '@shared/copyTargets'

const row = (conflict: CopyConflict, o: Partial<PlannedCopy> = {}): PlannedCopy => ({ target: 'c', type: 'collection', count: 100, conflict, ...o })
const has = (o: Partial<CopyTargetInfo> = {}): Record<string, CopyTargetInfo> => ({ c: { type: 'collection', count: 1500, ...o } })
const text = (r: PlannedCopy, i: Partial<CopyTargetInfo> = {}): string | undefined => impactOf([r], has(i))[0]?.text

describe('what a copy does to existing collections', () => {
  it('counts the documents of the target, not of the source', () => {
    expect(text(row('drop'))).toBe(`${(1500).toLocaleString()} documents deleted with the collection`)
    expect(text(row('drop'), { count: 1, shardKey: '{ a: 1 }' })).toBe('1 document deleted with the collection; it is sharded again by { a: 1 }')
    expect(text(row('empty'), { count: -1 })).toBe('an unknown number of documents deleted; indexes and options stay')
    expect(text(row('replace'))).toBe(`up to 100 of ${(1500).toLocaleString()} documents overwritten`)
    expect(text(row('replace', { count: -1 }))).toMatch(/^documents with the same _id overwritten/)
    expect(text(row('replace'), { type: 'timeseries' })).toMatch(/every measurement is added again/)
    for (const c of ['merge', 'newIds', 'abort'] as const) expect(text(row(c))).toBeUndefined()
    expect(impactOf([row('drop', { target: 'new' })], has())).toEqual([])
    expect(impactOf([row('replace')], has(), false)).toEqual([])
  })

  it('knows that views hold no documents', () => {
    expect(text(row('replace', { type: 'view' }), { type: 'view', count: 0 })).toBe('the view is replaced')
    expect(text(row('empty', { type: 'view' }))).toBeUndefined()
    // Dropping a collection for a view does delete its documents.
    expect(text(row('drop', { type: 'view' }))).toMatch(/documents deleted/)
  })

  it('adds up what is lost', () => {
    const found = { a: { type: 'collection' as const, count: 5 }, b: { type: 'collection' as const, count: 7 }, c: { type: 'collection' as const, count: -1 } }
    expect(documentsLost(impactOf([row('drop', { target: 'a' }), row('empty', { target: 'b' }), row('replace')], found))).toBe(12)
    expect(documentsLost(impactOf([row('drop', { target: 'a' }), row('drop')], found))).toBeNull()
  })

  it('names policies that cannot work', () => {
    const view: CopyTargetInfo = { type: 'view', count: 0 }
    expect(conflictProblem(row('merge'), view)).toMatch(/is a view/)
    expect(conflictProblem(row('drop'), view)).toBeNull()
    expect(conflictProblem(row('merge', { type: 'view' }), view)).toBeNull()
    expect(conflictProblem(row('empty'), has().c, false)).toMatch(/Turn on "Documents"/)
    expect(conflictProblem(row('drop'), { ...has().c, shardKey: '?' })).toMatch(/shard key cannot be read/)
    expect(conflictProblem(row('merge'), undefined)).toBeNull()
  })
})

describe('names and numbers', () => {
  it('finds free names and keeps the two halves of a GridFS bucket together', () => {
    expect(freeName('a', new Set(['a']), false)).toBe('a_copy')
    expect(freeName('a', new Set(['a_copy']), true)).toBe('a_copy2')
    expect(freeName('fs.files', new Set(['fs_copy.chunks']), true)).toBe('fs_copy2.files')
  })
  it('checks what was typed', () => {
    expect(dbNameProblem('a.b')).toMatch(/invalid/)
    expect(dbNameProblem('shop')).toBeNull()
    expect(collNameProblem('system.x')).toMatch(/not a valid/)
    expect(collNameProblem('a.b')).toBeNull()
    expect(['', '0', '1.5', '9', '8'].map((t) => wholeNumber(t, 8))).toEqual([null, null, null, null, 8])
  })
})
