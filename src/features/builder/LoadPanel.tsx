import { Gauge, Lightbulb, Play, Square, Zap } from 'lucide-react'
import type { SourceFile } from '../../core/model/build'
import type { Design } from './design'
import { loadEntries, type LoadConfig, type LoadResult, type Pattern } from './loadModel'
import { LineChart, UtilBars } from './charts'
import { RealConnect, RealResults, RealRunControls } from './RealLoadPanel'
import { realActions, useRealLoad } from './realLoad'

interface Props {
  design: Design
  /** generate() output, sent to the local helper for a real test */
  files: SourceFile[]
  cfg: LoadConfig
  onCfg: (patch: Partial<LoadConfig>) => void
  result: LoadResult | null
  /** playback position (tick index) */
  frame: number
  playing: boolean
  onRun: () => void
  onStop: () => void
  onFindMax: () => void
  onPick: (id: string) => void
}

const PATTERNS: { id: Pattern; label: string; hint: string }[] = [
  { id: 'constant', label: 'Constant', hint: 'The same rate for the whole test' },
  { id: 'ramp', label: 'Ramp up', hint: 'Grows from 0 to the peak, then holds: finds the breaking point' },
  { id: 'spike', label: 'Spike', hint: '25% load with a sudden jump to the peak in the middle' },
  { id: 'steps', label: 'Steps', hint: '25% → 50% → 75% → 100% of the peak' },
]

const n0 = (v: number) => Math.round(v).toLocaleString()

const REAL_DURATIONS = [30, 60, 120, 300]

export function LoadPanel({ design, files, cfg, onCfg, result, frame, playing, onRun, onStop, onFindMax, onPick }: Props) {
  const real = useRealLoad()
  const isReal = real.mode === 'real'
  const entries = loadEntries(design)
  const name = (id?: string) => design.services.find((s) => s.id === id)?.name ?? '—'
  const shown = result ? Math.min(result.ticks.length, frame + 1) : 0
  const ticks = result?.ticks.slice(0, shown) ?? []
  const cur = ticks[ticks.length - 1]

  return (
    <div className="bpanel-body load">
      <div className="seg rl-mode" role="tablist" aria-label="Load test mode">
        <button role="tab" aria-selected={!isReal} className={isReal ? '' : 'on'} onClick={() => realActions.setMode('model')} title="Estimate with a queueing model, instantly, in the browser">
          Simulated
        </button>
        <button role="tab" aria-selected={isReal} className={isReal ? 'on' : ''} onClick={() => realActions.setMode('real')} title="Run the stack with Docker and measure it with k6, through a helper on your computer">
          Real (local helper)
        </button>
      </div>
      {isReal ? <RealConnect /> : null}
      <div className="lcfg">
        <label className="bfield">
          <span className="bfield-l">Traffic enters at</span>
          <select className="input" value={cfg.entryId} onChange={(e) => onCfg({ entryId: e.target.value })}>
            {entries.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
                {s.hostPort ? ` (:${s.hostPort})` : ''}
              </option>
            ))}
          </select>
        </label>
        <div className="bfield">
          <span className="bfield-l">Pattern</span>
          <div className="seg wrap">
            {PATTERNS.map((p) => (
              <button key={p.id} className={cfg.pattern === p.id ? 'on' : ''} onClick={() => onCfg({ pattern: p.id })} title={p.hint}>
                {p.label}
              </button>
            ))}
          </div>
        </div>
        <div className="bgrid3">
          <label className="bfield">
            <span className="bfield-l">Peak req/s</span>
            <input className="input" type="number" min={1} value={cfg.peakRps} onChange={(e) => onCfg({ peakRps: Math.max(1, Number(e.target.value) || 1) })} />
          </label>
          <label className="bfield">
            <span className="bfield-l">Duration</span>
            <select
              className="input"
              value={isReal ? real.durationS : cfg.durationS}
              onChange={(e) => (isReal ? realActions.setDuration(Number(e.target.value)) : onCfg({ durationS: Number(e.target.value) }))}
            >
              {(isReal ? REAL_DURATIONS : [60, 120, 300, 600]).map((d) => (
                <option key={d} value={d}>
                  {d < 120 ? `${d}s` : `${d / 60} min`}
                </option>
              ))}
            </select>
          </label>
          <label className="bfield">
            <span className="bfield-l">p95 target (ms)</span>
            <input className="input" type="number" min={1} value={cfg.sloMs} onChange={(e) => onCfg({ sloMs: Math.max(1, Number(e.target.value) || 1) })} />
          </label>
        </div>
        {isReal ? (
          <RealRunControls design={design} files={files} cfg={cfg} disabled={!entries.length} />
        ) : (
          <div className="lbtns">
            {playing ? (
              <button className="btn" onClick={onStop}>
                <Square size={14} /> Stop
              </button>
            ) : (
              <button className="btn primary" onClick={onRun} disabled={!entries.length}>
                <Play size={14} /> Run load test
              </button>
            )}
            <button className="btn" onClick={onFindMax} disabled={!entries.length || playing} title="Search for the highest rate that meets the p95 target with < 1% errors">
              <Zap size={14} /> Find max throughput
            </button>
          </div>
        )}
      </div>

      {isReal ? (
        <RealResults design={design} files={files} onPick={onPick} />
      ) : !result ? (
        <div className="lempty">
          <Gauge size={22} />
          <p>
            Pick where traffic enters and how much, then run the test. Traffic flows along your connections; each service's capacity comes from its <b>Performance</b> settings.
          </p>
        </div>
      ) : (
        <>
          <div className="lkpis">
            <div className="lkpi">
              <span>Max sustainable</span>
              <b>{n0(result.capacity.sustainableRps)}</b>
              <em>req/s within {result.config.sloMs} ms p95</em>
            </div>
            <div className="lkpi">
              <span>Bottleneck</span>
              <b className="mono">{name(result.capacity.bottleneckId)}</b>
              <em>full at {n0(result.capacity.saturationRps)} req/s</em>
            </div>
            <div className="lkpi">
              <span>{playing ? 'Now: succeeded' : 'Peak succeeded'}</span>
              <b>{n0(playing && cur ? cur.good : result.totals.peakGood)}</b>
              <em>req/s</em>
            </div>
            <div className="lkpi">
              <span>{playing ? 'Now: errors' : 'Failed requests'}</span>
              <b className={(playing && cur ? cur.errorPct : (result.totals.failed / Math.max(1, result.totals.requests)) * 100) >= 1 ? 'bad' : ''}>
                {(playing && cur ? cur.errorPct : (result.totals.failed / Math.max(1, result.totals.requests)) * 100).toFixed(1)}%
              </b>
              <em>{playing ? `at ${cur?.t ?? 0}s` : `${n0(result.totals.failed)} of ${n0(result.totals.requests)}`}</em>
            </div>
          </div>

          <LineChart
            title="Throughput (req/s)"
            unit="req/s"
            revealed={shown}
            series={[
              { name: 'Offered', color: 'var(--series-1)', values: result.ticks.map((t) => t.offered) },
              { name: 'Succeeded', color: 'var(--series-2)', values: result.ticks.map((t) => t.good) },
            ]}
          />
          <LineChart
            title="p95 latency (ms)"
            unit="ms"
            revealed={shown}
            reference={{ value: result.config.sloMs, label: 'target' }}
            series={[{ name: 'p95 latency', color: 'var(--series-1)', values: result.ticks.map((t) => t.p95Ms) }]}
          />
          <LineChart title="Error rate (%)" unit="%" revealed={shown} series={[{ name: 'Errors', color: 'var(--series-1)', values: result.ticks.map((t) => t.errorPct) }]} />

          <div className="lsub">Peak utilisation per service</div>
          <UtilBars
            onPick={onPick}
            rows={result.services.map((s) => ({
              id: s.id,
              name: name(s.id),
              util: s.peakUtil,
              detail: `${n0(s.peakArrival)} of ${n0(s.capacity)} req/s capacity`,
            }))}
          />

          {result.recommendations.length ? (
            <>
              <div className="lsub">
                <Lightbulb size={13} /> Recommendations
              </div>
              <ul className="lrecs">
                {result.recommendations.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            </>
          ) : null}
          <p className="bfield-h">
            Estimates from a queueing model (M/M/c) using each service's capacity and latency settings, not a measurement of real containers. Use them to compare designs and spot bottlenecks before you deploy.
          </p>
        </>
      )}
    </div>
  )
}
