import type { JobProgress } from './api'

/** Jobs that write to a database and were started from a tab: closing it, or a connection they use, asks first. */
export interface TabWork {
  tabId: string
  jobId: string
  connIds: string[]
}

type Jobs = Record<string, Pick<JobProgress, 'state'> | undefined>

/** The jobs of `work` that still run. */
export const runningWork = (work: readonly TabWork[], jobs: Jobs): TabWork[] => work.filter((w) => jobs[w.jobId]?.state === 'running')

/** Adds a job that was just started, and forgets those that have ended. */
export const withWork = (work: readonly TabWork[], w: TabWork, jobs: Jobs): TabWork[] => [...runningWork(work, jobs), w]

/** Running jobs of these tabs. */
export const workOfTabs = (work: readonly TabWork[], jobs: Jobs, tabIds: readonly string[]): TabWork[] => runningWork(work, jobs).filter((w) => tabIds.includes(w.tabId))

/** Running jobs that need this connection, whichever tab they belong to. */
export const workOfConnection = (work: readonly TabWork[], jobs: Jobs, connId: string): TabWork[] => runningWork(work, jobs).filter((w) => w.connIds.includes(connId))
