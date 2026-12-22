import type { ReactElement } from 'react'
import type { SharedInput, SharedPutResult } from '@shared/sharedApi'
import { api } from '../../lib/api'
import { fmtDateTime } from '../../lib/datetime'
import { errorText, saveSettings, toast, useStore } from '../../state/store'
import { CodeEditor } from '../CodeEditor'
import { Modal, openModal, promptDialog } from '../Modal'

type Conflict = Extract<SharedPutResult, { state: 'conflict' }>
type Choice = 'theirs' | 'mine' | 'rename'

/** Lets the user pick the shared folder; false when cancelled. */
export async function chooseSharedFolder(): Promise<boolean> {
  try {
    const picked = await api.openFile({ title: 'Shared folder of your team', directory: true })
    if (!picked?.[0]) return false
    await saveSettings({ sharedFolder: picked[0] })
    return true
  } catch (e) {
    toast(errorText(e), 'error')
    return false
  }
}

/** Both versions next to each other; nothing is written before a choice. */
export function ConflictDialog({ c, onDone }: { c: Conflict; onDone: (v: Choice) => void }): ReactElement {
  return (
    <Modal
      title="Another Version Is in the Shared Folder"
      icon="warn"
      width={860}
      onClose={() => onDone('theirs')}
      footer={
        <>
          <button className="btn danger" onClick={() => onDone('mine')}>
            Replace theirs with mine
          </button>
          <span className="spacer" />
          <button className="btn" onClick={() => onDone('rename')}>
            Share mine under another name…
          </button>
          <button className="btn primary" autoFocus onClick={() => onDone('theirs')}>
            Keep theirs
          </button>
        </>
      }
    >
      <p>
        <span className="mono selectable">{c.path}</span> was changed on {fmtDateTime(c.modifiedAt)} and differs from what you are sharing. Nothing was written.
      </p>
      <div className="sh-conflict">
        <div>
          <b>In the folder</b>
          <CodeEditor value={c.theirs} readOnly className="sh-conflict-text" />
        </div>
        <div>
          <b>Yours</b>
          <CodeEditor value={c.mine} readOnly className="sh-conflict-text" />
        </div>
      </div>
    </Modal>
  )
}

/** Puts an item into the shared folder, asking for the folder and about other versions. True when it is there now. */
export async function shareItem(item: SharedInput): Promise<boolean> {
  if (!useStore.getState().settings.sharedFolder && !(await chooseSharedFolder())) return false
  let input = item
  let replace: string | undefined
  try {
    for (;;) {
      const r = await api.sharedPut(input, replace)
      if (r.state === 'same') {
        toast(`Already shared: ${r.path}`)
        return true
      }
      if (r.state === 'saved') {
        toast(`Shared as ${r.path}${r.leftOut.length ? `. Left out: ${r.leftOut.join(', ')}` : ''}`, 'success')
        return true
      }
      const choice = await openModal<Choice>((close) => <ConflictDialog c={r} onDone={close} />)
      if (choice === 'theirs') return false
      if (choice === 'mine') {
        // Agrees to replace the version that was shown; a newer one asks again.
        replace = r.rev
        continue
      }
      if (input.kind === 'connection') {
        toast('Rename the connection first, then share it again')
        return false
      }
      const name = await promptDialog({ title: 'Share Under Another Name', label: 'Name', initial: input.name, confirmLabel: 'Share', validate: (v) => (v.trim() ? null : 'Enter a name') })
      if (!name) return false
      input = { ...input, name: name.trim() }
      replace = undefined
    }
  } catch (e) {
    toast(errorText(e), 'error')
    return false
  }
}
