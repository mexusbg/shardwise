import type { ReactElement, ReactNode } from 'react'
import { useFieldLabel } from '../../lib/fieldLabel'
import { api } from '../../lib/api'
import { connName, toast, useStore } from '../../state/store'
import { Icon } from '../Icon'
import './objects.css'

/** A labelled line of a form: the label names the controls next to it. */
export function FormRow({ label, hint, top, children }: { label: string; hint?: ReactNode; top?: boolean; children: ReactNode }): ReactElement {
  const { box, labelId, onLabelClick } = useFieldLabel<HTMLDivElement>()
  return (
    <div className={`field ${top ? 'top' : ''}`}>
      <label id={labelId} onClick={onLabelClick}>
        {label}
      </label>
      <div className="obj-control" ref={box}>
        {children}
        {hint && <div className="faint obj-hint">{hint}</div>}
      </div>
    </div>
  )
}

/** Server, database and further facts a change is about, as in the drop dialogs. */
export function TargetFacts({ connId, db, coll, children }: { connId: string; db: string; coll?: string; children?: ReactNode }): ReactElement {
  const live = useStore((s) => s.live[connId])
  return (
    <dl className="drop-facts">
      <dt>Server</dt>
      <dd>
        <span className="conn-dot" style={{ background: live?.color ?? 'var(--leaf)' }} /> <b>{connName(connId)}</b>
      </dd>
      <dt>Database</dt>
      <dd className="mono">{db}</dd>
      {coll && (
        <>
          <dt>Collection</dt>
          <dd className="mono">{coll}</dd>
        </>
      )}
      {children}
    </dl>
  )
}

/** One line of a message list below a form. */
export function Message({ kind, children }: { kind: 'error' | 'warn' | 'info'; children: ReactNode }): ReactElement {
  return (
    <div className={`obj-msg ${kind}`} role={kind === 'error' ? 'alert' : undefined}>
      <Icon name={kind === 'info' ? 'check' : 'warn'} size={14} />
      <div className="selectable">{children}</div>
    </div>
  )
}

/** The command a form runs, ready to copy. */
export function CommandPreview({ text }: { text: string }): ReactElement {
  return (
    <div className="obj-preview">
      <code className="mono selectable">{text}</code>
      <button className="btn ghost icon small" title="Copy" aria-label="Copy command" onClick={() => void api.copyText(text).then(() => toast('Copied', 'success'))}>
        <Icon name="copy" size={13} />
      </button>
    </div>
  )
}

/** Titled part of a form. */
export function FormSection({ title, hint, children }: { title: string; hint?: ReactNode; children: ReactNode }): ReactElement {
  return (
    <section className="obj-section">
      <h3>
        {title}
        {hint && <span className="faint">{hint}</span>}
      </h3>
      {children}
    </section>
  )
}

/** Header bar of a tool: what it is about, then its controls. */
export function ToolHead({ icon, title, children }: { icon: string; title: string; children?: ReactNode }): ReactElement {
  return (
    <div className="obj-head">
      <Icon name={icon} size={16} className="obj-head-icon" />
      <b className="ellipsis" title={title}>
        {title}
      </b>
      {children}
    </div>
  )
}

/** Column header that sorts the table. */
export function SortHead({ label, title, num, dir, onSort }: { label: string; title?: string; num?: boolean; dir: 'asc' | 'desc' | null; onSort: () => void }): ReactElement {
  return (
    <th className={num ? 'num' : undefined} aria-sort={dir ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button className="obj-sort" title={title || undefined} onClick={onSort}>
        {label}
        {dir && <Icon name={dir === 'asc' ? 'chevronUp' : 'chevronDown'} size={11} />}
      </button>
    </th>
  )
}

/** What a view shows when it has nothing (yet). */
export function Empty({ icon, title, children }: { icon: string; title: string; children?: ReactNode }): ReactElement {
  return (
    <div className="obj-empty">
      <Icon name={icon} size={30} />
      <b>{title}</b>
      {children && <div className="muted">{children}</div>}
    </div>
  )
}
