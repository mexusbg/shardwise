import type { JobProgress } from '@shared/api'

/** What the jobs panel says about a job. No DOM here, so it can be tested. */

export type JobOutcome = 'running' | 'done' | 'problems' | 'error' | 'cancelled'

/** A finished job with problems is not a success. */
export const jobOutcome = (j: JobProgress): JobOutcome => (j.state === 'done' && j.problems ? 'problems' : j.state)

const fmt = (n: number): string => n.toLocaleString()

/** The line under the title; what went wrong comes first. */
export function jobText(j: JobProgress): string {
  switch (jobOutcome(j)) {
    case 'running':
      return j.message ?? 'Running'
    case 'done':
      return j.message ?? 'Finished'
    case 'cancelled':
      return j.message && j.message !== 'Cancelled' ? `Cancelled: ${j.message}` : 'Cancelled'
    case 'error':
      return `Failed: ${j.error || j.message || 'unknown error'}`
    case 'problems': {
      const more = (j.problems ?? 0) - 1
      if (!j.problem) return `Finished with ${fmt(j.problems!)} ${more ? 'problems' : 'problem'}. ${j.message ?? ''}`.trim()
      return `${j.problem}${more > 0 ? ` (and ${fmt(more)} more)` : ''}`
    }
  }
}

/** Percent done; 100 is kept for the end. */
export function jobPercent(j: JobProgress): number | null {
  if (j.state === 'done') return 100
  if (!j.total) return null
  const pct = Math.floor((j.done / j.total) * 100)
  return Math.max(0, Math.min(j.state === 'running' ? 99 : 100, pct))
}

/** When a job was first seen, and when its count first moved: preparation says nothing about the speed. */
export interface JobTrack {
  startedAt: number
  from?: { at: number; done: number }
}

export function trackJob(prev: JobTrack | undefined, j: JobProgress, now: number): JobTrack {
  const t = prev ?? { startedAt: j.startedAt ?? now }
  return t.from || j.done <= 0 ? t : { ...t, from: { at: now, done: j.done } }
}

const MIN_BASIS_MS = 3000

/** Estimated time left; null while there is too little to go by. */
export function remainingMs(j: JobProgress, t: JobTrack, now: number): number | null {
  if (j.state !== 'running' || !j.total || !t.from) return null
  const ms = now - t.from.at
  const moved = j.done - t.from.done
  if (ms < MIN_BASIS_MS || moved <= 0 || j.done >= j.total) return null
  return (ms / moved) * (j.total - j.done)
}

export const elapsedMs = (j: JobProgress, t: JobTrack, now: number): number => Math.max(0, (j.endedAt ?? now) - t.startedAt)

/** "8 s", "2 min 05 s", "1 h 04 min". */
export function timeText(ms: number): string {
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s} s`
  const two = (n: number): string => String(n).padStart(2, '0')
  if (s < 3600) return `${Math.floor(s / 60)} min ${two(s % 60)} s`
  return `${Math.floor(s / 3600)} h ${two(Math.floor((s % 3600) / 60))} min`
}

/** An estimate is not exact, and should not look it. */
export function remainingText(ms: number): string {
  if (ms < 10_000) return 'a few seconds left'
  if (ms < 55_000) return `about ${Math.ceil(ms / 10_000) * 10} s left`
  if (ms < 55 * 60_000) return `about ${Math.max(1, Math.round(ms / 60_000))} min left`
  const min = Math.round(ms / 600_000) * 10
  return `about ${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''} left`
}

/** Text for screen readers when a job starts, passes a quarter, or ends; null: nothing worth saying. */
export function announcement(prev: JobProgress | undefined, j: JobProgress): string | null {
  if (j.state !== 'running') {
    if (prev && prev.state !== 'running') return null
    const o = jobOutcome(j)
    if (o === 'problems') return `${j.title}: finished with problems. ${jobText(j)}`
    return `${j.title}: ${o === 'done' ? `finished. ${j.message ?? ''}`.trim() : jobText(j)}`
  }
  if (!prev) return `${j.title}: started`
  const step = (p: JobProgress): number => Math.floor((jobPercent(p) ?? 0) / 25)
  return step(j) > step(prev) ? `${j.title}: ${step(j) * 25} percent` : null
}

/** One line for the panel when it is put away. */
export function summary(jobs: JobProgress[]): { text: string; outcome: JobOutcome } {
  const of = (o: JobOutcome): JobProgress[] => jobs.filter((j) => jobOutcome(j) === o)
  const [running, failed, problems] = [of('running'), of('error'), of('problems')]
  const parts: string[] = []
  if (running.length) {
    const pct = running.length === 1 ? jobPercent(running[0]) : null
    parts.push(`${running.length} running${pct !== null ? `, ${pct}%` : ''}`)
  }
  if (failed.length) parts.push(`${failed.length} failed`)
  if (problems.length) parts.push(`${problems.length} with problems`)
  const rest = jobs.length - running.length - failed.length - problems.length
  if (rest) parts.push(`${rest} finished`)
  return { text: parts.join(' · '), outcome: failed.length ? 'error' : problems.length ? 'problems' : running.length ? 'running' : 'done' }
}
