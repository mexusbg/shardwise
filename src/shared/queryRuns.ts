/** A run of a query, count, aggregation or explain that can be stopped, as the window names it. */
export interface RunRef {
  id: string
  /** Time limit of this run instead of the one of the connection or the settings; 0 = none. */
  maxTimeMS?: number
}

/** Error messages cross the process border as text only, so these two start with a code. */
const TIME_LIMIT = 'TIME_LIMIT:'
const STOPPED = 'QUERY_STOPPED:'

const seconds = (ms: number): string => (ms % 1000 ? `${(ms / 1000).toLocaleString('en-US')} seconds` : ms === 1000 ? '1 second' : `${(ms / 1000).toLocaleString('en-US')} seconds`)

export const timeLimitMessage = (ms: number): string => `${TIME_LIMIT} ${ms ? `Ended by the time limit of ${seconds(ms)}.` : 'Ended by a time limit set on the server.'}`
export const stoppedMessage = (): string => `${STOPPED} Stopped.`

const textOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))
export const isTimeLimit = (e: unknown): boolean => textOf(e).includes(TIME_LIMIT)
export const isStopped = (e: unknown): boolean => textOf(e).includes(STOPPED)
/** The message without its code, for the user. */
export const runErrorText = (e: unknown): string => textOf(e).replace(TIME_LIMIT, '').replace(STOPPED, '').trim()

/** Elapsed time while a query runs: "0.4 s", "12 s", "3 min 05 s". */
export function elapsedText(ms: number): string {
  if (ms < 10_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)} s`
  const s = Math.floor(ms / 1000)
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`
}
