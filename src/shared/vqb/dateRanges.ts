import { zonedParts, zonedToDate } from '../dateFormat'

/** Ranges offered for a date condition. `from` is included, `to` is not. */
export const QUICK_RANGES = [
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: 'last24h', label: 'Last 24 hours' },
  { id: 'last7', label: 'Last 7 days' },
  { id: 'last30', label: 'Last 30 days' },
  { id: 'thisWeek', label: 'This week' },
  { id: 'lastWeek', label: 'Last week' },
  { id: 'thisMonth', label: 'This month' },
  { id: 'lastMonth', label: 'Last month' },
  { id: 'thisYear', label: 'This year' },
  { id: 'lastYear', label: 'Last year' }
] as const

export type QuickRangeId = (typeof QUICK_RANGES)[number]['id']

/**
 * Whole days, weeks (from Monday), months or years as the calendar of `zone` has them, so a day with a clock change
 * has 23 or 25 hours. "Last 7 days" are today and the six days before it.
 */
export function quickRange(id: QuickRangeId, zone: string, now = new Date()): { from: Date; to: Date } {
  const { year, month, day } = zonedParts(now, zone)
  /** Start of a day, counted from today; Date.UTC carries days and months over. */
  const at = (y: number, m: number, d: number): Date => {
    const c = new Date(Date.UTC(y, m - 1, d))
    return zonedToDate({ year: c.getUTCFullYear(), month: c.getUTCMonth() + 1, day: c.getUTCDate() }, zone)
  }
  const weekday = (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7
  const days = (from: number, to: number): { from: Date; to: Date } => ({ from: at(year, month, day + from), to: at(year, month, day + to) })
  switch (id) {
    case 'today':
      return days(0, 1)
    case 'yesterday':
      return days(-1, 0)
    case 'last24h':
      return { from: new Date(now.getTime() - 24 * 3600_000), to: now }
    case 'last7':
      return days(-6, 1)
    case 'last30':
      return days(-29, 1)
    case 'thisWeek':
      return days(-weekday, 7 - weekday)
    case 'lastWeek':
      return days(-weekday - 7, -weekday)
    case 'thisMonth':
      return { from: at(year, month, 1), to: at(year, month + 1, 1) }
    case 'lastMonth':
      return { from: at(year, month - 1, 1), to: at(year, month, 1) }
    case 'thisYear':
      return { from: at(year, 1, 1), to: at(year + 1, 1, 1) }
    case 'lastYear':
      return { from: at(year - 1, 1, 1), to: at(year, 1, 1) }
  }
}
