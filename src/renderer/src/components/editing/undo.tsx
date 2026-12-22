import type { UndoInfo } from '@shared/api'
import { errorText, toast, useStore } from '../../state/store'
import type { QueryTab } from '../../state/store'
import { refreshPage } from '../../state/queryActions'
import { changesApi } from '../changes/changesClient'
import { confirmDialog } from '../Modal'

const plural = (n: number): string => `${n.toLocaleString()} document${n === 1 ? '' : 's'}`

/** Where the write happened. With the id of a tab, its page is read again after an undo. */
type Place = Pick<QueryTab, 'connId' | 'db' | 'coll'> & { id?: string }

/** Says that a write is done, with Undo when Change History recorded it, else that it cannot be undone. */
export function doneToast(tab: Place, text: string, undo: UndoInfo | undefined, changed = 1): void {
  if (!changed) return toast(text, 'success')
  const batchId = undo?.batchId
  if (!batchId) return toast(`${text}. Not in Change History, so it cannot be undone.`, 'success')
  toast(text, 'success', { label: 'Undo', onClick: () => void undoWrite(tab, batchId) })
}

/** Batches being undone, so that a second click does not start again. */
const undoing = new Set<string>()

async function undoWrite(tab: Place, batchId: string): Promise<void> {
  if (undoing.has(batchId)) return
  if (!useStore.getState().live[tab.connId]) return toast('Not undone: the connection was closed. Open it again and use Change History.', 'error')
  undoing.add(batchId)
  try {
    const plan = await changesApi.changesRestorePlan(tab.connId, { batchIds: [batchId] })
    if (!plan.documents) return toast('Nothing to undo: the documents are already as they were.', 'info')
    let force = false
    if (plan.conflicts.length) {
      force = await confirmDialog({
        title: 'Undo over newer changes?',
        message: (
          <>
            {plural(plan.conflicts.length)} of <b>{tab.db}.{tab.coll}</b> {plan.conflicts.length === 1 ? 'was' : 'were'} changed again since. Undo puts the older state back and drops the newer changes.
          </>
        ),
        confirmLabel: 'Undo anyway',
        danger: true
      })
      if (!force) return
    }
    const r = await changesApi.changesRestore(tab.connId, { batchIds: [batchId] }, force)
    if (tab.id && useStore.getState().tabs.some((t) => t.id === tab.id)) await refreshPage(tab.id)
    if (r.failed.length) toast(`Undo failed for ${plural(r.failed.length)}: ${r.failed[0].reason}`, 'error')
    if (r.restored) toast(`Undone: ${plural(r.restored)} restored`, 'success')
  } catch (e) {
    toast(`Not undone: ${errorText(e)}`, 'error')
  } finally {
    undoing.delete(batchId)
  }
}
