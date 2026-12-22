import type { ReactElement, ReactNode } from 'react'
import { api } from '../../lib/api'
import { useFieldLabel } from '../../lib/fieldLabel'

export function Field({ label, children, top }: { label: string; children: ReactNode; top?: boolean }): ReactElement {
  const { box, labelId, onLabelClick } = useFieldLabel<HTMLDivElement>()
  return (
    <div className={`field ${top ? 'top' : ''}`}>
      <label id={labelId} onClick={onLabelClick}>
        {label}
      </label>
      <div className="row" ref={box}>
        {children}
      </div>
    </div>
  )
}

export function FilePicker({ value, onChange, filters, placeholder }: { value?: string; onChange: (v: string) => void; filters?: { name: string; extensions: string[] }[]; placeholder?: string }): ReactElement {
  return (
    <>
      <input className="input grow" value={value ?? ''} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
      <button
        className="btn"
        onClick={async () => {
          const r = await api.openFile({ filters })
          if (r?.[0]) onChange(r[0])
        }}
      >
        Browse…
      </button>
    </>
  )
}
