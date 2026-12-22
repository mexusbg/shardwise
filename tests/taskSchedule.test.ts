// Schedule math runs in a zone with DST; must be set before any Date is created.
process.env.TZ = 'Europe/Rome'

import { describe, expect, it } from 'vitest'
import { advanceSchedule, clockChangeNote, followsClock, nextRunAfter, scheduleText, upcomingRuns, validateSchedule } from '@shared/taskSchedule'
import type { MonthlyOn, TaskSchedule } from '@shared/tasksApi'

const local = (y: number, mo: number, d: number, h = 0, mi = 0): Date => new Date(y, mo - 1, d, h, mi)
const monthly = (on: MonthlyOn, time = '09:00', more: Partial<TaskSchedule> = {}): TaskSchedule => ({ kind: 'monthly', on, time, ...more }) as TaskSchedule
const days = (s: TaskSchedule, after: Date, n: number): string[] => upcomingRuns(s, after, n).map((d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()} ${d.getHours()}:${d.getMinutes()}`)

describe('monthly schedules', () => {
  it('on a day of the month, the last day in shorter months', () => {
    expect(days(monthly({ type: 'day', day: 15 }), local(2026, 11, 15, 9), 3)).toEqual(['2026-12-15 9:0', '2027-1-15 9:0', '2027-2-15 9:0'])
    expect(days(monthly({ type: 'day', day: 31 }), local(2027, 1, 31, 10), 4)).toEqual(['2027-2-28 9:0', '2027-3-31 9:0', '2027-4-30 9:0', '2027-5-31 9:0'])
    // The search starts late in a long month: February must not be skipped by date overflow.
    expect(days(monthly({ type: 'day', day: 30 }), local(2028, 1, 31, 10), 1)).toEqual(['2028-2-29 9:0'])
  })

  it('on the last day', () => {
    expect(days(monthly({ type: 'last' }), local(2028, 1, 31, 9), 3)).toEqual(['2028-2-29 9:0', '2028-3-31 9:0', '2028-4-30 9:0'])
  })

  it('on the nth weekday', () => {
    // Mondays of November 2026: 2, 9, 16, 23, 30.
    expect(days(monthly({ type: 'weekday', nth: 1, weekday: 1 }), local(2026, 10, 31), 2)).toEqual(['2026-11-2 9:0', '2026-12-7 9:0'])
    expect(days(monthly({ type: 'weekday', nth: 4, weekday: 1 }), local(2026, 10, 31), 1)).toEqual(['2026-11-23 9:0'])
    expect(days(monthly({ type: 'weekday', nth: -1, weekday: 1 }), local(2026, 10, 31), 1)).toEqual(['2026-11-30 9:0'])
    // The month begins with the wanted day.
    expect(days(monthly({ type: 'weekday', nth: 1, weekday: 0 }), local(2026, 10, 31), 1)).toEqual(['2026-11-1 9:0'])
  })

  it('keeps the wall-clock time when the clocks change', () => {
    // 29 March 2026: 02:30 is skipped. 25 October 2026: 02:30 happens twice.
    expect(days(monthly({ type: 'weekday', nth: -1, weekday: 0 }, '02:30'), local(2026, 3, 1), 2)).toEqual(['2026-3-29 3:30', '2026-4-26 2:30'])
    const s = monthly({ type: 'weekday', nth: -1, weekday: 0 }, '02:30')
    const once = nextRunAfter(s, local(2026, 10, 1))!
    expect([once.getDate(), once.getHours()]).toEqual([25, 2])
    expect(days(s, once, 1)).toEqual(['2026-11-29 2:30'])
  })

  it('validation and labels', () => {
    expect(validateSchedule(monthly({ type: 'day', day: 0 }))).toMatch(/1 to 31/)
    expect(validateSchedule(monthly({ type: 'day', day: 32 }))).toMatch(/1 to 31/)
    expect(validateSchedule(monthly({ type: 'last' }, '9'))).toMatch(/HH:MM/)
    expect(validateSchedule({ kind: 'monthly', time: '09:00' } as never)).toMatch(/day of the month/)
    expect(validateSchedule({ kind: 'yearly' } as never)).toBe('Unknown schedule')
    expect(scheduleText(monthly({ type: 'day', day: 31 }))).toBe('Monthly on day 31 at 09:00')
    expect(scheduleText(monthly({ type: 'last' }))).toBe('Monthly on the last day at 09:00')
    expect(scheduleText(monthly({ type: 'weekday', nth: 2, weekday: 2 }))).toBe('Monthly on the second Tuesday at 09:00')
  })
})

describe('first and last day', () => {
  it('starts on the first day and stops after the last one', () => {
    const s: TaskSchedule = { kind: 'daily', time: '09:00', from: '2026-11-10', until: '2026-11-12' }
    expect(days(s, local(2026, 10, 1), 9)).toEqual(['2026-11-10 9:0', '2026-11-11 9:0', '2026-11-12 9:0'])
    expect(nextRunAfter(s, local(2026, 11, 12, 9))).toBeNull()
    expect(advanceSchedule(s, local(2026, 11, 12, 9), local(2026, 11, 12, 9, 1))).toBeNull()
  })

  it('a run at midnight of the first day counts', () => {
    expect(days({ kind: 'daily', time: '00:00', from: '2026-11-10' }, local(2026, 10, 1), 1)).toEqual(['2026-11-10 0:0'])
  })

  it('intervals begin with the first day and end with the last', () => {
    const s: TaskSchedule = { kind: 'interval', every: 6, unit: 'hours', from: '2026-11-10', until: '2026-11-10' }
    expect(days(s, local(2026, 10, 1), 9)).toEqual(['2026-11-10 0:0', '2026-11-10 6:0', '2026-11-10 12:0', '2026-11-10 18:0'])
    expect(advanceSchedule(s, local(2026, 11, 10, 18), local(2026, 11, 10, 18, 1))).toBeNull()
  })

  it('refuses dates that do not exist or are the wrong way round', () => {
    const d = (from?: string, until?: string): string | null => validateSchedule({ kind: 'daily', time: '09:00', from, until })
    expect(d()).toBeNull()
    expect(d('2026-02-30')).toMatch(/start date/)
    expect(d('2026-02-01', 'soon')).toMatch(/end date/)
    expect(d('2026-02-02', '2026-02-01')).toMatch(/before/)
    expect(d('2026-02-02', '2026-02-02')).toBeNull()
  })

  it('is part of the label', () => {
    const iso = (d: Date): string => `${d.getDate()}.${d.getMonth() + 1}.`
    expect(scheduleText({ kind: 'daily', time: '09:00', from: '2026-11-10', until: '2026-12-01' }, undefined, iso)).toBe('Daily at 09:00 from 10.11. until 1.12.')
  })
})

describe('clock changes', () => {
  it('intervals count elapsed time over the change', () => {
    const s: TaskSchedule = { kind: 'interval', every: 1, unit: 'hours' }
    const runs = upcomingRuns(s, local(2026, 3, 29, 0, 30), 3)
    expect(runs.map((d) => d.getHours())).toEqual([1, 3, 4])
    expect(runs[2].getTime() - runs[0].getTime()).toBe(2 * 3_600_000)
  })

  it('says what happens', () => {
    expect(clockChangeNote({ kind: 'daily', time: '02:30' })).toMatch(/runs once/)
    expect(clockChangeNote({ kind: 'daily', time: '09:00' })).toMatch(/Keeps this time/)
    expect(clockChangeNote({ kind: 'interval', every: 5, unit: 'minutes' })).toMatch(/elapsed/)
    expect(clockChangeNote({ kind: 'none' })).toBeNull()
  })

  it('knows which schedules follow the clock', () => {
    expect(followsClock({ kind: 'daily', time: '09:00' })).toBe(true)
    expect(followsClock({ kind: 'interval', every: 5, unit: 'minutes' })).toBe(false)
  })
})
