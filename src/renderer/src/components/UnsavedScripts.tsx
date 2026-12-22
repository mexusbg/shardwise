import { useId } from 'react'
import type { ReactElement } from 'react'
import type { PlaygroundTab } from '../state/store'
import { Modal, openModal } from './Modal'

export type UnsavedAnswer = 'save' | 'discard' | 'cancel'

/** Asked before closing playgrounds with edits that are in no file. */
export const askUnsavedScripts = (scripts: readonly PlaygroundTab[]): Promise<UnsavedAnswer> => openModal<UnsavedAnswer>((close) => <Ask scripts={scripts} close={close} />)

function Ask({ scripts, close }: { scripts: readonly PlaygroundTab[]; close: (a: UnsavedAnswer) => void }): ReactElement {
  const id = useId()
  const one = scripts.length === 1
  return (
    <Modal
      title={one ? 'Save the script?' : `Save ${scripts.length} scripts?`}
      icon="warn"
      width={480}
      kind="unsaved-scripts"
      role="alertdialog"
      describedBy={id}
      onClose={() => close('cancel')}
      footer={
        <>
          <button className="btn danger" onClick={() => close('discard')}>
            Close without saving
          </button>
          <span className="spacer" />
          <button className="btn" autoFocus onClick={() => close('cancel')}>
            Cancel
          </button>
          <button className="btn primary" onClick={() => close('save')}>
            Save and close
          </button>
        </>
      }
    >
      <div id={id} style={{ lineHeight: 1.55 }}>
        {one ? (
          <>
            <b>{scripts[0].label ?? scripts[0].title}</b> has changes that are not saved.
          </>
        ) : (
          <>
            These scripts have changes that are not saved:
            <ul className="drop-list">
              {scripts.map((t) => (
                <li key={t.id}>{t.label ?? t.title}</li>
              ))}
            </ul>
          </>
        )}
      </div>
    </Modal>
  )
}
