import * as React from 'react'
import type { ReactElement, ReactNode } from 'react'

/**
 * Runs one component or hook with its state and effects, without a browser or a DOM: only that component itself, what
 * it returns stays a tree of elements. Enough to press a button or to give it new props.
 */

type Cell = { value?: unknown; deps?: readonly unknown[]; cleanup?: void | (() => void) }
const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
const changed = (a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean => !a || !b || a.some((x, i) => !Object.is(x, b[i]))

export interface Mounted<T> {
  /** What the last run returned. */
  readonly out: T
  /** Runs it again, e.g. because props changed. */
  update: (render?: () => T) => void
  unmount: () => void
}

export function mount<T>(first: () => T): Mounted<T> {
  let render = first
  const cells: Cell[] = []
  let at = 0
  let out: T
  let busy = false
  let again = false
  let effects: (() => void)[] = []
  const cell = (init: () => unknown): Cell => (cells[at] ??= { value: init() })
  const next = (init: () => unknown): Cell => {
    const c = cell(init)
    at++
    return c
  }
  const effect = (run: () => void | (() => void), deps?: readonly unknown[]): void => {
    const c = next(() => undefined)
    if (!changed(c.deps, deps)) return
    c.deps = deps
    effects.push(() => {
      c.cleanup?.()
      c.cleanup = run()
    })
  }
  const memo = (make: () => unknown, deps?: readonly unknown[]): unknown => {
    const c = next(() => undefined)
    if (changed(c.deps, deps)) Object.assign(c, { value: make(), deps })
    return c.value
  }
  const dispatcher = {
    useState: (init: unknown) => {
      const c = next(() => (typeof init === 'function' ? (init as () => unknown)() : init))
      const set = (v: unknown): void => {
        const value = typeof v === 'function' ? (v as (x: unknown) => unknown)(c.value) : v
        if (Object.is(value, c.value)) return
        c.value = value
        update()
      }
      return [c.value, set]
    },
    useRef: (v: unknown) => next(() => ({ current: v })).value,
    useId: () => next(() => `id${at}`).value,
    useMemo: memo,
    useCallback: (f: unknown, deps?: readonly unknown[]) => memo(() => f, deps),
    useContext: (c: { _currentValue: unknown }) => c._currentValue,
    useEffect: effect,
    useLayoutEffect: effect
  }
  function update(): void {
    again = true
    if (busy) return
    busy = true
    while (again) {
      again = false
      at = 0
      const before = internals.H
      internals.H = dispatcher
      try {
        out = render()
      } finally {
        internals.H = before
      }
      const run = effects
      effects = []
      run.forEach((f) => f())
    }
    busy = false
  }
  update()
  return {
    get out() {
      return out
    },
    update: (r = render) => {
      render = r
      update()
    },
    unmount: () => cells.forEach((c) => c.cleanup?.())
  }
}

/** The component of an element, mounted with its props. */
export const mountElement = (el: ReactElement): Mounted<ReactNode> => mount(() => (el.type as (p: unknown) => ReactNode)(el.props))

type AnyProps = Record<string, unknown> & { children?: ReactNode }

/** Every element in a tree, also those in other props than `children` (a dialog's footer). */
export function elements(node: unknown): ReactElement<AnyProps>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<AnyProps>(node)) return []
  return [node, ...Object.values(node.props).flatMap((v) => (Array.isArray(v) || React.isValidElement(v) ? elements(v) : []))]
}

export function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return React.isValidElement<AnyProps>(node) ? textOf(node.props.children) : ''
}

export const button = (node: unknown, text: string): ReactElement<AnyProps> | undefined => elements(node).find((e) => e.type === 'button' && textOf(e).trim() === text)
export const press = (node: unknown, text: string): void => (button(node, text)!.props.onClick as (e: object) => void)({ stopPropagation: () => {}, preventDefault: () => {} })
