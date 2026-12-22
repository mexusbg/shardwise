import { describe, expect, it } from 'vitest'
import { QUICK_RANGES, quickRange } from '@shared/vqb/dateRanges'
import type { QuickRangeId } from '@shared/vqb/dateRanges'

const iso = (id: QuickRangeId, zone: string, now: string): string[] => {
  const r = quickRange(id, zone, new Date(now))
  return [r.from.toISOString(), r.to.toISOString()]
}

describe('quick date ranges', () => {
  // Thursday.
  const now = '2026-01-01T10:20:30.000Z'

  it('uses whole calendar days, weeks, months and years', () => {
    expect(iso('today', 'UTC', now)).toEqual(['2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'])
    expect(iso('last7', 'UTC', now)).toEqual(['2025-12-26T00:00:00.000Z', '2026-01-02T00:00:00.000Z'])
    expect(iso('thisWeek', 'UTC', now)).toEqual(['2025-12-29T00:00:00.000Z', '2026-01-05T00:00:00.000Z'])
    expect(iso('lastWeek', 'UTC', now)).toEqual(['2025-12-22T00:00:00.000Z', '2025-12-29T00:00:00.000Z'])
    expect(iso('lastMonth', 'UTC', now)).toEqual(['2025-12-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'])
    expect(iso('lastYear', 'UTC', now)).toEqual(['2025-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'])
    expect(iso('last24h', 'UTC', now)).toEqual(['2025-12-31T10:20:30.000Z', now])
  })

  it('follows the calendar of the date zone, also when the clock changes', () => {
    expect(iso('today', 'Europe/Sofia', '2026-01-01T23:30:00.000Z')).toEqual(['2026-01-01T22:00:00.000Z', '2026-01-02T22:00:00.000Z'])
    // 29 March 2026 has 23 hours in Sofia.
    expect(iso('today', 'Europe/Sofia', '2026-03-29T09:00:00.000Z')).toEqual(['2026-03-28T22:00:00.000Z', '2026-03-29T21:00:00.000Z'])
  })

  it('ends every range after its start', () => {
    for (const { id } of QUICK_RANGES) {
      const r = quickRange(id, 'America/New_York', new Date(now))
      expect(r.to.getTime()).toBeGreaterThan(r.from.getTime())
    }
  })
})
