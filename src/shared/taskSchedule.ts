import type { MonthlyOn, ScheduleRange, TaskSchedule } from './tasksApi'

/**
 * Schedule math in the computer's time zone. Daily, weekly and monthly runs are built from calendar fields, so they keep
 * the wall-clock time when the clocks change: a time that is skipped that day runs one hour later by the clock, a time
 * that happens twice runs once (the first time). "Every N minutes / hours" counts elapsed time.
 */

export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MINUTE = 60_000

export function parseTime(t: string): { h: number; m: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(t.trim())
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (h > 23 || min > 59) return null
  return { h, m: min }
}

export function intervalMs(s: Extract<TaskSchedule, { kind: 'interval' }>): number {
  return Math.max(1, Math.floor(s.every)) * (s.unit === 'hours' ? 60 : 1) * MINUTE
}

/** Local calendar day of `YYYY-MM-DD`; null when it is not a real date. */
export function parseDay(t: string): { y: number; m: number; d: number } | null {
  const x = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t)
  if (!x) return null
  const [y, m, d] = [Number(x[1]), Number(x[2]) - 1, Number(x[3])]
  const date = new Date(y, m, d, 12)
  return date.getFullYear() === y && date.getMonth() === m && date.getDate() === d ? { y, m, d } : null
}

const isRange = (s: TaskSchedule): s is TaskSchedule & ScheduleRange => s.kind !== 'none' && s.kind !== 'once'

/** First instant of the first day and first instant after the last day. */
function rangeOf(s: TaskSchedule): { start: number; end: number } {
  const r: ScheduleRange = isRange(s) ? s : {}
  const from = r.from ? parseDay(r.from) : null
  const until = r.until ? parseDay(r.until) : null
  return { start: from ? new Date(from.y, from.m, from.d).getTime() : -Infinity, end: until ? new Date(until.y, until.m, until.d + 1).getTime() : Infinity }
}

function validateMonthly(on: MonthlyOn | undefined): string | null {
  if (on?.type === 'last') return null
  if (on?.type === 'day') return Number.isInteger(on.day) && on.day >= 1 && on.day <= 31 ? null : 'Enter a day from 1 to 31'
  if (on?.type === 'weekday' && [1, 2, 3, 4, -1].includes(on.nth) && Number.isInteger(on.weekday) && on.weekday >= 0 && on.weekday <= 6) return null
  return 'Choose a day of the month'
}

export function validateSchedule(s: TaskSchedule): string | null {
  const own = validateKind(s)
  if (own || !isRange(s)) return own
  if (s.from && !parseDay(s.from)) return 'Enter a valid start date'
  if (s.until && !parseDay(s.until)) return 'Enter a valid end date'
  return s.from && s.until && s.until < s.from ? 'The end date is before the start date' : null
}

function validateKind(s: TaskSchedule): string | null {
  switch (s.kind) {
    case 'none':
      return null
    case 'once':
      return typeof s.at?.getTime === 'function' && !isNaN(s.at.getTime()) ? null : 'Choose a date and time'
    case 'interval':
      return Number.isFinite(s.every) && s.every >= 1 && Number.isInteger(s.every) ? null : 'Enter a whole number of at least 1'
    case 'daily':
      return parseTime(s.time) ? null : 'Enter a time as HH:MM'
    case 'weekly':
      if (!s.days.length) return 'Choose at least one day'
      return parseTime(s.time) ? null : 'Enter a time as HH:MM'
    case 'monthly':
      return validateMonthly(s.on) ?? (parseTime(s.time) ? null : 'Enter a time as HH:MM')
    default:
      return 'Unknown schedule'
  }
}

/** Day of the month a monthly schedule runs on. */
function monthDay(on: MonthlyOn, y: number, m: number): number {
  const days = new Date(y, m + 1, 0, 12).getDate()
  if (on.type === 'last') return days
  if (on.type === 'day') return Math.min(on.day, days)
  if (on.nth === -1) return days - ((new Date(y, m, days, 12).getDay() - on.weekday + 7) % 7)
  return 1 + ((on.weekday - new Date(y, m, 1, 12).getDay() + 7) % 7) + (on.nth - 1) * 7
}

/** First run strictly after `after`; null when the schedule never runs again. */
export function nextRunAfter(s: TaskSchedule, after: Date): Date | null {
  if (validateSchedule(s)) return null
  const { start, end } = rangeOf(s)
  // An interval begins with its first day; the other kinds look for their first time on or after it.
  if (after.getTime() < start && s.kind === 'interval') return new Date(start)
  const next = nextSlot(s, after.getTime() < start ? new Date(start - 1) : after)
  return next && next.getTime() < end ? next : null
}

function nextSlot(s: TaskSchedule, after: Date): Date | null {
  switch (s.kind) {
    case 'none':
      return null
    case 'once':
      return s.at.getTime() > after.getTime() ? new Date(s.at) : null
    case 'interval':
      return new Date(after.getTime() + intervalMs(s))
    case 'daily':
    case 'weekly': {
      const t = parseTime(s.time)!
      const days = s.kind === 'weekly' ? new Set(s.days) : null
      for (let i = 0; i <= 8; i++) {
        const c = new Date(after.getFullYear(), after.getMonth(), after.getDate() + i, t.h, t.m, 0, 0)
        if (c.getTime() <= after.getTime()) continue
        // getDay() of the calendar day, not of the (possibly DST-shifted) instant.
        const day = new Date(after.getFullYear(), after.getMonth(), after.getDate() + i, 12).getDay()
        if (!days || days.has(day)) return c
      }
      return null
    }
    case 'monthly': {
      const t = parseTime(s.time)!
      for (let i = 0; i <= 2; i++) {
        const first = new Date(after.getFullYear(), after.getMonth() + i, 1, 12)
        const c = new Date(first.getFullYear(), first.getMonth(), monthDay(s.on, first.getFullYear(), first.getMonth()), t.h, t.m, 0, 0)
        if (c.getTime() > after.getTime()) return c
      }
      return null
    }
  }
}

/**
 * Next run once a run due at `due` was handled at `now`. Intervals stay aligned to their original slots (a late
 * run does not shift later ones); the other kinds take the next slot after `now`.
 */
export function advanceSchedule(s: TaskSchedule, due: Date, now: Date): Date | null {
  if (s.kind === 'interval' && !validateSchedule(s)) {
    const p = intervalMs(s)
    const steps = Math.max(1, Math.floor((now.getTime() - due.getTime()) / p) + 1)
    const next = due.getTime() + steps * p
    return next < rangeOf(s).end ? new Date(next) : null
  }
  return nextRunAfter(s, now)
}

/** A schedule by the clock: its next run moves when the computer's time zone changes. Intervals and one-off runs do not. */
export const followsClock = (s: TaskSchedule): boolean => s.kind === 'daily' || s.kind === 'weekly' || s.kind === 'monthly'

/** The next `count` runs after `after`, for previews. */
export function upcomingRuns(s: TaskSchedule, after: Date, count: number): Date[] {
  const out: Date[] = []
  let cur = after
  for (let i = 0; i < count; i++) {
    const n = nextRunAfter(s, cur)
    if (!n) break
    out.push(n)
    cur = n
  }
  return out
}

const pad = (n: number): string => String(n).padStart(2, '0')

const DAY_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const NTH: Record<string, string> = { 1: 'first', 2: 'second', 3: 'third', 4: 'fourth', [-1]: 'last' }

function monthlyText(on: MonthlyOn): string {
  if (on.type === 'last') return 'the last day'
  return on.type === 'day' ? `day ${on.day}` : `the ${NTH[on.nth]} ${DAY_LONG[on.weekday]}`
}

/** `when` formats the date of one-off runs (defaults to the runtime's locale), `day` the first and last day. */
export function scheduleText(s: TaskSchedule, when?: (d: Date) => string, day: (d: Date) => string = (d) => d.toLocaleDateString()): string {
  const text = kindText(s, when)
  if (!isRange(s)) return text
  const label = (t: string | undefined): string => {
    const p = t ? parseDay(t) : null
    return p ? day(new Date(p.y, p.m, p.d, 12)) : ''
  }
  const from = label(s.from)
  const until = label(s.until)
  return `${text}${from ? ` from ${from}` : ''}${until ? ` until ${until}` : ''}`
}

/** What the clock change does to a schedule, or null when it never matters (no such change this year or the next). */
export function clockChangeNote(s: TaskSchedule, now = new Date()): string | null {
  if (s.kind === 'none' || s.kind === 'once' || validateSchedule(s)) return null
  const offsets = new Set(Array.from({ length: 12 }, (_, m) => new Date(now.getFullYear(), m, 1, 12).getTimezoneOffset()))
  if (offsets.size < 2) return null
  if (s.kind === 'interval') return 'Counts elapsed time, also when the clocks change.'
  const { h } = parseTime(s.time)!
  if (h > 3) return 'Keeps this time when the clocks change.'
  return 'When the clocks go forward and this time is skipped, the task runs an hour later that day. When they go back, it runs once.'
}

/** Name of the computer's time zone, e.g. `Europe/Rome`. */
export const localZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'local time'

function kindText(s: TaskSchedule, when?: (d: Date) => string): string {
  switch (s.kind) {
    case 'none':
      return 'Manual'
    case 'once':
      return `Once on ${when ? when(s.at) : `${s.at.toLocaleDateString()} ${pad(s.at.getHours())}:${pad(s.at.getMinutes())}`}`
    case 'interval':
      return `Every ${s.every === 1 ? '' : `${s.every} `}${s.unit === 'hours' ? (s.every === 1 ? 'hour' : 'hours') : s.every === 1 ? 'minute' : 'minutes'}`
    case 'daily':
      return `Daily at ${s.time}`
    case 'monthly':
      return `Monthly on ${monthlyText(s.on)} at ${s.time}`
    case 'weekly': {
      const days = [...s.days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7))
      const key = days.join(',')
      const label = key === '1,2,3,4,5' ? 'Weekdays' : key === '6,0' ? 'Weekends' : days.length === 7 ? 'Every day' : days.map((d) => DAY_NAMES[d]).join(', ')
      return `${label} at ${s.time}`
    }
  }
}
