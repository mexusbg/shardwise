import { useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import { elapsedText } from '@shared/queryRuns'
import { shortcutLabel, useShortcut } from '../../lib/commands'
import { runQuery, stopQuery } from '../../state/queryActions'
import type { QueryTab } from '../../state/store'
import { Icon } from '../Icon'
import './query.css'

/** Run turns into Stop after this time: short runs do not flicker, and a double click on Run does not stop it. */
const STOP_AFTER_MS = 400

/** Milliseconds since `startedAt`, moving on while `on`. */
export function useElapsed(on: boolean, startedAt: number | undefined): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 200)
    return () => clearInterval(t)
  }, [on, startedAt])
  return on && startedAt ? Math.max(0, now - startedAt) : 0
}

interface Props {
  running: boolean
  startedAt?: number
  /** What runs, for the tooltip and screen readers: "the query". */
  what: string
  runTitle: string
  stopTitle?: string
  onRun: () => void
  onStop: () => void
  className?: string
  disabled?: boolean
  label?: string
}

/** Run, and Stop with the elapsed time while something runs. */
export function RunStopButton({ running, startedAt, what, runTitle, stopTitle, onRun, onStop, className = 'btn primary', disabled, label = 'Run' }: Props): ReactElement {
  const ms = useElapsed(running, startedAt)
  if (running && ms >= STOP_AFTER_MS)
    return (
      <button className={`${className.replace('primary', '')} q-stop`} onClick={onStop} aria-label={`Stop ${what}`} title={stopTitle ?? `Stop ${what} on the server`}>
        <span className="q-stop-mark" aria-hidden /> Stop <span className="q-elapsed">{elapsedText(ms)}</span>
      </button>
    )
  return (
    <button className={className} onClick={onRun} title={runTitle} disabled={disabled}>
      <Icon name="play" size={12} /> {label}
    </button>
  )
}

export function RunButton({ tab }: { tab: QueryTab }): ReactElement {
  const runKey = useShortcut('query.run')
  const stopKey = shortcutLabel('query.stop')
  const explaining = !!tab.explain?.loading
  const what = tab.loading ? 'the query' : tab.counting ? 'the count' : 'the explain'
  return (
    <RunStopButton
      running={tab.loading || !!tab.counting || explaining}
      startedAt={tab.loading || tab.counting ? tab.runStartedAt : tab.explain?.startedAt}
      what={what}
      runTitle={runKey ? `Run query (${runKey})` : 'Run query'}
      stopTitle={`Stop ${what} on the server${stopKey ? ` (${stopKey})` : ''}`}
      onRun={() => void runQuery(tab.id)}
      onStop={() => stopQuery(tab.id)}
    />
  )
}
