/**
 * Small SVG charts for the load test, following the dataviz rules:
 * one y-axis, 2px lines, recessive grid, legend + direct labels for ≥ 2 series,
 * crosshair tooltip that lists every series, text in text colours (never series colours).
 */
import { useMemo, useRef, useState } from 'react'

export interface Series {
  name: string
  /** CSS colour (a var(--series-n) token) */
  color: string
  values: number[]
  dashed?: boolean
}

interface LineChartProps {
  title: string
  unit: string
  series: Series[]
  /** x positions are seconds; only the first `revealed` points are drawn (playback) */
  revealed?: number
  height?: number
  /** horizontal reference line, e.g. the latency target */
  reference?: { value: number; label: string }
  format?: (v: number) => string
}

const W = 520
const PAD = { l: 44, r: 64, t: 10, b: 22 }

function niceMax(v: number) {
  if (v <= 0) return 1
  const p = Math.pow(10, Math.floor(Math.log10(v)))
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p
  return 10 * p
}

const defaultFmt = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k` : v >= 10 ? v.toFixed(0) : v.toFixed(1))

export function LineChart({ title, unit, series, revealed, height = 170, reference, format = defaultFmt }: LineChartProps) {
  const [hover, setHover] = useState<number | null>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const n = series[0]?.values.length ?? 0
  const shown = Math.min(n, revealed ?? n)
  const H = height
  const yMax = useMemo(() => niceMax(Math.max(reference?.value ?? 0, ...series.flatMap((s) => s.values)) * 1.08), [series, reference])
  const x = (i: number) => PAD.l + (i / Math.max(1, n - 1)) * (W - PAD.l - PAD.r)
  const y = (v: number) => PAD.t + (1 - v / yMax) * (H - PAD.t - PAD.b)
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * yMax)
  const path = (vals: number[]) => vals.slice(0, shown).map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('')

  const onMove = (e: React.PointerEvent) => {
    const r = svgRef.current?.getBoundingClientRect()
    if (!r || !shown) return
    const px = ((e.clientX - r.left) / r.width) * W
    const i = Math.round(((px - PAD.l) / (W - PAD.l - PAD.r)) * (n - 1))
    setHover(Math.max(0, Math.min(shown - 1, i)))
  }

  return (
    <figure className="lchart">
      <figcaption>
        <span className="lchart-title">{title}</span>
        {series.length > 1 ? (
          <span className="lchart-legend">
            {series.map((s) => (
              <span key={s.name}>
                <svg width="16" height="8" aria-hidden>
                  <line x1="0" y1="4" x2="16" y2="4" style={{ stroke: s.color }} strokeWidth="2" strokeDasharray={s.dashed ? '4 3' : undefined} />
                </svg>
                {s.name}
              </span>
            ))}
          </span>
        ) : null}
      </figcaption>
      <div className="lchart-wrap">
        <svg ref={svgRef} viewBox={`0 0 ${W} ${H}`} className="lchart-svg" onPointerMove={onMove} onPointerLeave={() => setHover(null)} role="img" aria-label={title}>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} className="lchart-grid" />
              <text x={PAD.l - 6} y={y(t) + 3} className="lchart-axis" textAnchor="end">
                {format(t)}
              </text>
            </g>
          ))}
          <text x={PAD.l} y={H - 5} className="lchart-axis">
            0s
          </text>
          <text x={W - PAD.r} y={H - 5} className="lchart-axis" textAnchor="end">
            {n - 1}s
          </text>
          {reference ? (
            <g>
              <line x1={PAD.l} x2={W - PAD.r} y1={y(reference.value)} y2={y(reference.value)} className="lchart-ref" />
              <text x={W - PAD.r + 4} y={y(reference.value) + 3} className="lchart-axis">
                {reference.label}
              </text>
            </g>
          ) : null}
          {series.map((s) => (
            <path key={s.name} d={path(s.values)} fill="none" style={{ stroke: s.color }} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" strokeDasharray={s.dashed ? '5 4' : undefined} />
          ))}
          {/* direct labels at the line ends (≤ 4 series) */}
          {shown > 1 && series.length > 1 && series.length <= 4
            ? spreadLabels(series.map((s) => ({ name: s.name, y: y(s.values[shown - 1]) + 3 }))).map((l) => (
                <text key={l.name} x={x(shown - 1) + 6} y={l.y} className="lchart-direct">
                  {l.name}
                </text>
              ))
            : null}
          {hover !== null ? (
            <g>
              <line x1={x(hover)} x2={x(hover)} y1={PAD.t} y2={H - PAD.b} className="lchart-cross" />
              {series.map((s) => (
                <circle key={s.name} cx={x(hover)} cy={y(s.values[hover])} r="4" style={{ fill: s.color }} className="lchart-dot" />
              ))}
            </g>
          ) : null}
        </svg>
        {hover !== null ? (
          <div className="lchart-tip" style={{ left: `${(x(hover) / W) * 100}%` }}>
            <div className="lchart-tip-t">at {hover}s</div>
            {series.map((s) => (
              <div key={s.name} className="lchart-tip-row">
                <svg width="12" height="6" aria-hidden>
                  <line x1="0" y1="3" x2="12" y2="3" style={{ stroke: s.color }} strokeWidth="2" />
                </svg>
                <b>
                  {format(s.values[hover])} {unit}
                </b>
                <span>{s.name}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </figure>
  )
}

/** push end-of-line labels apart so they never overlap (min 11px) */
function spreadLabels(items: { name: string; y: number }[]) {
  const out = [...items].sort((a, b) => a.y - b.y)
  for (let i = 1; i < out.length; i++) if (out[i].y - out[i - 1].y < 11) out[i] = { ...out[i], y: out[i - 1].y + 11 }
  return out
}

export type Status = 'good' | 'warning' | 'critical'
export const utilStatus = (u: number): Status => (u >= 0.9 ? 'critical' : u >= 0.7 ? 'warning' : 'good')
export const STATUS_LABEL: Record<Status, string> = { good: 'OK', warning: 'Busy', critical: 'Overloaded' }

/** horizontal bars of peak utilisation; status colour always paired with a text label */
export function UtilBars({ rows, onPick }: { rows: { id: string; name: string; util: number; detail: string }[]; onPick?: (id: string) => void }) {
  const max = Math.max(1, ...rows.map((r) => r.util))
  return (
    <div className="ubars" role="table" aria-label="Peak utilisation per service">
      {rows.map((r) => {
        const st = utilStatus(r.util)
        return (
          <button key={r.id} className="ubar" role="row" onClick={() => onPick?.(r.id)} title={`${r.name}: ${Math.round(r.util * 100)}% at peak (${r.detail})`}>
            <span className="ubar-name" role="cell">
              {r.name}
            </span>
            <span className="ubar-track" role="cell">
              <span className={`ubar-fill s-${st}`} style={{ width: `${Math.max(2, (Math.min(r.util, max) / max) * 100)}%` }} />
              {max > 1 ? <span className="ubar-100" style={{ left: `${100 / max}%` }} title="100% capacity" /> : null}
            </span>
            <span className="ubar-val" role="cell">
              <b>{Math.round(r.util * 100)}%</b> <span className={`ubar-status s-${st}`}>{STATUS_LABEL[st]}</span>
            </span>
          </button>
        )
      })}
    </div>
  )
}
