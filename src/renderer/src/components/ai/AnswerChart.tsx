import { useLayoutEffect, useRef, useState } from 'react'
import type { MouseEvent, ReactElement } from 'react'
import { axisTicks } from '@shared/aiChart'
import type { AiChart } from '@shared/aiChart'

const full = (n: number | null): string => (n === null ? '—' : n.toLocaleString(undefined, { maximumFractionDigits: 10 }))
const short = (n: number): string => (Math.abs(n) >= 10_000 ? n.toLocaleString(undefined, { notation: 'compact', maximumFractionDigits: 2 }) : full(n))
const color = (i: number): string => `var(--ch-${i + 1})`

/** Horizontal bars: names of any length fit the narrow panel. */
function Bars({ c }: { c: AiChart }): ReactElement {
  const ticks = axisTicks(c.series.flatMap((s) => s.values))
  const lo = ticks[0]
  const span = ticks[ticks.length - 1] - lo
  const at = (v: number): number => ((v - lo) / span) * 100
  return (
    <div className="ch-bars">
      {c.x.map((name, row) =>
        c.series.map((s, i) => {
          const v = s.values[row]
          return (
            <div key={`${row}-${i}`} className={`ch-row ${i === 0 && row > 0 && c.series.length > 1 ? 'first' : ''}`} title={`${name} · ${s.name}: ${full(v)}`}>
              <span className="ch-name ellipsis">{i === 0 ? name : ''}</span>
              <span className="ch-track">
                {v !== null && <i className={v < 0 ? 'neg' : ''} style={{ left: `${at(Math.min(v, 0))}%`, width: `${at(Math.abs(v) + lo)}%`, background: color(i) }} />}
              </span>
              <span className="ch-value">{v === null ? '—' : short(v)}</span>
            </div>
          )
        })
      )}
    </div>
  )
}

const PAD = { left: 48, right: 12, top: 8, bottom: 20 }
const HEIGHT = 170

function Lines({ c }: { c: AiChart }): ReactElement {
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(340)
  const [hover, setHover] = useState<number | null>(null)
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const w = Math.max(20, width - PAD.left - PAD.right)
  const h = HEIGHT - PAD.top - PAD.bottom
  const last = c.x.length - 1
  const t = c.times
  const x = (i: number): number => PAD.left + w * (t && t[last] > t[0] ? (t[i] - t[0]) / (t[last] - t[0]) : i / last)
  const ticks = axisTicks(c.series.flatMap((s) => s.values))
  const lo = ticks[0]
  const y = (v: number): number => PAD.top + h - ((v - lo) / (ticks[ticks.length - 1] - lo)) * h
  /** A missing value interrupts the line; a point without neighbours is drawn as a dot. */
  const path = (values: (number | null)[]): string => values.map((v, i) => (v === null ? '' : `${i && values[i - 1] !== null ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`)).join('')
  const lonely = (values: (number | null)[], i: number): boolean => values[i] !== null && (values[i - 1] ?? null) === null && (values[i + 1] ?? null) === null

  const onMove = (e: MouseEvent<SVGSVGElement>): void => {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left
    let best = 0
    for (let i = 1; i <= last; i++) if (Math.abs(x(i) - px) < Math.abs(x(best) - px)) best = i
    setHover(best)
  }
  const at = hover !== null && hover <= last ? hover : null
  return (
    <div className="ch-plot" ref={box}>
      <svg width={width} height={HEIGHT} role="img" aria-label={`${c.title || 'Line chart'}. The values are in the table below.`} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
        {ticks.map((v) => (
          <g key={v}>
            <line className={v === 0 ? 'ch-axis' : 'ch-grid'} x1={PAD.left} x2={PAD.left + w} y1={y(v)} y2={y(v)} />
            <text x={PAD.left - 6} y={y(v) + 3.5} textAnchor="end">
              {short(v)}
            </text>
          </g>
        ))}
        <text x={PAD.left} y={HEIGHT - 5}>
          {c.x[0].slice(0, 19)}
        </text>
        <text x={PAD.left + w} y={HEIGHT - 5} textAnchor="end">
          {c.x[last].slice(0, 19)}
        </text>
        {c.series.map((s, i) => (
          <g key={i}>
            <path className="ch-line" d={path(s.values)} style={{ stroke: color(i) }} />
            {s.values.map((v, k) => lonely(s.values, k) && <circle key={k} cx={x(k)} cy={y(v!)} r={3} style={{ fill: color(i) }} />)}
          </g>
        ))}
        {at !== null && (
          <>
            <line className="ch-axis" x1={x(at)} x2={x(at)} y1={PAD.top} y2={PAD.top + h} />
            {c.series.map((s, i) => s.values[at] !== null && <circle key={i} className="ch-dot" cx={x(at)} cy={y(s.values[at]!)} r={4} style={{ fill: color(i) }} />)}
          </>
        )}
      </svg>
      {at !== null && (
        <div className="ch-tip" style={x(at) > width / 2 ? { right: width - x(at) + 10 } : { left: x(at) + 10 }}>
          <b>{c.x[at]}</b>
          {c.series.map((s, i) => (
            <div key={i}>
              <i style={{ background: color(i) }} /> {s.name}: {full(s.values[at])}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** A chart from the numbers in an answer, with the same numbers as a table. */
export function AnswerChart({ chart: c }: { chart: AiChart }): ReactElement {
  return (
    <figure className="as-chart">
      <figcaption>{c.title || c.series[0].name}</figcaption>
      {c.series.length > 1 && (
        <div className="ch-legend">
          {c.series.map((s, i) => (
            <span key={i}>
              <i style={{ background: color(i) }} /> {s.name}
            </span>
          ))}
        </div>
      )}
      {c.type === 'bar' ? <Bars c={c} /> : <Lines c={c} />}
      <details>
        <summary>Values</summary>
        <div className="ch-table">
          <table>
            <thead>
              <tr>
                <th />
                {c.series.map((s, i) => (
                  <th key={i}>{s.name}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {c.x.map((name, row) => (
                <tr key={row}>
                  <th>{name}</th>
                  {c.series.map((s, i) => (
                    <td key={i}>{full(s.values[row])}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  )
}
