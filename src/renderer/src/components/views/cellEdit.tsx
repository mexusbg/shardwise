import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { shellText } from '@shared/bsonValue'
import { api } from '../../lib/api'
import { indexOfId } from '../../state/queryActions'
import { getTab, toast } from '../../state/store'
import type { QueryTab } from '../../state/store'
import { editTarget, GONE, saveInPlace } from '../editing/dialogs'
import type { EditTarget } from '../editing/dialogs'
import { Modal, openModal } from '../Modal'
import { editTextValue } from './CellEditor'

/**
 * A value being edited in its cell. It belongs to the document it was opened on, not to a row: the page can be read
 * again while the user types.
 */
export interface CellEdit extends EditTarget {
  path: string
  initial: string
  /** What is typed; changes without a new drawing, so that an editor drawn elsewhere goes on with it. */
  text: string
  isText: boolean
  /** Open in the large text box instead of the cell. */
  box: boolean
}

const MOVED = 'The page was read again while you were typing, and this value is not on it any more. What you typed is not saved.'

export interface CellEditing {
  edit: CellEdit | null
  /** Where the document is now; -1 when nothing is edited. */
  row: number
  start: (docIndex: number, path: string, initial: string, isText: boolean) => void
  /** Null = cancelled. */
  finish: (text: string | null) => void
  expand: () => void
}

/** `shown`: whether the view draws the value at this row and path. `after`: when the editor is closed. */
export function useCellEdit(tab: QueryTab, shown: (row: number, path: string) => boolean, after?: () => void): CellEditing {
  const [edit, setEdit] = useState<CellEdit | null>(null)
  const latest = useRef<CellEdit | null>(null)
  const put = (e: CellEdit | null): void => {
    latest.current = e
    setEdit(e)
  }
  const found = edit ? indexOfId(tab, edit.doc._id) : -1
  const row = edit && found >= 0 && shown(found, edit.path) ? found : -1

  const commit = async (e: CellEdit, text: string): Promise<void> => {
    const r = await saveInPlace(tab.id, e, e.path, text)
    if (typeof r === 'object') keepText(tab.id, e, text, r.failed)
  }
  const finish = (text: string | null): void => {
    const e = latest.current
    if (!e) return
    put(null)
    after?.()
    if (text !== null) void commit(e, text)
  }
  const expand = async (): Promise<void> => {
    const e = latest.current
    if (!e || e.box) return
    const boxed = { ...e, box: true }
    put(boxed)
    const text = await editTextValue(e.path, e.text, e.initial)
    // A one-line input would drop the line breaks, so such a value has no editor in the cell to go back to.
    if (text === null && !isMultiline(e)) return put({ ...e, box: false })
    put(null)
    after?.()
    if (text !== null) await commit(boxed, text)
  }
  const start = (docIndex: number, path: string, initial: string, isText: boolean): void => {
    const e = { ...editTarget(tab, docIndex), path, initial, text: initial, isText, box: false }
    put(e)
    if (isMultiline(e)) void expand()
  }

  const stray = !!edit && !edit.box && row < 0
  useEffect(() => {
    const e = latest.current
    if (!stray || !e) return
    put(null)
    if (e.text !== e.initial) keepText(tab.id, e, e.text, MOVED)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stray])
  // The view goes away, e.g. because the page is empty now. (Leaving the cell with the mouse has saved it before.)
  useEffect(() => {
    return () => {
      const e = latest.current
      if (e && !e.box && e.text !== e.initial && getTab(tab.id)) keepText(tab.id, e, e.text, MOVED)
    }
  }, [tab.id])

  return { edit, row, start, finish, expand: () => void expand() }
}

const isMultiline = (e: CellEdit): boolean => e.isText && /[\r\n]/.test(e.initial)

/** Text that could not be saved stays on the screen until the user has done something with it. */
function keepText(tabId: string, target: EditTarget & { path: string }, text: string, why: string): void {
  void openModal<void>((close) => <KeptText tabId={tabId} target={target} typed={text} why={why} close={() => close()} />)
}

export function KeptText({ tabId, target, typed, why: first, close }: { tabId: string; target: EditTarget & { path: string }; typed: string; why: string; close: () => void }): ReactElement {
  const [text, setText] = useState(typed)
  const [why, setWhy] = useState(first)
  const [copied, setCopied] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const save = async (): Promise<void> => {
    setBusy(true)
    const r = await saveInPlace(tabId, target, target.path, text)
    setBusy(false)
    if (typeof r === 'object') setWhy(r.failed)
    else if (r === 'saved') close()
  }
  return (
    <Modal
      title={`Not saved — ${target.path}`}
      icon="warn"
      width={620}
      onClose={close}
      dirty={text !== copied}
      footer={
        <>
          <button className="btn" onClick={close}>
            Discard
          </button>
          <button
            className="btn"
            onClick={() =>
              void api.copyText(text).then(() => {
                setCopied(text)
                toast('Copied', 'success')
              })
            }
          >
            Copy
          </button>
          {why !== GONE && (
            <button className="btn primary" disabled={busy || !getTab(tabId)} onClick={() => void save()}>
              Save to this document
            </button>
          )}
        </>
      }
    >
      <div role="alert" style={{ marginBottom: 8 }}>
        {why}
      </div>
      <div className="muted" style={{ marginBottom: 8 }}>
        Document with _id <span className="mono selectable">{shellText(target.doc._id)}</span>, field <span className="mono selectable">{target.path}</span>
      </div>
      <textarea className="input mono text-value-edit" style={{ height: 140 }} aria-label={`Typed value of ${target.path}`} autoFocus spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} />
    </Modal>
  )
}
