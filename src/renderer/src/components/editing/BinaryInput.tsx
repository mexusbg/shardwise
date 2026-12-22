import { useId, useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import { Binary, bsonTypeOf, parseTyped, shellText } from '@shared/bsonValue'
import { fromBase64, fromHex, sizeText, toBase64, toHex } from '@shared/binaryText'
import { binaryBytes } from '@shared/uuid'
import { api } from '../../lib/api'
import { errorText, toast } from '../../state/store'
import './editing.css'

/** Larger values are only loaded from and saved to files: a text box with megabytes of hex helps nobody. */
const MAX_TYPED = 64 * 1024

function read(text: string): Binary | null {
  try {
    return parseTyped(text, 'binary') as Binary
  } catch {
    return null
  }
}

/** Editor of a binary value. `text` is its shell syntax; it is empty while the typed bytes are not valid. */
export function BinaryInput({ text, onChange }: { text: string; onChange: (text: string) => void }): ReactElement {
  const id = useId()
  const value = useMemo(() => read(text), [text])
  const [format, setFormat] = useState<'hex' | 'base64'>('hex')
  const [draft, setDraft] = useState<string | null>(null)
  const [subtype, setSubtype] = useState(value?.sub_type ?? 0)
  const bytes = value && binaryBytes(value)
  const large = !!bytes && bytes.length > MAX_TYPED
  const shown = draft ?? (bytes && !large ? (format === 'hex' ? toHex(bytes) : toBase64(bytes)) : '')

  const emit = (b: Uint8Array | null, sub: number): void => onChange(b ? shellText(new Binary(b, sub)) : '')
  const type = (s: string): void => {
    setDraft(s)
    emit(format === 'hex' ? fromHex(s) : fromBase64(s), subtype)
  }
  const load = async (): Promise<void> => {
    try {
      const path = (await api.openFile({ title: 'Load binary value' }))?.[0]
      if (!path) return
      setDraft(null)
      emit(binaryBytes(await api.readBinaryFile(path)), subtype)
    } catch (e) {
      toast(errorText(e), 'error')
    }
  }
  const save = async (): Promise<void> => {
    if (!value) return
    try {
      const path = await api.saveFile({ title: 'Save binary value', defaultPath: 'value.bin' })
      if (!path) return
      await api.writeBinaryFile(path, value)
      toast(`Saved to ${path}`, 'success')
    } catch (e) {
      toast(errorText(e), 'error')
    }
  }

  return (
    <div className="bin-edit grow">
      <div className="edit-row">
        <div className="segmented small" role="group" aria-label="Show bytes as">
          {(['hex', 'base64'] as const).map((f) => (
            <button
              key={f}
              className={format === f ? 'on' : ''}
              aria-pressed={format === f}
              disabled={!value}
              title={value ? undefined : 'Correct the bytes first'}
              onClick={() => {
                setFormat(f)
                setDraft(null)
              }}
            >
              {f === 'hex' ? 'Hex' : 'Base64'}
            </button>
          ))}
        </div>
        <label className="edit-row" htmlFor={`${id}-sub`}>
          Subtype
          <input
            id={`${id}-sub`}
            className="input mono sub"
            inputMode="numeric"
            value={subtype}
            onChange={(e) => {
              const n = Math.min(255, Number(e.target.value.replace(/\D/g, '')))
              setSubtype(n)
              if (bytes) emit(bytes, n)
            }}
          />
        </label>
        <span className="spacer" />
        <button className="btn small" onClick={() => void load()}>
          Load from file…
        </button>
        <button className="btn small" disabled={!bytes?.length} onClick={() => void save()}>
          Save to file…
        </button>
      </div>
      {large ? (
        <div className="notice">Too large to edit as text. Load another file to replace it.</div>
      ) : (
        <textarea className={`input mono ${value ? '' : 'invalid'}`} rows={6} spellCheck={false} aria-label={`Bytes as ${format}`} aria-invalid={!value} value={shown} onChange={(e) => type(e.target.value)} />
      )}
      <span className="edit-note">{value ? `${sizeText(bytes!.length)}${bsonTypeOf(value) === 'uuid' ? ', stored as a UUID' : ''}` : `Not valid ${format === 'hex' ? 'hex (two digits per byte)' : 'base64'}`}</span>
    </div>
  )
}
