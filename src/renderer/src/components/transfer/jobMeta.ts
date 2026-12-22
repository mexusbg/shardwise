import type { JobProgress } from '@shared/api'
import { onEvent } from '../../lib/api'
import { useStore } from '../../state/store'

/** What the jobs panel needs to know about a job this UI started. */
export interface JobMeta {
  kind: 'import' | 'export'
  connId: string
  db: string
  target?: string
}

export const jobMeta = new Map<string, JobMeta>()

/** The final file name can differ from the one in the dialog (placeholders, numbering). */
function takeFiles(p: JobProgress | undefined): void {
  const m = p && jobMeta.get(p.jobId)
  if (m && p.files?.length) m.target = p.files[0]
}

onEvent('job:progress', takeFiles)

export function registerJob(jobId: string, m: JobMeta): void {
  jobMeta.set(jobId, m)
  takeFiles(useStore.getState().jobs[jobId])
}
