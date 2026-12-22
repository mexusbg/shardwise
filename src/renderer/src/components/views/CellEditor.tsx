import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { Modal, openModal } from '../Modal'
import { Icon } from '../Icon'
import type { CellEdit } from './cellEdit'

function TextValueDialog({ title, initial, saved, close }: { title: string; initial: string; saved: string; close: (v: string | null) => void }): ReactElement {
  const [text, setText] = useState(initial)
  const lines = text ? text.split('\n').length : 0
  return (
    <Modal
      title={`Edit Value — ${title}`}
      icon="edit"
      width={760}
      onClose={() => close(null)}
      dirty={text !== saved}
      footer={
        <>
          <span className="faint grow" style={{ fontSize: 12 }}>
            {text.length.toLocaleString()} characters · {lines.toLocaleString()} {lines === 1 ? 'line' : 'lines'} · Ctrl+Enter saves
          </span>
          <button className="btn" onClick={() => close(null)}>
            Cancel
          </button>
          <button className="btn primary" onClick={() => close(text)}>
            Save
          </button>
        </>
      }
    >
      <textarea
        className="input mono text-value-edit"
        autoFocus
        spellCheck={false}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault()
            close(text)
          }
        }}
      />
    </Modal>
  )
}

/** A string value in a large multi-line text box; null when cancelled. `saved`: closing asks when the text differs from it. */
export function editTextValue(title: string, initial: string, saved = initial): Promise<string | null> {
  return openModal<string | null>((close) => <TextValueDialog title={title} initial={initial} saved={saved} close={close} />)
}

/**
 * Inline editor of a table or list cell. Strings get a button (and Shift+Enter) that opens them in a large text box;
 * multi-line strings are only edited there. What is typed is kept in `edit`, see cellEdit.tsx.
 */
export function CellEditor({ edit, onDone, onExpand }: { edit: CellEdit; onDone: (text: string | null) => void; onExpand: () => void }): ReactElement {
  const [v, setV] = useState(edit.text)
  const done = useRef(false)
  const expanding = useRef(false)
  const finish = (text: string | null): void => {
    if (done.current) return
    done.current = true
    onDone(text)
  }
  const expand = (): void => {
    expanding.current = true
    onExpand()
  }
  useEffect(() => {
    if (!edit.box) expanding.current = false
  }, [edit.box])

  if (edit.box) return <span className="faint">Editing…</span>
  return (
    <span className="cell-edit-wrap">
      <input
        className="cell-edit"
        aria-label={edit.path}
        autoFocus
        value={v}
        onFocus={(e) => {
          // Going on after the page was read again: the next key must not replace what was typed.
          if (v === edit.initial) e.target.select()
          else e.target.setSelectionRange(v.length, v.length)
        }}
        onChange={(e) => {
          edit.text = e.target.value
          setV(e.target.value)
        }}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter' && e.shiftKey && edit.isText) {
            e.preventDefault()
            expand()
          } else if (e.key === 'Enter') finish(v)
          else if (e.key === 'Escape') finish(null)
        }}
        onBlur={() => {
          if (!expanding.current) finish(v)
        }}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      />
      {edit.isText && (
        <button
          className="cell-edit-more"
          title="Edit in a larger text box (Shift+Enter)"
          tabIndex={-1}
          // Keeps the focus in the input, so opening the text box does not first save the value.
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation()
            expand()
          }}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <Icon name="more" size={12} />
        </button>
      )}
    </span>
  )
}
