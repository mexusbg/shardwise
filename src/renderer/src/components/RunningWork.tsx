import { useId } from 'react'
import type { ReactElement } from 'react'
import { Modal, openModal } from './Modal'

export type RunningAnswer = 'cancel' | 'stop' | 'goOn'

/** Asked before closing tabs (`tab`), or a connection (`connection`, which their jobs cannot go on without). */
export const askRunningWork = (titles: readonly string[], closing: 'tab' | 'connection'): Promise<RunningAnswer> => openModal<RunningAnswer>((close) => <Ask titles={titles} closing={closing} close={close} />)

function Ask({ titles, closing, close }: { titles: readonly string[]; closing: 'tab' | 'connection'; close: (a: RunningAnswer) => void }): ReactElement {
  const id = useId()
  const one = titles.length === 1
  const it = one ? 'it' : 'them'
  return (
    <Modal
      title={one ? 'A sync is still running' : `${titles.length} syncs are still running`}
      icon="warn"
      width={520}
      kind="running-work"
      role="alertdialog"
      describedBy={id}
      onClose={() => close('cancel')}
      footer={
        <>
          <button className="btn danger" onClick={() => close('stop')}>
            {closing === 'tab' ? `Stop ${it} and close` : `Stop ${it} and disconnect`}
          </button>
          <span className="spacer" />
          <button className="btn" autoFocus onClick={() => close('cancel')}>
            Cancel
          </button>
          {closing === 'tab' && (
            <button className="btn primary" onClick={() => close('goOn')}>
              Close and let {it} finish
            </button>
          )}
        </>
      }
    >
      <div id={id} style={{ lineHeight: 1.55 }}>
        <ul className="drop-list">
          {titles.map((t, i) => (
            <li key={i}>{t}</li>
          ))}
        </ul>
        Stopping leaves {it} half done: what has been written so far stays.
        {closing === 'tab' ? ' If you let it go on, you can follow it in the status bar.' : ' It needs this connection.'}
      </div>
    </Modal>
  )
}
