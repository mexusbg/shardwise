/** Focus helpers shared by dialogs, menus and the tree. */

const TABBABLE = 'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]'

const isShown = (el: HTMLElement): boolean => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'

/** Elements inside `root` that the Tab key stops at, in page order. */
export function tabbables(root: HTMLElement): HTMLElement[] {
  const all = [...root.querySelectorAll<HTMLElement>(TABBABLE)].filter((el) => el.tabIndex >= 0 && !el.matches(':disabled') && isShown(el))
  // Of a radio group Tab only reaches the chosen one (the first when none is chosen).
  return all.filter((el) => {
    if (!(el instanceof HTMLInputElement) || el.type !== 'radio' || !el.name || el.checked) return true
    const group = all.filter((x): x is HTMLInputElement => x instanceof HTMLInputElement && x.type === 'radio' && x.name === el.name)
    return !group.some((x) => x.checked) && group[0] === el
  })
}

/** Elements that take typed text (their own keys and native behaviour come first). */
export function isTextField(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false
  if (t.isContentEditable || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return true
  return t instanceof HTMLInputElement && !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file'].includes(t.type)
}

/** The focused element, or null when nothing in particular has the focus. */
export function focusedElement(): HTMLElement | null {
  const a = document.activeElement
  return a instanceof HTMLElement && a !== document.body ? a : null
}
