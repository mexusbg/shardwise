import { useEffect, useId, useRef, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { create } from 'zustand'
import { Icon } from './Icon'
import { isRecording, matches } from '../lib/commands'
import { focusedElement, tabbables } from '../lib/focus'

interface ModalEntry {
  id: number
  node: ReactNode
}

const useModals = create<{ stack: ModalEntry[] }>(() => ({ stack: [] }))
let seq = 0

/** Open a modal; resolves with the value passed to `close`. */
export function openModal<T>(render: (close: (v: T) => void) => ReactNode): Promise<T> {
  return new Promise<T>((resolve) => {
    const id = ++seq
    const close = (v: T): void => {
      useModals.setState((s) => ({ stack: s.stack.filter((m) => m.id !== id) }))
      resolve(v)
    }
    useModals.setState((s) => ({ stack: [...s.stack, { id, node: render(close) }] }))
  })
}

export function ModalHost(): ReactElement {
  const stack = useModals((s) => s.stack)
  return (
    <>
      {stack.map((m) => (
        <div key={m.id}>{m.node}</div>
      ))}
    </>
  )
}

/** What had the focus before each dialog opened, by dialog element. */
const openers = new WeakMap<Element, HTMLElement | null>()

/** Give the focus back to `opener`; when it went away with another dialog, to what had opened that one. */
function returnFocus(opener: HTMLElement | null): void {
  let el = opener
  while (el && !el.isConnected) {
    const dialog: Element | null = el.closest('.modal')
    el = dialog ? (openers.get(dialog) ?? null) : null
  }
  el?.focus({ preventScroll: true })
}

const isTopModal = (el: Element | null): boolean => {
  const all = document.querySelectorAll('.modal')
  return !!el && all[all.length - 1] === el
}

const FIRST_FIELD = 'input:not([type=checkbox]):not([type=radio]):not(:disabled), textarea:not(:disabled), select:not(:disabled)'

interface ModalProps {
  title: ReactNode
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  width?: number | string
  height?: number | string
  icon?: string
  /** Close on Escape (default true). */
  escape?: boolean
  /** Names the dialog in the page (data-modal), for code that checks which dialogs are open. */
  kind?: string
  /** Name for screen readers when the title holds more than text (default: the title). */
  label?: string
  /**
   * The dialog holds changes that closing would lose: Escape, a click outside and the close button then ask first.
   * A function is called at that moment. Buttons in the footer (Cancel, Save) close directly.
   */
  dirty?: boolean | (() => boolean)
  role?: 'dialog' | 'alertdialog'
  /** Id of the element with the message, read out when the dialog opens. */
  describedBy?: string
}

export function Modal({ title, onClose, children, footer, width = 520, height, icon, escape = true, kind, label, dirty = false, role = 'dialog', describedBy }: ModalProps): ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  const titleId = useId()
  // Read while rendering, before an autoFocus inside the dialog takes the focus.
  const [opener] = useState(focusedElement)
  const asking = useRef(false)

  const requestClose = async (): Promise<void> => {
    if (asking.current) return
    if (typeof dirty === 'function' ? dirty() : dirty) {
      asking.current = true
      const discard = await confirmDiscard()
      asking.current = false
      if (!discard) return
    }
    onClose()
  }
  const latest = useRef(requestClose)
  latest.current = requestClose

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!escape || isRecording() || !matches(e, 'dialog.close')) return
      // An open menu closes first.
      if (document.querySelector('.ctx')) return
      // Escape first closes an editor's find panel (Ctrl+F); the dialog stays open.
      if (e.target instanceof Element && e.target.closest('.cm-editor')?.querySelector('.cm-search')) return
      // Only the top-most modal reacts.
      if (!isTopModal(ref.current)) return
      e.stopPropagation()
      void latest.current()
    }
    // Tab stays inside the dialog. Listens after the widgets, so an editor that uses Tab itself keeps it.
    const onTab = (e: KeyboardEvent): void => {
      const box = ref.current
      if (e.key !== 'Tab' || e.ctrlKey || e.altKey || e.metaKey || e.defaultPrevented || !box || !isTopModal(box)) return
      const at = focusedElement()
      if (at?.closest('.cnp-backdrop')) return
      const list = tabbables(box)
      const first = list[0] ?? box
      const last = list[list.length - 1] ?? box
      const inside = !!at && box.contains(at)
      if (inside && at !== (e.shiftKey ? first : last) && !(at === box && e.shiftKey) && list.length) return
      e.preventDefault()
      ;(e.shiftKey ? last : first).focus()
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('keydown', onTab)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('keydown', onTab)
    }
  }, [escape])

  useEffect(() => {
    const box = ref.current
    if (!box) return
    openers.set(box, opener)
    let watch: MutationObserver | undefined
    if (!box.contains(document.activeElement)) {
      const field = box.querySelector<HTMLElement>(FIRST_FIELD)
      ;(field ?? box).focus()
      if (!field) {
        // The fields may arrive later (loaded data): focus the first one unless the user has moved on.
        watch = new MutationObserver(() => {
          if (document.activeElement !== box) return watch?.disconnect()
          const late = box.querySelector<HTMLElement>(FIRST_FIELD)
          if (!late) return
          watch?.disconnect()
          late.focus()
        })
        watch.observe(box, { childList: true, subtree: true })
      }
    }
    return () => {
      watch?.disconnect()
      // Still in the page: React only re-runs its effects. Focus that is elsewhere by now stays there.
      if (!box.isConnected && !focusedElement()) returnFocus(opener)
    }
  }, [opener])

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && void requestClose()}>
      <div
        className="modal"
        ref={ref}
        style={{ width, height }}
        role={role}
        aria-modal
        aria-label={label}
        aria-labelledby={label ? undefined : titleId}
        aria-describedby={describedBy}
        tabIndex={-1}
        data-modal={kind}
      >
        <div className="modal-head">
          {icon && <Icon name={icon} />}
          <span className="grow ellipsis" id={titleId}>
            {title}
          </span>
          <button className="btn ghost icon small" onClick={() => void requestClose()} title="Close" aria-label="Close">
            <Icon name="close" size={14} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  )
}

interface ConfirmOptions {
  title: string
  message: ReactNode
  confirmLabel?: string
  cancelLabel?: string
  /** The confirmed action deletes or overwrites something: Cancel has the focus. */
  danger?: boolean
}

function ConfirmBody({ title, message, confirmLabel, cancelLabel, danger, onDone }: ConfirmOptions & { onDone: (ok: boolean) => void }): ReactElement {
  const id = useId()
  return (
    <Modal
      title={title}
      onClose={() => onDone(false)}
      width={460}
      icon={danger ? 'warn' : undefined}
      role={danger ? 'alertdialog' : 'dialog'}
      describedBy={id}
      footer={
        <>
          <button className="btn" autoFocus={danger} onClick={() => onDone(false)}>
            {cancelLabel ?? 'Cancel'}
          </button>
          <button className={`btn ${danger ? 'danger solid' : 'primary'}`} autoFocus={!danger} onClick={() => onDone(true)}>
            {confirmLabel ?? 'OK'}
          </button>
        </>
      }
    >
      <div style={{ lineHeight: 1.55 }} className="selectable" id={id}>
        {message}
      </div>
    </Modal>
  )
}

export function confirmDialog(o: ConfirmOptions): Promise<boolean> {
  return openModal<boolean>((close) => <ConfirmBody {...o} onDone={close} />)
}

/** "Discard your changes?"; true = discard. Used by dialogs with `dirty`. */
export function confirmDiscard(message: ReactNode = 'Your changes in this dialog are not saved.'): Promise<boolean> {
  return confirmDialog({ title: 'Discard changes?', message, confirmLabel: 'Discard', cancelLabel: 'Keep editing', danger: true })
}

interface PromptOptions {
  title: string
  label: string
  initial?: string
  placeholder?: string
  confirmLabel?: string
  validate?: (v: string) => string | null
  /** Shown above the field. */
  message?: ReactNode
  /** The confirmed action deletes something (typed confirmations). */
  danger?: boolean
}

function PromptBody({ title, label, initial = '', placeholder, confirmLabel, validate, message, danger, onDone }: PromptOptions & { onDone: (v: string | null) => void }): ReactElement {
  const id = useId()
  const [v, setV] = useState(initial)
  const err = validate?.(v) ?? null
  const submit = (): void => {
    if (!err) onDone(v)
  }
  return (
    <Modal
      title={title}
      onClose={() => onDone(null)}
      width={440}
      icon={danger ? 'warn' : undefined}
      describedBy={message ? `${id}-message` : undefined}
      footer={
        <>
          <button className="btn" onClick={() => onDone(null)}>
            Cancel
          </button>
          <button className={`btn ${danger ? 'danger solid' : 'primary'}`} disabled={!!err} onClick={submit}>
            {confirmLabel ?? 'OK'}
          </button>
        </>
      }
    >
      <div className="col">
        {message && (
          <div style={{ lineHeight: 1.55 }} className="selectable" id={`${id}-message`}>
            {message}
          </div>
        )}
        <label className="muted" htmlFor={id}>
          {label}
        </label>
        <input
          id={id}
          className={`input ${err && v ? 'invalid' : ''}`}
          value={v}
          placeholder={placeholder}
          aria-invalid={!!err && !!v}
          aria-describedby={err && v ? `${id}-error` : undefined}
          onChange={(e) => setV(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && submit()}
          onFocus={(e) => e.target.select()}
        />
        {err && v && (
          <div className="error-text" id={`${id}-error`}>
            {err}
          </div>
        )}
      </div>
    </Modal>
  )
}

export function promptDialog(o: PromptOptions): Promise<string | null> {
  return openModal<string | null>((close) => <PromptBody {...o} onDone={close} />)
}
