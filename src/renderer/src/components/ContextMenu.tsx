import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactElement } from 'react'
import { create } from 'zustand'
import { edgeItem, placeMenu, stepItem, tidyMenu, typedItem } from '@shared/menuNav'
import { TYPE_AHEAD_RESET_MS } from '@shared/typeAhead'
import { focusedElement, isTextField } from '../lib/focus'
import { Icon } from './Icon'

export type MenuItem =
  | { separator: true }
  | {
      label: string
      onClick?: () => void
      disabled?: boolean
      danger?: boolean
      shortcut?: string
      icon?: string
      submenu?: MenuItem[]
      /** Shown with a tick; leave out for items that are not a choice. */
      checked?: boolean
      /** Tooltip, e.g. why the item is disabled. */
      hint?: string
    }

type ActionItem = Exclude<MenuItem, { separator: true }>

interface MenuState {
  x: number
  y: number
  items: MenuItem[]
  /** Opened with the keyboard: the first item gets the focus. */
  keyboard: boolean
  /** Gets the focus back. */
  opener: HTMLElement | null
}

const useMenu = create<{ menu: MenuState | null }>(() => ({ menu: null }))

/** Menu events from a right click have button 2 (or Ctrl+click on a Mac); everything else came from the keyboard. */
const fromKeyboard = (e: MouseEvent): boolean => (e.type === 'contextmenu' ? e.button !== 2 && !e.ctrlKey : e.type === 'click' && e.detail === 0)

function open(x: number, y: number, items: MenuItem[], keyboard: boolean): void {
  // A menu opened from a menu item: the focus still goes back to where it was before the first one.
  const opener = useMenu.getState().menu?.opener ?? focusedElement()
  useMenu.setState({ menu: { x, y, items: tidyMenu(items), keyboard, opener } })
}

export function showMenu(e: ReactMouseEvent | MouseEvent, items: MenuItem[]): void {
  e.preventDefault()
  e.stopPropagation()
  const native = 'nativeEvent' in e ? e.nativeEvent : e
  const keyboard = fromKeyboard(native)
  // Enter or Space on a button has no mouse position: the menu opens below the button.
  if (keyboard && e.type === 'click' && e.currentTarget instanceof Element) {
    const r = e.currentTarget.getBoundingClientRect()
    return open(r.left, r.bottom + 4, items, true)
  }
  open(e.clientX, e.clientY, items, keyboard)
}

export function showMenuAt(x: number, y: number, items: MenuItem[], keyboard = false): void {
  open(x, y, items, keyboard)
}

function closeMenu(): void {
  const { menu } = useMenu.getState()
  if (!menu) return
  const at = focusedElement()
  // Before the menu leaves the page, and before the chosen action runs (a dialog remembers what had the focus).
  if (menu.opener?.isConnected && (!at || at.closest('.ctx'))) menu.opener.focus({ preventScroll: true })
  useMenu.setState({ menu: null })
}

/** Time to move diagonally into an open submenu across the items below its parent. */
const SUBMENU_SWITCH_MS = 140

interface ListProps {
  items: MenuItem[]
  x: number
  y: number
  keyboard: boolean
  /** Edges of the parent item, for a submenu. */
  parent?: { left: number; right: number }
  label?: string
  /** Back to the parent item (submenu only). */
  onBack?: () => void
  onEnter?: () => void
}

function MenuList({ items, x, y, keyboard, parent, label, onBack, onEnter }: ListProps): ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  const id = useId()
  const [pos, setPos] = useState({ x, y })
  const [active, setActive] = useState(-1)
  const [sub, setSub] = useState<{ index: number; y: number; left: number; right: number; keyboard: boolean } | null>(null)
  const typed = useRef({ text: '', at: 0 })
  const timer = useRef(0)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    setPos(placeMenu({ x, y }, r, { width: window.innerWidth, height: window.innerHeight }, parent))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [x, y, items, parent?.left, parent?.right])

  const rowOf = (i: number): HTMLElement | null => ref.current?.querySelector<HTMLElement>(`[data-index="${i}"]`) ?? null
  const focusItem = (i: number): void => {
    if (i < 0) return
    setActive(i)
    rowOf(i)?.focus()
  }

  // A submenu opened by hovering leaves the focus on its parent item until the mouse or a key goes in.
  useEffect(() => {
    if (keyboard) focusItem(edgeItem(items, 'first'))
    else if (!onBack) ref.current?.focus({ preventScroll: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const openSub = (i: number, byKeyboard: boolean): void => {
    const r = rowOf(i)?.getBoundingClientRect()
    if (r) setSub({ index: i, y: r.top - 5, left: r.left, right: r.right, keyboard: byKeyboard })
  }

  const activate = (i: number, byKeyboard: boolean): void => {
    const it = items[i] as ActionItem | undefined
    if (!it || 'separator' in it || it.disabled) return
    if (it.submenu) return openSub(i, byKeyboard)
    closeMenu()
    it.onClick?.()
  }

  const hover = (i: number, it: ActionItem): void => {
    window.clearTimeout(timer.current)
    const go = (): void => {
      focusItem(i)
      if (it.submenu && !it.disabled) openSub(i, false)
      else setSub(null)
    }
    if (sub && sub.index !== i) timer.current = window.setTimeout(go, SUBMENU_SWITCH_MS)
    else if (!sub) go()
  }

  const onKeyDown = (e: ReactKeyboardEvent): void => {
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return
    if (e.ctrlKey || e.metaKey || e.altKey) {
      // A shortcut: the menu gives way to it.
      closeMenu()
      return
    }
    e.preventDefault()
    e.stopPropagation()
    const it = items[active] as ActionItem | undefined
    const move = (i: number): void => {
      setSub(null)
      focusItem(i)
    }
    switch (e.key) {
      case 'ArrowDown':
        return move(stepItem(items, active, 1))
      case 'ArrowUp':
        return move(stepItem(items, active, -1))
      case 'Home':
      case 'PageUp':
        return move(edgeItem(items, 'first'))
      case 'End':
      case 'PageDown':
        return move(edgeItem(items, 'last'))
      case 'ArrowRight':
        if (it?.submenu && !it.disabled) openSub(active, true)
        return
      case 'ArrowLeft':
        return onBack?.()
      case 'Escape':
        return onBack ? onBack() : closeMenu()
      case 'Tab':
        return closeMenu()
      case 'Enter':
        return activate(active, true)
    }
    if (e.key.length !== 1) return
    const now = Date.now()
    const text = now - typed.current.at < TYPE_AHEAD_RESET_MS ? typed.current.text + e.key : e.key
    if (text === ' ') return activate(active, true)
    typed.current = { text, at: now }
    const hit = typedItem(items, active, text)
    if (hit !== null) move(hit)
  }

  const subItem = sub ? (items[sub.index] as ActionItem | undefined) : undefined
  return (
    <>
      <div
        className="ctx"
        ref={ref}
        role="menu"
        aria-label={label}
        tabIndex={-1}
        style={{ left: pos.x, top: pos.y }}
        onMouseDown={(e) => e.stopPropagation()}
        onMouseEnter={onEnter}
        onKeyDown={onKeyDown}
        onContextMenu={(e) => (e.preventDefault(), e.stopPropagation())}
      >
        {items.map((it, i) =>
          'separator' in it ? (
            <div key={i} className="ctx-sep" role="separator" />
          ) : (
            <div
              key={i}
              id={`${id}-${i}`}
              data-index={i}
              role={it.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
              aria-checked={it.checked}
              aria-disabled={it.disabled || undefined}
              aria-haspopup={it.submenu ? 'menu' : undefined}
              aria-expanded={it.submenu ? sub?.index === i : undefined}
              tabIndex={-1}
              title={it.hint}
              className={`ctx-item ${it.disabled ? 'disabled' : ''} ${it.danger ? 'danger' : ''} ${sub?.index === i ? 'open' : ''}`}
              onMouseEnter={() => hover(i, it)}
              onMouseLeave={() => window.clearTimeout(timer.current)}
              onFocus={() => setActive(i)}
              onClick={() => activate(i, false)}
            >
              {it.icon || it.checked ? <Icon name={it.checked ? 'check' : it.icon!} size={14} /> : <span style={{ width: 14, flex: 'none' }} />}
              <span className="ctx-label">{it.label}</span>
              {it.shortcut && <span className="short">{it.shortcut}</span>}
              {it.submenu && (
                <span className="short">
                  <Icon name="chevronRight" size={12} />
                </span>
              )}
            </div>
          )
        )}
      </div>
      {sub && subItem?.submenu && (
        <MenuList
          key={`${sub.index}${sub.keyboard ? 'k' : ''}`}
          items={subItem.submenu}
          x={sub.right}
          y={sub.y}
          parent={{ left: sub.left, right: sub.right }}
          keyboard={sub.keyboard}
          label={subItem.label}
          onEnter={() => window.clearTimeout(timer.current)}
          onBack={() => {
            setSub(null)
            focusItem(sub.index)
          }}
        />
      )}
    </>
  )
}

/** The element a keyboard menu belongs to: the row a tree or list marks as current, the focused table cell, or the focused element. */
function menuTarget(): HTMLElement | null {
  const at = focusedElement()
  if (!at || isTextField(at) || at.closest('.ctx')) return null
  const current = at.getAttribute('aria-activedescendant')
  return (current && document.getElementById(current)) || at.querySelector<HTMLElement>('.cell-focus') || at
}

/** Shift+F10 and the Menu key: the same event a right click on the current element sends. */
function openAtFocus(): boolean {
  const el = menuTarget()
  if (!el) return false
  const r = el.getBoundingClientRect()
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 0, clientX: r.left + Math.min(r.width / 2, 28), clientY: r.bottom - 2 })
  return !el.dispatchEvent(event)
}

export function ContextMenuHost(): ReactElement | null {
  const menu = useMenu((s) => s.menu)

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey) return
      if (e.key !== 'ContextMenu' && !(e.key === 'F10' && e.shiftKey)) return
      if (openAtFocus()) e.preventDefault()
    }
    // The browser's own event for these keys comes from the focused element, not from its current row or cell.
    const onNative = (e: MouseEvent): void => {
      if (!e.isTrusted || !fromKeyboard(e)) return
      const inMenu = !!focusedElement()?.closest('.ctx')
      if (inMenu || openAtFocus()) {
        e.preventDefault()
        e.stopImmediatePropagation()
      }
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('contextmenu', onNative, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('contextmenu', onNative, true)
    }
  }, [])

  useEffect(() => {
    if (!menu) return
    const close = (): void => closeMenu()
    // Escape while the focus is outside the menu.
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || focusedElement()?.closest('.ctx')) return
      e.stopPropagation()
      closeMenu()
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('resize', close)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [menu])

  if (!menu) return null
  return <MenuList key={`${menu.x},${menu.y},${menu.items.length}`} items={menu.items} x={menu.x} y={menu.y} keyboard={menu.keyboard} />
}
