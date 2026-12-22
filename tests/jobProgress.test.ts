import { describe, expect, it } from 'vitest'
import type { JobProgress } from '@shared/api'
import { announcement, elapsedMs, jobOutcome, jobPercent, jobText, remainingMs, remainingText, summary, timeText, trackJob } from '../src/renderer/src/lib/jobProgress'

const job = (o: Partial<JobProgress> = {}): JobProgress => ({ jobId: 'j', title: 'Copy a', done: 0, state: 'running', ...o })

describe('job panel texts', () => {
  it('a finished job with problems is not a success, and names the first reason', () => {
    const j = job({ state: 'done', problems: 3, problem: 'b.c not created: too long', message: '5 documents copied, 3 failed' })
    expect(jobOutcome(j)).toBe('problems')
    expect(jobText(j)).toBe('b.c not created: too long (and 2 more)')
    expect(jobText({ ...j, problem: undefined })).toBe('Finished with 3 problems. 5 documents copied, 3 failed')
    expect(jobText({ ...j, problem: undefined, problems: 1 })).toMatch(/^Finished with 1 problem\./)
    expect(jobText(job({ state: 'error', error: 'no rights', message: 'no rights' }))).toBe('Failed: no rights')
    expect(jobText(job({ state: 'cancelled', message: 'Cancelled' }))).toBe('Cancelled')
  })

  it('keeps 100 percent for the end', () => {
    expect(jobPercent(job())).toBeNull()
    expect(jobPercent(job({ done: 1000, total: 1000 }))).toBe(99)
    expect(jobPercent(job({ done: 1200, total: 1000 }))).toBe(99)
    expect(jobPercent(job({ done: 500, total: 1000, state: 'cancelled' }))).toBe(50)
    expect(jobPercent(job({ state: 'done' }))).toBe(100)
  })

  it('estimates the time left from the speed since documents began to move', () => {
    let t = trackJob(undefined, job({ startedAt: 1000 }), 5000)
    expect(t).toEqual({ startedAt: 1000 })
    // 30 s of preparation are not part of the speed.
    t = trackJob(t, job({ done: 100, total: 1100 }), 31_000)
    expect(remainingMs(job({ done: 200, total: 1100 }), t, 32_000)).toBeNull()
    expect(remainingMs(job({ done: 600, total: 1100 }), t, 36_000)).toBe(5000)
    expect(remainingMs(job({ done: 1100, total: 1100 }), t, 41_000)).toBeNull()
    expect(remainingMs(job({ done: 600 }), t, 36_000)).toBeNull()
    expect(elapsedMs(job(), t, 36_000)).toBe(35_000)
    expect(elapsedMs(job({ state: 'done', endedAt: 20_000 }), t, 36_000)).toBe(19_000)
    // Jobs that do not say when they started count from when they were first seen.
    expect(trackJob(undefined, job(), 7000).startedAt).toBe(7000)
  })

  it('writes times', () => {
    expect([900, 59_999, 125_000, 3_840_000].map(timeText)).toEqual(['0 s', '59 s', '2 min 05 s', '1 h 04 min'])
    expect([4000, 31_000, 54_000, 56_000, 9 * 60_000, 70 * 60_000, 121 * 60_000].map(remainingText)).toEqual([
      'a few seconds left',
      'about 40 s left',
      'about 60 s left',
      'about 1 min left',
      'about 9 min left',
      'about 1 h 10 min left',
      'about 2 h left'
    ])
  })

  it('announces the start, each quarter and the end once', () => {
    const at = (done: number): JobProgress => job({ done, total: 100 })
    expect(announcement(undefined, at(0))).toBe('Copy a: started')
    expect(announcement(at(10), at(24))).toBeNull()
    expect(announcement(at(24), at(51))).toBe('Copy a: 50 percent')
    const end = job({ state: 'done', message: '9 documents copied' })
    expect(announcement(at(90), end)).toBe('Copy a: finished. 9 documents copied')
    expect(announcement(end, end)).toBeNull()
    expect(announcement(at(90), { ...end, problems: 1, problem: 'x' })).toBe('Copy a: finished with problems. x')
  })

  it('sums up what is going on, the worst first in colour', () => {
    expect(summary([job({ done: 5, total: 10 })])).toEqual({ text: '1 running, 50%', outcome: 'running' })
    expect(summary([job(), job(), job({ state: 'done', problems: 1 }), job({ state: 'done' })])).toEqual({ text: '2 running · 1 with problems · 1 finished', outcome: 'problems' })
    expect(summary([job({ state: 'error' }), job({ state: 'cancelled' })])).toEqual({ text: '1 failed · 1 finished', outcome: 'error' })
  })
})
