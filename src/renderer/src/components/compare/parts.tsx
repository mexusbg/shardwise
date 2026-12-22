import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement, ReactNode } from 'react'
import { bsonTypeOf, shellText } from '@shared/bsonValue'
import type { CompareCategory, CompareValue } from '@shared/compareApi'
import { tryParse } from '../../lib/queryText'
import { connName, errorText } from '../../state/store'
import { CodeEditor } from '../CodeEditor'
import { Modal, openModal } from '../Modal'

export const fmt = (n: number): string => n.toLocaleString()
export const count = (n: number, what: string): string => `${fmt(n)} ${what}${n === 1 ? '' : 's'}`

export const CATEGORIES: { id: CompareCategory; label: string; hint: string }[] = [
  { id: 'different', label: 'Different', hint: 'On both sides, but not equal' },
  { id: 'onlySource', label: 'Only in source', hint: 'Missing in the target' },
  { id: 'onlyTarget', label: 'Only in target', hint: 'Missing in the source' },
  { id: 'unpaired', label: 'Not paired', hint: 'Groups whose match values do not tell the documents apart' },
  { id: 'identical', label: 'Identical', hint: 'Equal under the chosen options' }
]

export const valueText = (v: CompareValue): string => v.text ?? shellText(v.v)
export const keyText = (key: CompareValue[]): string => key.map(valueText).join(', ')

export function Value({ v, max = 300 }: { v: CompareValue; max?: number }): ReactElement {
  const s = valueText(v)
  return (
    <span className={v.text === undefined ? `t-${bsonTypeOf(v.v)}` : 'cmp-odd'} title={s.length > max ? s.slice(0, 4000) : undefined}>
      {s.length > max ? `${s.slice(0, max - 1)}…` : s}
    </span>
  )
}

export function Ns({ side }: { side: { connId: string; db: string; coll?: string } }): ReactElement {
  const name = side.coll ? `${side.db}.${side.coll}` : side.db
  return (
    <span className="cmp-ns" title={`${connName(side.connId)} · ${name}`}>
      <span className="muted">{connName(side.connId)} · </span>
      <span className="mono">{name}</span>
    </span>
  )
}

export function useList<T>(load: (() => Promise<T[]>) | null, deps: unknown[]): { list: T[] | null; error: string | null } {
  const [state, setState] = useState<{ list: T[] | null; error: string | null }>({ list: null, error: null })
  useEffect(() => {
    setState({ list: null, error: null })
    if (!load) return
    let alive = true
    load()
      .then((list) => alive && setState({ list, error: null }))
      .catch((e) => alive && setState({ list: [], error: errorText(e) }))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  return state
}

export function FilterInput(p: { label: string; value: string; onChange: (v: string) => void; fields: string[]; disabled?: boolean; onSubmit: () => void }): ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  const invalid = tryParse('query', p.value) === undefined
  useEffect(() => {
    const el = ref.current?.querySelector('.cm-content')
    el?.setAttribute('aria-label', p.label)
    el?.setAttribute('aria-invalid', String(invalid))
  }, [p.label, invalid])
  // Tab moves on to the next control; the editor would insert spaces into this one-line field.
  const leave = (e: ReactKeyboardEvent): void => {
    if (e.key === 'Tab') e.stopPropagation()
  }
  return (
    <div className={`cmp-filter ${p.disabled ? 'disabled' : ''}`} ref={ref} onKeyDownCapture={leave}>
      <CodeEditor value={p.value} onChange={p.disabled ? undefined : p.onChange} readOnly={p.disabled} fields={p.fields} invalid={invalid} placeholder="{ } (all documents)" onSubmit={p.onSubmit} maxHeight={72} />
    </div>
  )
}

/** Asks before a write. Cancel has the focus, so Enter never deletes or overwrites by accident. */
export function confirmWrite(o: { title: string; confirmLabel: string; danger: boolean; message: ReactNode }): Promise<boolean> {
  return openModal<boolean>((close) => (
    <Modal
      title={o.title}
      icon={o.danger ? 'warn' : undefined}
      width={500}
      onClose={() => close(false)}
      footer={
        <>
          <span className="spacer" />
          <button className="btn" autoFocus onClick={() => close(false)}>
            Cancel
          </button>
          <button className={`btn ${o.danger ? 'danger solid' : 'primary'}`} onClick={() => close(true)}>
            {o.confirmLabel}
          </button>
        </>
      }
    >
      <div className="col cmp-confirm selectable">{o.message}</div>
    </Modal>
  ))
}

/** Arrow keys, Home and End between the buttons of a group (tabs, segmented choices). */
export function moveInGroup(e: ReactKeyboardEvent<HTMLElement>): void {
  const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
  if (!step && e.key !== 'Home' && e.key !== 'End') return
  const all = [...e.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled)')]
  const at = all.indexOf(document.activeElement as HTMLElement)
  if (at < 0) return
  e.preventDefault()
  const next = all[e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : (at + step + all.length) % all.length]
  next.focus()
  next.click()
}

export function Choice<T extends string>({ label, value, options, onChange, disabled }: { label: string; value: T; options: { id: T; label: string }[]; onChange: (v: T) => void; disabled?: boolean }): ReactElement {
  return (
    <div className="segmented small" role="radiogroup" aria-label={label} onKeyDown={moveInGroup}>
      {options.map((o) => (
        <button key={o.id} role="radio" aria-checked={value === o.id} tabIndex={value === o.id ? 0 : -1} className={value === o.id ? 'on' : ''} disabled={disabled} onClick={() => onChange(o.id)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}
