import { describe, expect, it } from 'vitest'
import { syncDeletesData } from '@shared/compareApi'
import type { ComparePairRow, CompareSummary, SyncOptions, SyncPlan } from '@shared/compareApi'
import { hasFindings, pairState } from '@shared/compareSetup'
import { confirmedOf, otherCounts, otherSync, planFor } from '@shared/compareSync'
import { withWork, workOfConnection, workOfTabs } from '@shared/tabWork'

const o: SyncOptions = { direction: 'sourceToTarget', insertMissing: true, deleteExtra: false, overwrite: 'set' }
const plan: SyncPlan = { from: { connId: 'a', db: 'x', coll: 'c' }, into: { connId: 'b', db: 'y', coll: 'c' }, fromEmpty: false, inserts: 2, updates: 1, deletes: 0, leftAlone: 0, sample: [] }

describe('confirmed syncs', () => {
  it('belong to one request', () => {
    const c = confirmedOf(o, plan)
    expect(otherSync(o, plan.from, plan.into, c)).toBe(false)
    expect(otherSync({ ...o, deleteExtra: true }, plan.from, plan.into, c)).toBe(true)
    expect(otherSync({ ...o, direction: 'targetToSource' }, plan.into, plan.from, c)).toBe(true)
    expect(otherSync(o, plan.from, { ...plan.into, connId: 'z' }, c)).toBe(true)
    expect(otherCounts(plan, c)).toBeNull()
    expect(otherCounts({ ...plan, deletes: 1200 }, c)).toBe('It would delete 1,200 documents, 0 were confirmed')
  })

  it('never use a plan that arrived for other options', () => {
    // The plan of a dry run comes back after the direction was changed.
    const held = { request: { ...o, compareJobId: 'j' }, plans: [plan] }
    expect(planFor(held, { ...o, compareJobId: 'j' })).toBe(held)
    expect(planFor(held, { ...o, direction: 'targetToSource' as const, compareJobId: 'j' })).toBeNull()
    expect(planFor(null, { ...o, compareJobId: 'j' })).toBeNull()
  })

  it('say whether they delete', () => {
    expect(syncDeletesData({ sync: { deleteExtra: true } })).toBe(true)
    expect(syncDeletesData({ sync: { deleteExtra: true }, dryRun: true })).toBe(false)
    expect(syncDeletesData({ sync: { deleteExtra: false } })).toBe(false)
  })
})

describe('jobs of tabs', () => {
  it('are asked about while they run, by tab and by either connection', () => {
    const first = withWork([], { tabId: 't1', jobId: 'j1', connIds: ['a', 'b'] }, {})
    const work = withWork(first, { tabId: 't2', jobId: 'j2', connIds: ['a', 'c'] }, { j1: { state: 'running' } })
    const jobs = { j1: { state: 'running' as const }, j2: { state: 'running' as const } }
    expect(workOfTabs(work, jobs, ['t1']).map((w) => w.jobId)).toEqual(['j1'])
    expect(workOfConnection(work, jobs, 'a').map((w) => w.jobId)).toEqual(['j1', 'j2'])
    expect(workOfConnection(work, jobs, 'c').map((w) => w.jobId)).toEqual(['j2'])
    expect(workOfTabs(work, { ...jobs, j1: { state: 'done' } }, ['t1'])).toEqual([])
    expect(withWork(work, { tabId: 't3', jobId: 'j3', connIds: [] }, { j2: { state: 'cancelled' } }).map((w) => w.jobId)).toEqual(['j3'])
  })
})

describe('state of a pair', () => {
  const counts = { different: 0, onlySource: 0, onlyTarget: 0, unpaired: 0, stale: false } as CompareSummary
  const row = (p: Partial<ComparePairRow>): string => pairState({ source: 'c', target: 'c', state: 'done', counts, indexes: 0, options: 0, ...p })
  it('says "Equal" only when everything is', () => {
    expect(row({})).toBe('Equal')
    expect(row({ indexes: 1 })).toBe('Documents equal')
    expect(row({ options: 2 })).toBe('Documents equal')
    expect(row({ note: 'The indexes could not be read' })).toBe('Documents equal. The indexes could not be read')
    expect(row({ counts: { ...counts, different: 1 }, indexes: 1 })).toBe('')
    expect(row({ counts: { ...counts, stale: true } })).toBe('Synced or edited since')
  })
  it('does not call documents equal of which nothing was compared', () => {
    const none = { ...counts, notCompared: 3, notFound: ['prise'] }
    expect(row({ counts: none })).toBe('Nothing compared. Not found in any document: prise')
    expect(row({ counts: { ...counts, notFound: ['prise'] } })).toBe('Documents equal. Not found in any document: prise')
    expect(row({ counts: { ...counts, different: 1, notFound: ['prise'] } })).toBe('Not found in any document: prise')
    expect(hasFindings({ source: 'c', target: 'c', state: 'done', counts: none })).toBe(true)
    expect(hasFindings({ source: 'c', target: 'c', state: 'done', counts })).toBe(false)
  })
  it('separates the state from its explanation', () => {
    expect(row({ state: 'skipped', counts: undefined, note: 'Views are not compared here; compare them one by one' })).toBe('Not compared. Views are not compared here; compare them one by one')
    expect(row({ state: 'error', error: 'no rights' })).toBe('Failed: no rights')
    expect(row({ state: 'source', counts: undefined, documents: 1 })).toBe('Only in source, about 1 document. Use Copy to bring it over')
  })
})
