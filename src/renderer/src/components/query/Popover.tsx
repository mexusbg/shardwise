import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '../Icon'
import './query.css'

interface Props {
  title: string
  icon: string
  /** The popover opens below this place; clicks on `anchor` do not close it (its button toggles). */
  anchor?: HTMLElement | null
  at?: { x: number; y: number }
  width: number
  close: () => void
  children: ReactNode
  footer?: ReactNode
}

/** Small panel below a button. Escape or a click elsewhere closes it, and the button gets the focus back. */
export function Popover({ title, icon, anchor, at, width, close, children, footer }: Props): ReactElement {
  const panel = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: 0, top: 0, maxHeight: 420 })

  useLayoutEffect(() => {
    const place = (): void => {
      const r = anchor?.getBoundingClientRect()
      const below = at?.y ?? (r ? r.bottom + 4 : 0)
      const left = Math.max(8, Math.min(at?.x ?? r?.left ?? 0, window.innerWidth - width - 8))
      // Too little room below: over the button as far as needed.
      const top = Math.max(8, Math.min(below, window.innerHeight - 260))
      setPos({ left, top, maxHeight: Math.min(480, window.innerHeight - top - 12) })
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [anchor, at?.x, at?.y, width])

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    const first = panel.current?.querySelector<HTMLElement>('[data-autofocus]') ?? panel.current
    first?.focus({ preventScroll: true })
    return () => {
      const now = document.activeElement
      if (!now || now === document.body || panel.current?.contains(now)) (anchor ?? before)?.focus({ preventScroll: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      const t = e.target as Node
      if (panel.current?.contains(t) || anchor?.contains(t)) return
      close()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || document.querySelector('.modal, .ctx')) return
      e.preventDefault()
      e.stopPropagation()
      close()
    }
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [anchor, close])

  return createPortal(
    <div ref={panel} className="q-pop" role="dialog" aria-label={title} tabIndex={-1} style={{ left: pos.left, top: pos.top, maxHeight: pos.maxHeight, width }}>
      <div className="q-pop-head">
        <Icon name={icon} size={14} />
        <b className="grow">{title}</b>
        <button className="btn ghost icon small" aria-label="Close" title="Close" onClick={close}>
          <Icon name="close" size={13} />
        </button>
      </div>
      <div className="q-pop-body">{children}</div>
      {footer && <div className="q-pop-foot">{footer}</div>}
    </div>,
    document.body
  )
}
