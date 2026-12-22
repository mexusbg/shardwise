import { useState } from 'react'
import type { ReactElement } from 'react'
import { MARK_COLORS, markKey, NOTE_LIMIT } from '@shared/marks'
import type { MarkTarget } from '@shared/marks'
import { saveMark, useMarks } from '../../state/marks'
import { errorText, useStore } from '../../state/store'
import { Modal, openModal } from '../Modal'
import { FormRow, Message } from './parts'

function MarkBody({ target, close }: { target: MarkTarget; close: () => void }): ReactElement {
  const old = useMarks.getState().marks[markKey(target)]
  const [color, setColor] = useState(old?.color ?? '')
  const [note, setNote] = useState(old?.note ?? '')
  const [error, setError] = useState<string | null>(null)
  const dirty = color !== (old?.color ?? '') || note !== (old?.note ?? '')
  const save = async (): Promise<void> => {
    try {
      await saveMark({ ...target, color: color || undefined, note })
      close()
    } catch (e) {
      setError(errorText(e))
    }
  }
  return (
    <Modal
      title={`Colour and note of ${target.coll ?? target.db}`}
      icon="bookmark"
      width={520}
      dirty={dirty}
      onClose={close}
      footer={
        <>
          <span className="muted">Kept in Shardwise, not on the server</span>
          <span className="spacer" />
          <button className="btn" onClick={close}>
            Cancel
          </button>
          <button className="btn primary" disabled={!dirty} onClick={() => void save()}>
            Save
          </button>
        </>
      }
    >
      <div className="obj-form">
        <FormRow label="Colour">
          <div className="obj-colors" role="group" aria-label="Colour">
            {MARK_COLORS.map(([c, name]) => (
              <button key={name} type="button" className="obj-color" style={{ background: c || 'transparent' }} title={name} aria-label={name} aria-pressed={color === c} onClick={() => setColor(c)} />
            ))}
          </div>
        </FormRow>
        <FormRow label="Note" top>
          <textarea className="input obj-note" rows={4} maxLength={NOTE_LIMIT} value={note} onChange={(e) => setNote(e.target.value)} />
        </FormRow>
        {error && <Message kind="error">Not saved: {error}</Message>}
      </div>
    </Modal>
  )
}

/** Colour and note of a database, or of a collection when `coll` is given. */
export function markDialog(connId: string, db: string, coll?: string): void {
  const configId = useStore.getState().live[connId]?.configId
  if (configId) void openModal<void>((close) => <MarkBody target={{ configId, db, coll }} close={() => close()} />)
}
