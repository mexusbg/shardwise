import { useCallback, useEffect, useRef, useState } from 'react'
import { errorText, toast, useStore } from '../../state/store'
import { compareApi } from './compareClient'

interface Watched {
  jobId: string
  state: 'running' | 'done' | 'error' | 'cancelled'
}

export interface CompareJob<T> {
  data: T | null
  running: boolean
  starting: boolean
  /** Starts a new run and drops the results of the one before. */
  start: (begin: () => Promise<string>) => Promise<boolean>
  refresh: () => void
  cancel: () => void
}

/** Runs a comparison (of one pair or of a set), follows it while it runs and frees its results when the tab closes. */
export function useCompareJob<T extends Watched>(read: (jobId: string) => Promise<T>): CompareJob<T> {
  const [id, setId] = useState<string | null>(null)
  const [data, setData] = useState<T | null>(null)
  const [starting, setStarting] = useState(false)
  const current = useRef<string | null>(null)
  const reader = useRef(read)
  const open = useRef(true)
  const jobState = useStore((s) => (id ? s.jobs[id]?.state : undefined))

  const refresh = useCallback((): void => {
    const at = current.current
    if (!at) return
    reader.current(at).then(
      (d) => current.current === at && setData(d),
      () => {}
    )
  }, [])

  useEffect(() => {
    open.current = true
    return () => {
      open.current = false
      if (current.current) void compareApi.compareDispose(current.current).catch(() => {})
      current.current = null
    }
  }, [])
  const running = !!id && (!data || data.jobId !== id || data.state === 'running')
  useEffect(() => {
    if (!running) return
    const t = setInterval(refresh, 400)
    return () => clearInterval(t)
  }, [running, refresh])
  useEffect(() => {
    if (jobState && jobState !== 'running') refresh()
  }, [jobState, refresh])

  const start = async (begin: () => Promise<string>): Promise<boolean> => {
    setStarting(true)
    try {
      const prev = current.current
      const next = await begin()
      // The tab was closed meanwhile: nobody would ever free these results.
      if (!open.current) {
        void compareApi.compareDispose(next).catch(() => {})
        return false
      }
      if (prev) void compareApi.compareDispose(prev).catch(() => {})
      current.current = next
      setId(next)
      setData(null)
      refresh()
      return true
    } catch (e) {
      toast(`Could not start the comparison: ${errorText(e)}`, 'error')
      return false
    } finally {
      setStarting(false)
    }
  }
  const cancel = (): void => {
    if (current.current) void compareApi.compareCancel(current.current).catch((e) => toast(errorText(e), 'error'))
  }
  return { data, running, starting, start, refresh, cancel }
}
