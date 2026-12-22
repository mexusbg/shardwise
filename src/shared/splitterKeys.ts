/** What a key does on a splitter that has the focus: the new value, or null when the key is not one of its keys. */
export interface SplitterRange {
  value: number
  min: number
  max: number
  /** One arrow press; PageUp and PageDown move five times as far. */
  step: number
  /** The splitter lies between left and right (moved with Left / Right) or between top and bottom (Up / Down). */
  between: 'columns' | 'rows'
  /** The value is the size of the part after the splitter, so moving it forward makes the value smaller. */
  after?: boolean
}

export function splitterKey(key: string, r: SplitterRange): number | null {
  const [back, forward] = r.between === 'columns' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown']
  const dir = r.after ? -1 : 1
  const clamp = (v: number): number => Math.min(r.max, Math.max(r.min, v))
  switch (key) {
    case back:
      return clamp(r.value - dir * r.step)
    case forward:
      return clamp(r.value + dir * r.step)
    case 'PageUp':
      return clamp(r.value - dir * r.step * 5)
    case 'PageDown':
      return clamp(r.value + dir * r.step * 5)
    case 'Home':
      return r.after ? r.max : r.min
    case 'End':
      return r.after ? r.min : r.max
  }
  return null
}
