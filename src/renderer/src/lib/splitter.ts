import type { KeyboardEvent } from 'react'
import { splitterKey } from '@shared/splitterKeys'
import type { SplitterRange } from '@shared/splitterKeys'

interface SplitterA11y {
  role: 'separator'
  tabIndex: 0
  'aria-label': string
  'aria-orientation': 'vertical' | 'horizontal'
  'aria-valuenow': number
  'aria-valuemin': number
  'aria-valuemax': number
  onKeyDown: (e: KeyboardEvent) => void
}

/** Props that make a drag splitter usable from the keyboard (arrow keys, Page keys, Home and End). */
export function splitterProps(o: SplitterRange & { label: string; onChange: (v: number) => void }): SplitterA11y {
  // Fractions are announced as percent, sizes in pixels as they are.
  const shown = (v: number): number => Math.round(o.max <= 1 ? v * 100 : v)
  return {
    role: 'separator',
    tabIndex: 0,
    'aria-label': o.label,
    'aria-orientation': o.between === 'columns' ? 'vertical' : 'horizontal',
    'aria-valuenow': shown(o.value),
    'aria-valuemin': shown(o.min),
    'aria-valuemax': shown(o.max),
    onKeyDown: (e) => {
      if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return
      const next = splitterKey(e.key, o)
      if (next === null) return
      e.preventDefault()
      e.stopPropagation()
      if (next !== o.value) o.onChange(next)
    }
  }
}
