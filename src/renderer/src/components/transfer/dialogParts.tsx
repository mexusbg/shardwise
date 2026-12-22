import { useEffect, useId, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import type { FileDialogOptions, ToolsStatus, TransferFormat } from '@shared/api'
import { api } from '../../lib/api'
import { errorText, toast } from '../../state/store'
import { Icon } from '../Icon'
import './transfer.css'
import './transferDialogs.css'

/*
 * Pieces shared by the export and import dialogs.
 */

export type Filters = NonNullable<FileDialogOptions['filters']>

export interface FormatCard {
  id: TransferFormat
  label: string
  sub: string
  icon: string
}

export const FORMATS: FormatCard[] = [
  { id: 'json', label: 'JSON', sub: 'Shell / EJSON / pure', icon: 'json' },
  { id: 'csv', label: 'CSV', sub: 'Delimited text', icon: 'table' },
  { id: 'xlsx', label: 'Excel', sub: '.xlsx workbook', icon: 'table' },
  { id: 'bson', label: 'BSON file', sub: '.bson, exact copy', icon: 'json' },
  { id: 'bson-folder', label: 'BSON folder', sub: 'mongodump', icon: 'folder' },
  { id: 'bson-archive', label: 'BSON archive', sub: 'mongodump --archive', icon: 'database' }
]

export const FILE_FILTERS: Record<TransferFormat, Filters> = {
  json: [{ name: 'JSON', extensions: ['json', 'jsonl', 'ndjson'] }],
  csv: [{ name: 'CSV / delimited text', extensions: ['csv', 'tsv', 'txt'] }],
  xlsx: [{ name: 'Excel workbook', extensions: ['xlsx'] }],
  bson: [{ name: 'BSON', extensions: ['bson', 'gz'] }],
  'bson-folder': [],
  'bson-archive': [{ name: 'mongodump archive', extensions: ['archive', 'gz'] }]
}
export const ALL_FILES = { name: 'All files', extensions: ['*'] }
export const ALL_SUPPORTED = { name: 'All supported files', extensions: ['json', 'jsonl', 'ndjson', 'csv', 'tsv', 'txt', 'xlsx', 'bson', 'archive', 'gz'] }

const DELIMS: [string, string][] = [
  [',', 'Comma ( , )'],
  [';', 'Semicolon ( ; )'],
  ['\t', 'Tab'],
  ['|', 'Pipe ( | )']
]

export const baseName = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p

/** A labelled line. With `id` the label belongs to that control, else it names the group of controls. */
export function Field({ label, children, top, id }: { label: string; children: ReactNode; top?: boolean; id?: string }): ReactElement {
  const labelId = useId()
  return (
    <div className={`field ${top ? 'top' : ''}`}>
      {label ? (
        <label id={labelId} htmlFor={id}>
          {label}
        </label>
      ) : (
        <span />
      )}
      <div className="row" role={label && !id ? 'group' : undefined} aria-labelledby={label && !id ? labelId : undefined}>
        {children}
      </div>
    </div>
  )
}

export function SelectField<T extends string>(p: { label: string; value: T; options: [T, string][]; onChange: (v: T) => void; hint?: ReactNode; children?: ReactNode }): ReactElement {
  const id = useId()
  return (
    <Field label={p.label} id={id}>
      <select id={id} className="select" value={p.value} onChange={(e) => p.onChange(e.target.value as T)}>
        {p.options.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
      {p.children}
      {p.hint && <span className="trd-hint">{p.hint}</span>}
    </Field>
  )
}

export function TextField(p: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; hint?: ReactNode; numeric?: boolean; mono?: boolean; list?: string }): ReactElement {
  const id = useId()
  const hint = `${id}-hint`
  return (
    <Field label={p.label} id={id}>
      <input
        id={id}
        className={`input ${p.numeric ? 'trd-num' : 'trd-text'} ${p.mono ? 'mono' : ''}`}
        value={p.value}
        placeholder={p.placeholder}
        inputMode={p.numeric ? 'numeric' : undefined}
        list={p.list}
        spellCheck={false}
        aria-describedby={p.hint ? hint : undefined}
        onChange={(e) => p.onChange(p.numeric ? e.target.value.replace(/\D/g, '') : e.target.value)}
      />
      {p.hint && (
        <span className="trd-hint" id={hint}>
          {p.hint}
        </span>
      )}
    </Field>
  )
}

/** A checkbox line with an explanation. */
export function Check(p: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode; hint?: ReactNode; disabled?: boolean }): ReactElement {
  const hint = useId()
  return (
    <div className="field">
      <span />
      <div className="row trd-check">
        <label className="check">
          <input type="checkbox" checked={p.checked} disabled={p.disabled} aria-describedby={p.hint ? hint : undefined} onChange={(e) => p.onChange(e.target.checked)} />
          {p.children}
        </label>
        {p.hint && (
          <span className="trd-hint" id={hint}>
            {p.hint}
          </span>
        )}
      </div>
    </div>
  )
}

export function Segmented<T extends string>(p: { value: T | undefined; options: { id: T; label: ReactNode; disabled?: string }[]; onChange: (v: T) => void; className?: string }): ReactElement {
  return (
    <div className={`segmented ${p.className ?? ''}`}>
      {p.options.map((o) => (
        <button key={o.id} type="button" className={p.value === o.id ? 'on' : ''} aria-pressed={p.value === o.id} disabled={!!o.disabled} title={o.disabled} onClick={() => p.onChange(o.id)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function More({ title, children }: { title: string; children: ReactNode }): ReactElement {
  return (
    <details className="trd-more">
      <summary>{title}</summary>
      {children}
    </details>
  )
}

export function Section({ n, title, aside, children }: { n: number; title: string; aside?: ReactNode; children: ReactNode }): ReactElement {
  const id = useId()
  return (
    <section className="tr-section" aria-labelledby={id}>
      <div className="tr-section-head">
        <span className="tr-step" aria-hidden>
          {n}
        </span>
        <span id={id}>{title}</span>
        <span className="spacer" />
        {aside}
      </div>
      {children}
    </section>
  )
}

export const Spinner = ({ size = 13 }: { size?: number }): ReactElement => <Icon name="refresh" size={size} className="tr-spin" />

export function FormatCards({ formats, value, onChange }: { formats: FormatCard[]; value: TransferFormat; onChange: (f: TransferFormat) => void }): ReactElement {
  return (
    <div className="tr-formats trd-formats" role="group" aria-label="Format">
      {formats.map((f) => (
        <button key={f.id} type="button" className={`tr-format ${value === f.id ? 'on' : ''}`} aria-pressed={value === f.id} onClick={() => onChange(f.id)} title={f.sub}>
          <Icon name={f.icon} size={18} />
          <b>{f.label}</b>
          <small>{f.sub}</small>
        </button>
      ))}
    </div>
  )
}

export function CheckList(p: { label: string; items: string[]; selected: string[]; onChange: (s: string[]) => void; render?: (s: string) => ReactNode; grid?: boolean; empty?: string }): ReactElement {
  const toggle = (x: string): void => p.onChange(p.selected.includes(x) ? p.selected.filter((y) => y !== x) : [...p.selected, x])
  return (
    <div className={`list tr-checklist ${p.grid ? 'tr-grid' : ''}`} role="group" aria-label={p.label}>
      {p.items.map((x) => (
        <label key={x} className="list-row check">
          <input type="checkbox" checked={p.selected.includes(x)} onChange={() => toggle(x)} />
          {p.render ? (
            p.render(x)
          ) : (
            <span className="ellipsis" title={x}>
              {x}
            </span>
          )}
        </label>
      ))}
      {!p.items.length && <div className="list-row faint">{p.empty ?? 'Nothing to show'}</div>}
    </div>
  )
}

export function AllNone({ what, items, selected, onChange }: { what: string; items: string[]; selected: string[]; onChange: (s: string[]) => void }): ReactElement {
  return (
    <span className="row">
      <span className="faint tr-small">
        {items.filter((x) => selected.includes(x)).length} of {items.length} selected
      </span>
      <button type="button" className="btn ghost small" aria-label={`Select all ${what}`} onClick={() => onChange([...new Set([...selected, ...items])])}>
        All
      </button>
      <button type="button" className="btn ghost small" aria-label={`Select no ${what}`} onClick={() => onChange(selected.filter((s) => !items.includes(s)))}>
        None
      </button>
    </span>
  )
}

export function DelimiterField({ value, onChange }: { value: string; onChange: (v: string) => void }): ReactElement {
  const id = useId()
  const known = DELIMS.some(([d]) => d === value)
  const [custom, setCustom] = useState(!known)
  const own = custom || !known
  return (
    <Field label="Delimiter" id={id}>
      <select
        id={id}
        className="select"
        value={own ? 'custom' : value}
        onChange={(e) => {
          const v = e.target.value
          setCustom(v === 'custom')
          if (v !== 'custom') onChange(v)
        }}
      >
        {DELIMS.map(([d, l]) => (
          <option key={l} value={d}>
            {l}
          </option>
        ))}
        <option value="custom">Custom…</option>
      </select>
      {own && <input className={`input mono tr-delim ${value ? '' : 'invalid'}`} aria-label="Custom delimiter" value={value} maxLength={4} placeholder="e.g. ~" onChange={(e) => onChange(e.target.value)} />}
    </Field>
  )
}

export function PathField(p: { label: string; value: string; onChange: (v: string) => void; onCommit?: (v: string) => void; onBrowse: () => void; placeholder: string; readOnly?: boolean; children?: ReactNode }): ReactElement {
  const id = useId()
  return (
    <Field label={p.label} id={id}>
      <input
        id={id}
        readOnly={p.readOnly}
        className="input grow mono"
        value={p.value}
        placeholder={p.placeholder}
        spellCheck={false}
        onChange={(e) => p.onChange(e.target.value)}
        onBlur={(e) => p.onCommit?.(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && p.onCommit?.(e.currentTarget.value)}
      />
      <button type="button" className="btn" onClick={p.onBrowse}>
        <Icon name="folder" size={14} />
        Browse…
      </button>
      {p.children}
    </Field>
  )
}

export interface Tools {
  status: ToolsStatus | null
  busy: boolean
  download: () => Promise<void>
}

export function useTools(active: boolean): Tools {
  const [status, setStatus] = useState<ToolsStatus | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (active && !status) api.toolsStatus().then(setStatus, () => setStatus({ found: false }))
  }, [active, status])
  const download = async (): Promise<void> => {
    setBusy(true)
    try {
      await api.downloadTools()
      const s = await api.toolsStatus()
      setStatus(s)
      if (s.found) toast(`MongoDB Database Tools ${s.version ?? ''} installed`, 'success')
      else toast('Download finished but the tools were not found', 'error')
    } catch (e) {
      toast(`Could not download the tools: ${errorText(e)}`, 'error')
    } finally {
      setBusy(false)
    }
  }
  return { status, busy, download }
}

export function ToolsNotice({ t }: { t: Tools }): ReactElement {
  if (!t.status)
    return (
      <div className="row muted tr-small">
        <Spinner /> Looking for mongodump / mongorestore…
      </div>
    )
  if (t.status.found)
    return (
      <div className="row faint tr-small">
        <Icon name="check" size={13} className="tr-ok" />
        <span className="ellipsis">
          MongoDB Database Tools {t.status.version ?? ''}
          {t.status.dir && (
            <>
              {' '}
              — <span className="mono">{t.status.dir}</span>
            </>
          )}
        </span>
      </div>
    )
  return (
    <div className="notice col">
      <div className="row">
        <Icon name="warn" />
        <b>mongodump/mongorestore (MongoDB Database Tools) not found</b>
      </div>
      <div className="muted">Shardwise can download the official tools for this computer. You can also point to an existing install folder in Settings.</div>
      <div className="row">
        <button type="button" className="btn" disabled={t.busy} onClick={() => void t.download()}>
          {t.busy ? <Spinner /> : <Icon name="import" size={14} />}
          {t.busy ? 'Downloading…' : 'Download tools'}
        </button>
      </div>
    </div>
  )
}

export function Footer(p: { error: string | null; startError?: string | null; busy: boolean; label: string; onCancel: () => void; onStart: () => void; onSave?: () => void }): ReactElement {
  const { error, busy, label, onCancel, onStart, onSave } = p
  const start = error ?? p.startError ?? null
  return (
    <>
      <span className="tr-foot-msg trd-foot ellipsis" role="status" title={start ?? undefined}>
        {start}
      </span>
      {onSave && (
        <button type="button" className="btn" disabled={!!error || busy} onClick={onSave} title="Save this job as a task to run again or on a schedule">
          <Icon name="tasks" size={13} /> Save as task…
        </button>
      )}
      <button type="button" className="btn" onClick={onCancel}>
        Cancel
      </button>
      <button type="button" className="btn primary" disabled={!!start || busy} onClick={onStart}>
        {busy ? <Spinner /> : <Icon name="play" size={12} />}
        {label}
      </button>
    </>
  )
}
