import { useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import { dismissToast, useStore } from '../state/store'
import type { Toast } from '../state/store'
import { Icon } from './Icon'

/** How long a message stays; with a button in it there is time to use it. Errors stay until closed. */
const SHOWN_MS = 4_000
const WITH_ACTION_MS = 10_000

const ICONS: Record<Toast['kind'], string> = { info: 'bookmark', success: 'check', error: 'warn' }

function ToastCard({ t }: { t: Toast }): ReactElement {
  // Reading or using it (mouse over it, focus in it) stops the clock.
  const [held, setHeld] = useState(false)
  useEffect(() => {
    if (t.kind === 'error' || held) return
    const timer = setTimeout(() => dismissToast(t.id), t.action ? WITH_ACTION_MS : SHOWN_MS)
    return () => clearTimeout(timer)
  }, [t.id, t.kind, t.action, t.times, held])
  return (
    <div
      className={`toast ${t.kind}`}
      role={t.kind === 'error' ? 'alert' : undefined}
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
    >
      <Icon name={ICONS[t.kind]} size={15} className="toast-icon" />
      <span className="toast-text">
        {t.text}
        {t.times > 1 && <span className="toast-times"> ({t.times} times)</span>}
      </span>
      {t.action && (
        <button
          className="btn small toast-action"
          onClick={() => {
            dismissToast(t.id)
            t.action?.onClick()
          }}
        >
          {t.action.label}
        </button>
      )}
      <button className="btn ghost icon small toast-close" title="Close" aria-label="Close message" onClick={() => dismissToast(t.id)}>
        <Icon name="close" size={12} />
      </button>
    </div>
  )
}

/** Messages in the corner. The region is always in the page, so screen readers hear what is added to it. */
export function Toasts(): ReactElement {
  const toasts = useStore((s) => s.toasts)
  return (
    <div className="toasts" role="region" aria-label="Messages" aria-live="polite" aria-relevant="additions text">
      {toasts.length > 2 && (
        <button className="btn small toast-all" onClick={() => useStore.setState({ toasts: [] })}>
          Close all {toasts.length} messages
        </button>
      )}
      {toasts.map((t) => (
        <ToastCard key={t.id} t={t} />
      ))}
    </div>
  )
}
