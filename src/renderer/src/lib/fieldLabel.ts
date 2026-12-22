import { useEffect, useId, useRef } from 'react'
import type { MouseEvent, RefObject } from 'react'

const CONTROLS = 'input, select, textarea'

const named = (el: Element): boolean => el.hasAttribute('aria-label') || !!el.closest('label') || (el.hasAttribute('aria-labelledby') && !(el as HTMLElement).dataset.labelled)

/**
 * Ties the label of a form row to the controls next to it, whatever they are: every field without a name of its own is
 * named by the label, plus the small word before it when there are several ("Timeouts (ms)" + "connect"); segmented
 * buttons become a named group. Clicking the label goes to the first control. The row keeps its simple markup.
 */
export function useFieldLabel<T extends HTMLElement>(): { box: RefObject<T | null>; labelId: string; onLabelClick: (e: MouseEvent) => void } {
  const box = useRef<T>(null)
  const id = useId()
  const labelId = `${id}-label`

  // After every render: rows show other controls depending on what is chosen.
  useEffect(() => {
    const el = box.current
    if (!el || !document.getElementById(labelId)?.textContent?.trim()) return
    el.querySelectorAll<HTMLElement>(CONTROLS).forEach((c, i) => {
      if (named(c)) return
      const word = c.previousElementSibling
      const own = word?.matches('span.faint') && /[a-z]/i.test(word.textContent ?? '') ? word : null
      if (own && !own.id) own.id = `${id}-w${i}`
      c.setAttribute('aria-labelledby', own ? `${labelId} ${own.id}` : labelId)
      c.dataset.labelled = ''
    })
    el.querySelectorAll<HTMLElement>('.segmented').forEach((g) => {
      if (g.hasAttribute('aria-label')) return
      g.setAttribute('role', 'group')
      g.setAttribute('aria-labelledby', labelId)
    })
  })

  const onLabelClick = (e: MouseEvent): void => {
    if ((e.target as Element).closest('button, a')) return
    box.current?.querySelector<HTMLElement>(`${CONTROLS}, .segmented button.on`)?.focus()
  }
  return { box, labelId, onLabelClick }
}
