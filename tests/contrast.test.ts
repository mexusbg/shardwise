import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/** WCAG AA for the colour tokens of styles.css: text on every background it is used on, in both themes. */

const css = readFileSync(join(__dirname, '../src/renderer/src/styles.css'), 'utf8').replace(/\r\n/g, '\n')

function tokens(selector: string): Record<string, string> {
  const at = css.indexOf(`${selector} {`)
  const block = css.slice(at, css.indexOf('}', at))
  return Object.fromEntries([...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]))
}

const LIGHT = tokens(':root')
const THEMES = {
  light: LIGHT,
  dark: { ...LIGHT, ...tokens(":root[data-theme='dark']") },
  'dark by system': { ...LIGHT, ...tokens(":root:not([data-theme='light'])") }
}

type Rgb = [number, number, number]

function rgba(v: string): { c: Rgb; a: number } {
  if (v.startsWith('#')) return { c: [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16)) as Rgb, a: 1 }
  const n = v.match(/[\d.]+/g)!.map(Number)
  return { c: [n[0], n[1], n[2]], a: n[3] ?? 1 }
}

const over = (top: string, below: Rgb): Rgb => {
  const { c, a } = rgba(top)
  return c.map((v, i) => v * a + below[i] * (1 - a)) as Rgb
}

function luminance(c: Rgb): number {
  const [r, g, b] = c.map((v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function ratio(a: Rgb, b: Rgb): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}

describe.each(Object.entries(THEMES))('contrast, %s', (_name, t) => {
  const solid = (name: string): Rgb => rgba(t[name]).c
  const check = (fg: string, bg: Rgb, min = 4.5): void => expect(ratio(solid(fg), bg), `${fg}: ${t[fg]}`).toBeGreaterThanOrEqual(min)

  it('text is readable on panels, hovered and selected rows', () => {
    for (const bg of ['bg', 'bg-2', 'bg-3', 'bg-hover', 'bg-active'])
      for (const fg of ['text', 'text-2', 'text-3', 'accent-2', 'ok', 'warn', 'danger']) check(fg, solid(bg))
  })

  it('values are readable in plain, hovered and selected rows', () => {
    for (const bg of ['bg', 'bg-2', 'bg-hover', 'bg-active'])
      for (const fg of ['string', 'number', 'bool', 'date', 'oid', 'null', 'object', 'regex', 'binary']) check(`t-${fg}`, solid(bg))
  })

  it('text is readable on tinted pills and notices', () => {
    for (const bg of ['bg', 'bg-2']) {
      for (const fg of ['accent-2', 'text-2', 'text']) check(fg, over(t['accent-soft'], solid(bg)))
      check('danger', over(t['danger-soft'], solid(bg)))
      check('warn', over(t['warn-soft'], solid(bg)))
    }
  })

  it('buttons and placeholders', () => {
    check('accent-text', solid('accent'))
    check('danger-text', solid('danger'))
    check('text-3', solid('bg-input'))
  })

  it('focus rings and input borders stand out', () => {
    for (const bg of ['bg', 'bg-2', 'bg-active']) check('accent', solid(bg), 3)
    for (const bg of ['bg', 'bg-2']) check('border-input', solid(bg), 3)
  })
})
