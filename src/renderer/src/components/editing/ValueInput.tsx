import type { ReactElement } from 'react'
import { EDITABLE_TYPES, ObjectId, parseTyped, TYPE_LABELS } from '@shared/bsonValue'
import type { EditableType, Timestamp } from '@shared/bsonValue'
import { randomUuid, uuidString } from '@shared/uuid'
import { CodeEditor } from '../CodeEditor'
import { BinaryInput } from './BinaryInput'
import { dataDateEditText, dataDateText, getDataDateDisplay, resolveZone } from '@shared/dateFormat'

const dateZone = (): string => resolveZone(getDataDateDisplay().zone)
const datePlaceholder = (): string => (dateZone() === 'UTC' ? 'YYYY-MM-DDTHH:mm:ss.sssZ' : `YYYY-MM-DD HH:mm:ss (${dateZone()})`)
const dateHint = (): string => `Dates without Z or an offset are read as ${dateZone()} time (Settings → Dates & time zones)`

export function TypeSelect({ value, onChange, small, exclude }: { value: EditableType; onChange: (t: EditableType) => void; small?: boolean; exclude?: EditableType[] }): ReactElement {
  return (
    <select className={`select ${small ? 'small' : ''}`} value={value} onChange={(e) => onChange(e.target.value as EditableType)} title="Value type" aria-label="Value type">
      {EDITABLE_TYPES.filter((t) => !exclude?.includes(t)).map((t) => (
        <option key={t} value={t}>
          {TYPE_LABELS[t]}
        </option>
      ))}
    </select>
  )
}

interface Props {
  type: EditableType
  text: string
  onChange: (t: string) => void
  invalid?: boolean
  small?: boolean
  onSubmit?: () => void
  placeholder?: string
  multiline?: boolean
  /** Name for screen readers (default "Value"). */
  label?: string
}

/** Seconds and counter of a Timestamp, with the time the seconds stand for. */
function TimestampInput({ text, onChange, onKeyDown }: { text: string; onChange: (t: string) => void; onKeyDown: (e: React.KeyboardEvent) => void }): ReactElement {
  const m = /t:\s*(\d*)\s*,\s*i:\s*(\d*)/.exec(text)
  const [t, i] = [m?.[1] ?? '', m?.[2] ?? '']
  const set = (a: string, b: string): void => onChange(`Timestamp({ t: ${a.replace(/\D/g, '')}, i: ${b.replace(/\D/g, '')} })`)
  let when = ''
  try {
    when = dataDateText(new Date((parseTyped(text, 'timestamp') as Timestamp).t * 1000))
  } catch {
    // Being typed.
  }
  return (
    <div className="ts-edit grow">
      <div className="edit-row">
        <label className="edit-row">
          Seconds since 1970
          <input className="input mono num" inputMode="numeric" value={t} onChange={(e) => set(e.target.value, i)} onKeyDown={onKeyDown} />
        </label>
        <label className="edit-row">
          Counter
          <input className="input mono num" inputMode="numeric" value={i} onChange={(e) => set(t, e.target.value)} onKeyDown={onKeyDown} />
        </label>
        <button className="btn" onClick={() => set(String(Math.floor(Date.now() / 1000)), '1')} title="Current time">
          Now
        </button>
      </div>
      <span className="edit-note">{when || 'Both are whole numbers up to 4294967295'}</span>
    </div>
  )
}

/** Text input adapted to a BSON type. */
export function ValueInput({ type, text, onChange, invalid, small, onSubmit, placeholder, multiline, label = 'Value' }: Props): ReactElement {
  const cls = `input grow mono ${small ? 'small' : ''} ${invalid ? 'invalid' : ''}`
  const key = (e: React.KeyboardEvent): void => {
    if (e.key === 'Enter' && onSubmit) onSubmit()
  }
  switch (type) {
    case 'bool':
      return (
        <select className={`select grow ${small ? 'small' : ''}`} aria-label={label} value={/^true$/i.test(text) ? 'true' : 'false'} onChange={(e) => onChange(e.target.value)}>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      )
    case 'null':
      return <input className={cls} value="null" aria-label={label} disabled />
    case 'array':
    case 'object':
      return (
        <div className="grow" style={{ minWidth: 0 }}>
          <CodeEditor label={label} value={text} onChange={onChange} invalid={invalid} minHeight={small ? 26 : 120} maxHeight={small ? 120 : 360} placeholder={type === 'array' ? '[ … ]' : '{ … }'} onSubmit={onSubmit} />
        </div>
      )
    case 'date':
      return (
        <>
          <input className={cls} aria-label={label} value={text} placeholder={placeholder ?? datePlaceholder()} onChange={(e) => onChange(e.target.value)} onKeyDown={key} title={dateHint()} />
          <button className={`btn ${small ? 'small' : ''}`} onClick={() => onChange(dataDateEditText(new Date()))} title="Current date and time">
            Now
          </button>
        </>
      )
    case 'objectId':
      return (
        <>
          <input className={cls} aria-label={label} value={text} placeholder={placeholder ?? '24 hex characters'} onChange={(e) => onChange(e.target.value)} onKeyDown={key} />
          <button className={`btn ${small ? 'small' : ''}`} onClick={() => onChange(new ObjectId().toHexString())} title="Generate a new ObjectId">
            New
          </button>
        </>
      )
    case 'uuid':
      return (
        <>
          <input className={cls} aria-label={label} value={text} placeholder={placeholder ?? 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx'} onChange={(e) => onChange(e.target.value)} onKeyDown={key} />
          <button className={`btn ${small ? 'small' : ''}`} onClick={() => onChange(uuidString(randomUuid()))} title="Generate a new UUID">
            New
          </button>
        </>
      )
    case 'binary':
      if (!small) return <BinaryInput text={text} onChange={onChange} />
      return <input className={cls} aria-label={label} value={text} placeholder={placeholder ?? "BinData(0, 'base64')"} onChange={(e) => onChange(e.target.value)} onKeyDown={key} />
    case 'timestamp':
      if (!small) return <TimestampInput text={text} onChange={onChange} onKeyDown={key} />
      return <input className={cls} aria-label={label} value={text} placeholder={placeholder ?? 'seconds, counter'} onChange={(e) => onChange(e.target.value)} onKeyDown={key} />
    case 'code':
      return <textarea className={cls} aria-label={label} rows={small ? 2 : 8} spellCheck={false} value={text} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
    case 'string':
      if (multiline || text.includes('\n'))
        return <textarea className={cls} aria-label={label} rows={small ? 2 : 6} value={text} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
      return <input className={cls} aria-label={label} value={text} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} onKeyDown={key} />
    default:
      return <input className={cls} aria-label={label} value={text} placeholder={placeholder ?? (type === 'regex' ? '/pattern/flags' : '')} onChange={(e) => onChange(e.target.value)} onKeyDown={key} />
  }
}
