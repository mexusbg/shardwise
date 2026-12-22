/**
 * A chart in an answer of the assistant arrives as a fenced block:
 *   ```chart
 *   { "type": "bar", "title": "Orders by status", "x": ["open", "paid"], "series": [{ "name": "Orders", "values": [20, 10] }] }
 * The text comes from a model: it is checked completely, and nothing is cut off or guessed.
 */

export const CHART_FENCE = 'chart'
/** As many as can be told apart by colour. */
export const MAX_CHART_SERIES = 4
const MAX_BARS = 40
const MAX_POINTS = 500

export interface AiChart {
  type: 'bar' | 'line'
  title: string
  x: string[]
  /** Set when every x is a date: the points of a line are placed by time. */
  times?: number[]
  series: { name: string; values: (number | null)[] }[]
}

const DATE = /^\d{4}-\d{2}(-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?)?$/

export function parseChart(body: string): AiChart {
  let v: { type?: unknown; title?: unknown; x?: unknown; series?: unknown } | null
  try {
    v = JSON.parse(body) as typeof v
  } catch {
    throw new Error('it is not valid JSON')
  }
  if (!v || typeof v !== 'object') throw new Error('it is not an object')
  const type = v.type
  if (type !== 'bar' && type !== 'line') throw new Error('its type is neither bar nor line')
  if (!Array.isArray(v.x) || !v.x.length || !v.x.every((l) => typeof l === 'string' || typeof l === 'number')) throw new Error('x must be a list of names, numbers or dates')
  const x = v.x.map(String)
  const max = type === 'bar' ? MAX_BARS : MAX_POINTS
  if (x.length > max) throw new Error(`it has ${x.length} ${type === 'bar' ? 'bars' : 'points'}, at most ${max} can be drawn`)
  if (type === 'line' && x.length < 2) throw new Error('a line needs at least two points')
  if (!Array.isArray(v.series) || !v.series.length) throw new Error('it has no values')
  if (v.series.length > MAX_CHART_SERIES) throw new Error(`it has ${v.series.length} series, at most ${MAX_CHART_SERIES} can be drawn`)
  const series = (v.series as unknown[]).map((raw, i) => {
    const s = (raw ?? {}) as { name?: unknown; values?: unknown }
    const name = typeof s.name === 'string' && s.name.trim() ? s.name.trim().slice(0, 100) : `Series ${i + 1}`
    if (!Array.isArray(s.values) || s.values.length !== x.length) throw new Error(`"${name}" does not have one value for each x`)
    if (!s.values.every((n) => n === null || (typeof n === 'number' && Number.isFinite(n)))) throw new Error(`"${name}" has values that are not numbers`)
    return { name, values: s.values as (number | null)[] }
  })
  if (series.every((s) => s.values.every((n) => n === null))) throw new Error('it has no values')
  const chart: AiChart = { type, title: typeof v.title === 'string' ? v.title.trim().slice(0, 200) : '', x, series }
  const times = type === 'line' && x.every((l) => DATE.test(l)) ? x.map((l) => Date.parse(l)) : []
  if (!times.length || times.some(Number.isNaN)) return chart
  const order = times.map((_, i) => i).sort((a, b) => times[a] - times[b])
  const pick = <T,>(list: T[]): T[] => order.map((i) => list[i])
  return { ...chart, x: pick(x), times: pick(times), series: series.map((s) => ({ ...s, values: pick(s.values) })) }
}

/** Round axis values that enclose all numbers and zero. */
export function axisTicks(values: (number | null)[], steps = 4): number[] {
  const nums = values.filter((n): n is number => n !== null)
  const lo = nums.reduce((a, b) => Math.min(a, b), 0)
  const hi = nums.reduce((a, b) => Math.max(a, b), 0)
  // Divided first: the difference of two huge numbers may be infinite.
  const raw = hi / steps - lo / steps
  if (!(raw > 0)) return [0, 1]
  const base = 10 ** Math.floor(Math.log10(raw))
  const step = base * ([1, 2, 5, 10].find((m) => m * base >= raw * (1 - 1e-9)) ?? 10)
  const out: number[] = []
  for (let i = Math.floor(lo / step); i <= Math.ceil(hi / step); i++) out.push(Number((i * step).toPrecision(12)))
  return out
}
