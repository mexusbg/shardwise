import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import type { CollectionInfo, UndoInfo } from '@shared/api'
import { countCollections, countText, emptyCollections } from '@shared/emptyCollections'
import type { EmptyCount } from '@shared/emptyCollections'
import { api } from '../../lib/api'
import { refreshPage } from '../../state/queryActions'
import { guardWrite, refreshCollections, toast, useStore } from '../../state/store'
import { historyWrites } from '../changes/changesClient'
import { withHistoryFallback } from '../editing/dialogs'
import { doneToast } from '../editing/undo'
import { Modal, openModal } from '../Modal'
import { TargetFacts } from '../objects/parts'

/** Collections that can be emptied: no views, and nothing the server keeps for itself. */
export const canEmpty = (c: Pick<CollectionInfo, 'name' | 'type'>): boolean => c.type !== 'view' && !c.name.startsWith('system.')

/** Deletes every document of the collections after one confirmation; indexes and options stay. */
export function emptyCollectionsDialog(connId: string, db: string, colls: string[]): void {
  if (!colls.length || !guardWrite(connId, 'Deletes')) return
  void openModal<void>((close) => <EmptyBody connId={connId} db={db} colls={colls} onDone={() => close()} />)
}

function EmptyBody({ connId, db, colls, onDone }: { connId: string; db: string; colls: string[]; onDone: () => void }): ReactElement {
  const [counts, setCounts] = useState<EmptyCount[]>(() => colls.map((coll) => ({ coll, count: null, exact: false })))
  const [history, setHistory] = useState(true)
  const [running, setRunning] = useState<number | null>(null)
  const stop = useRef(false)
  const [stopping, setStopping] = useState(false)

  useEffect(() => {
    let gone = false
    void countCollections(colls, { estimate: (c) => api.estimatedCount(connId, db, c), exact: (c) => api.count(connId, db, c, {}) }, setCounts, () => gone)
    return () => {
      gone = true
    }
    // The dialog is opened for one fixed target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const exact = counts.every((c) => c.exact)
  const total = counts.reduce((n, c) => n + (c.count ?? 0), 0)
  const nothing = exact && total === 0

  const run = async (): Promise<void> => {
    if (running !== null) return
    setRunning(0)
    let undo: UndoInfo | undefined
    const r = await emptyCollections(
      colls,
      async (coll) => {
        const d = await withHistoryFallback((o) => historyWrites.deleteDocuments(connId, db, coll, { kind: 'all' }, history ? o : { ...o, skipHistory: true }))
        undo = d?.undo
        return d && d.deleted
      },
      { onStart: (_c, i) => setRunning(i), stopped: () => stop.current }
    )
    onDone()
    const what = `${r.deleted.toLocaleString()} document${r.deleted === 1 ? '' : 's'} deleted from`
    if (colls.length === 1 && r.done.length) doneToast({ connId, db, coll: colls[0] }, `${what} ${db}.${colls[0]}`, undo, r.deleted)
    else if (r.done.length) toast(`${what} ${r.done.length === 1 ? `${db}.${r.done[0]}` : `${r.done.length} collections of ${db}`}`, 'success')
    if (r.failed.length) toast(`Not emptied: ${r.failed.map((f) => `${f.coll}: ${f.error}`).join('; ')}`, 'error')
    if (r.skipped.length) toast(`Left as they were: ${r.skipped.join(', ')}`)
    if (!useStore.getState().live[connId]) return
    void refreshCollections(connId, db)
    for (const t of useStore.getState().tabs) if (t.kind === 'query' && t.connId === connId && t.db === db && r.done.includes(t.coll) && t.docs) void refreshPage(t.id)
  }

  const cancel = (): void => {
    if (running === null) return onDone()
    stop.current = true
    setStopping(true)
  }

  return (
    <Modal
      title={colls.length === 1 ? 'Delete all documents' : `Delete all documents of ${colls.length} collections`}
      icon="warn"
      role="alertdialog"
      width={520}
      kind="empty-collections"
      onClose={cancel}
      footer={
        <>
          {running !== null && (
            <span className="muted" role="status">
              {stopping ? `Stopping after ${colls[running]}…` : `Deleting from ${colls[running]}${colls.length > 1 ? ` (${running + 1} of ${colls.length})` : ''}…`}
            </span>
          )}
          <span className="spacer" />
          <button className="btn" autoFocus disabled={stopping || (running !== null && colls.length === 1)} onClick={cancel}>
            {running === null ? 'Cancel' : 'Stop'}
          </button>
          <button className="btn danger solid" disabled={running !== null || nothing} onClick={() => void run()}>
            {exact ? `Delete ${total.toLocaleString()} document${total === 1 ? '' : 's'}` : 'Delete all documents'}
          </button>
        </>
      }
    >
      <div>
        This deletes every document{colls.length === 1 ? '' : ' in these collections'}. Indexes, validation rules and options stay.
      </div>
      <TargetFacts connId={connId} db={db} coll={colls.length === 1 ? colls[0] : undefined}>
        <dt>Documents</dt>
        <dd aria-live="polite">{colls.length === 1 ? countText(counts[0]) : exact ? total.toLocaleString() : 'counting…'}</dd>
      </TargetFacts>
      {colls.length > 1 && (
        <div className="empty-list" tabIndex={0} role="region" aria-label="Collections">
          <table>
            <thead>
              <tr>
                <th>Collection</th>
                <th className="num">Documents</th>
              </tr>
            </thead>
            <tbody>
              {counts.map((c) => (
                <tr key={c.coll}>
                  <td className="mono">{c.coll}</td>
                  <td className="num" title={c.error}>
                    {countText(c)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <label className="obj-check">
        <input type="checkbox" checked={history} disabled={running !== null} onChange={(e) => setHistory(e.target.checked)} /> Record in Change History, so they can be restored
      </label>
    </Modal>
  )
}
