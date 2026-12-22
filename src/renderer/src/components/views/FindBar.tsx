import { useEffect, useRef } from 'react'
import type { ReactElement } from 'react'
import { FIND_MAX, stepMatch } from '@shared/findInDocs'
import { matches } from '../../lib/commands'
import { Icon } from '../Icon'
import './views.css'

/** Search text of a result view and the match that is shown. */
export interface FindState {
  text: string
  matchCase?: boolean
  at: number
}

/** Find in the documents of this page, above a result view. */
export function FindBar({ find, count, onChange, onClose }: { find: FindState; count: number; onChange: (f: FindState) => void; onClose: () => void }): ReactElement {
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [])
  const step = (dir: 1 | -1): void => onChange({ ...find, at: stepMatch(Math.min(find.at, Math.max(0, count - 1)), count, dir) })
  const onKey = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') onClose()
    else if (e.key === 'Enter') step(e.shiftKey ? -1 : 1)
    else if (matches(e.nativeEvent, 'editor.findNext')) step(1)
    else if (matches(e.nativeEvent, 'editor.findPrevious')) step(-1)
    else return
    e.preventDefault()
    e.stopPropagation()
  }
  const status = !find.text ? '' : !count ? 'Not on this page' : `${(Math.min(find.at, count - 1) + 1).toLocaleString()} of ${count.toLocaleString()}${count >= FIND_MAX ? '+' : ''}`
  return (
    <div className="find-bar" role="search" onKeyDown={onKey}>
      <Icon name="search" size={13} />
      <input ref={input} className="input small" aria-label="Find in the shown documents" placeholder="Find on this page" spellCheck={false} value={find.text} onChange={(e) => onChange({ ...find, text: e.target.value, at: 0 })} />
      <button className={`btn ghost small ${find.matchCase ? 'active' : ''}`} aria-pressed={!!find.matchCase} aria-label="Match case" title="Match case" onClick={() => onChange({ ...find, matchCase: !find.matchCase, at: 0 })}>
        Aa
      </button>
      <button className="btn ghost icon small" aria-label="Previous match" title="Previous match (Shift+Enter)" disabled={!count} onClick={() => step(-1)}>
        <Icon name="chevronUp" size={13} />
      </button>
      <button className="btn ghost icon small" aria-label="Next match" title="Next match (Enter)" disabled={!count} onClick={() => step(1)}>
        <Icon name="chevronDown" size={13} />
      </button>
      <span className={`find-status ${find.text && !count ? 'none' : ''}`} role="status">
        {status}
      </span>
      <span className="spacer" />
      <button className="btn ghost icon small" aria-label="Close find" title="Close (Escape)" onClick={onClose}>
        <Icon name="close" size={13} />
      </button>
    </div>
  )
}
