import type { ReactElement } from 'react'
import { elapsedText } from '@shared/queryRuns'
import { fixQueryWithAi } from '../ai/AiActions'
import { runWithLimit } from '../../state/queryActions'
import type { QueryTab } from '../../state/store'
import { useShownError } from '../sensitive/Sensitive'
import './query.css'

/** Buttons that run again with more time. */
export function LimitButtons({ tabId, what }: { tabId: string; what: 'find' | 'explain' }): ReactElement {
  return (
    <span className="q-limits">
      <button className="btn small" onClick={() => runWithLimit(tabId, 5 * 60_000, what)}>
        Try 5 minutes
      </button>
      <button className="btn small" onClick={() => runWithLimit(tabId, 0, what)}>
        Run without a limit
      </button>
      <span className="q-note">for this tab; the limit for all is in Settings → Browsing data</span>
    </span>
  )
}

/** Above the results: why there are none, or that they are older than the query. */
export function RunNotice({ tab }: { tab: QueryTab }): ReactElement | null {
  const shownError = useShownError(tab.connId, tab.id)
  const error = tab.error?.part === 'run' ? tab.error : null
  if (error)
    return (
      <div className="notice error selectable q-notice" role="alert">
        <span>{shownError(error.message)}</span>{' '}
        {error.timedOut ? (
          <LimitButtons tabId={tab.id} what="find" />
        ) : (
          <button className="link" onClick={() => void fixQueryWithAi(tab)} title="Ask the AI to correct the query">
            Fix with AI
          </button>
        )}
      </div>
    )
  if (tab.stoppedAfterMS === undefined || tab.loading) return null
  return (
    <div className="notice q-notice" role="status">
      Stopped after {elapsedText(tab.stoppedAfterMS)}.{tab.docs ? ' The documents below are from the run before.' : ''}
    </div>
  )
}
