import { vi } from 'vitest'
import type { ReactElement } from 'react'

/**
 * Renders parts of the window to HTML without a browser. Effects do not run, so this shows markup only: a view as it
 * is before its first answer, a dialog as it opens. The test file has to mock zustand with `zustandForRender`.
 */

// Server rendering reads the initial state of a zustand store; the tests need the current one.
export const zustandForRender = (): object => {
  const make = (init: (set: (p: unknown) => void, get: () => unknown, api: unknown) => object): unknown => {
    let state: object = {}
    const subs = new Set<(s: object, prev: object) => void>()
    const api = {
      getState: () => state,
      setState: (p: unknown) => {
        const prev = state
        state = { ...state, ...(typeof p === 'function' ? p(state) : (p as object)) }
        subs.forEach((f) => f(state, prev))
      },
      subscribe: (f: (s: object, prev: object) => void) => (subs.add(f), () => subs.delete(f))
    }
    state = init(api.setState, api.getState, api)
    return Object.assign((pick: (s: object) => unknown = (s) => s) => pick(state), api)
  }
  return { create: (init?: never) => (init ? make(init) : make) }
}

// The tests are type-checked with the main process (no JSX, no DOM), so the renderer is loaded by path and typed there.
export const renderer = <T>(path: string): Promise<T> => import(/* @vite-ignore */ `../../src/renderer/src/${path}`) as Promise<T>

export interface Rendered {
  html: (el: ReactElement) => string
  h: typeof import('react').createElement
}

export async function startRenderer(): Promise<Rendered> {
  const listeners = { addEventListener: () => {}, removeEventListener: () => {} }
  const memory = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => void memory.set(k, v), removeItem: (k: string) => void memory.delete(k) })
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('document', { ...listeners, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, activeElement: null, body: null, hidden: false, documentElement: { dataset: {}, style: {} } })
  vi.stubGlobal('window', { ...listeners, innerWidth: 1400, innerHeight: 900, matchMedia: () => ({ matches: false, ...listeners }), bridge: { invoke: () => new Promise(() => {}), on: () => {}, platform: 'win32' }, localStorage: globalThis.localStorage })
  const h = (await import('react')).createElement
  const { renderToStaticMarkup } = await import('react-dom/server')
  return { html: renderToStaticMarkup, h }
}

/** Buttons and form fields without a name for screen readers. Fields in a form row get theirs from the row's label. */
export function unnamedControls(html: string): string[] {
  const out: string[] = []
  for (const m of html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)) {
    const text = m[2].replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]*>/g, '').trim()
    if (!text && !/aria-label=/.test(m[1])) out.push(m[0])
  }
  // Rows of forms: everything inside is named by useFieldLabel. Labels around a field name it too.
  const rest = html.replace(/<label\b[^>]*>(?:(?!<label)[\s\S])*?<\/label>/g, (l) => (/<(input|select|textarea)\b/.test(l) ? '' : l))
  for (const m of rest.matchAll(/<(input|select|textarea)\b([^>]*)>/g)) {
    if (/aria-label(ledby)?=/.test(m[2]) || /\bid="/.test(m[2])) continue
    const before = rest.slice(0, m.index)
    const row = before.lastIndexOf('<div class="field')
    if (row >= 0 && /<label id="[^"]*-label"/.test(rest.slice(row, m.index)) && inside(rest, row, m.index)) continue
    out.push(m[0])
  }
  return out
}

/** The element opened at `start` is still open at `at`. */
function inside(html: string, start: number, at: number): boolean {
  let depth = 0
  for (const t of html.slice(start, at).matchAll(/<(\/?)div\b/g)) depth += t[1] ? -1 : 1
  return depth > 0
}
