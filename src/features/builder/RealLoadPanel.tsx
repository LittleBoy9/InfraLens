import { useState } from 'react'
import { Check, Copy, FlaskConical, Play, Plug, Square, X } from 'lucide-react'
import type { SourceFile } from '../../core/model/build'
import type { Design } from './design'
import type { LoadConfig } from './loadModel'
import { LineChart, UtilBars } from './charts'
import { HELPER_MAX_RPS, helperCommand, isTerminal, summarizeMeasured, type Phase } from './helperClient'
import { realActions, useRealLoad, type RealRun } from './realLoad'

const n0 = (v: number) => Math.round(v).toLocaleString()
const ms = (v: number) => (v >= 100 ? n0(v) : v.toFixed(1))

/** explanation, start command, token + port, Connect and the helper's Docker status */
export function RealConnect() {
  const s = useRealLoad()
  const [copied, setCopied] = useState(false)
  const cmd = helperCommand(s.port, window.location.origin)
  const h = s.conn.health
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(cmd)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      /* clipboard blocked: the command is selectable */
    }
  }
  return (
    <div className="rl-connect">
      <p className="rl-p">
        Measure the real stack on <b>your</b> computer: a small helper program starts it with Docker Compose, sends traffic with k6 and streams the numbers back here. It is optional and runs only
        when you start it; this page talks to it on 127.0.0.1 only after you click Connect.
      </p>
      <div className="bfield">
        <span className="bfield-l">1. In a clone of the InfraLens repo, run (Node 20+ and Docker needed)</span>
        <div className="rl-cmd">
          <code className="mono">{cmd}</code>
          <button className="btn ghost" onClick={copy} title="Copy command" aria-label="Copy command">
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
        </div>
      </div>
      <div className="rl-pair">
        <label className="bfield">
          <span className="bfield-l">2. Token it printed</span>
          <input
            className="input mono"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="paste the pairing token"
            value={s.token}
            onChange={(e) => realActions.setToken(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && realActions.connect()}
          />
        </label>
        <label className="bfield rl-port">
          <span className="bfield-l">Port</span>
          <input className="input" type="number" min={1} max={65535} value={s.port} onChange={(e) => realActions.setPort(Math.min(65535, Math.max(1, Math.round(Number(e.target.value)) || 1)))} />
        </label>
        <button className="btn" onClick={() => realActions.connect()} disabled={s.conn.status === 'connecting'}>
          <Plug size={14} /> {s.conn.status === 'connecting' ? 'Connecting…' : s.conn.status === 'ok' ? 'Reconnect' : 'Connect'}
        </button>
      </div>
      {s.conn.status === 'error' ? <p className="rl-msg bad">{s.conn.error}</p> : null}
      {s.conn.status === 'ok' && h ? (
        <div className="rl-status">
          <span>
            Helper <b>{h.version}</b>
            {h.dryRun ? <em className="rl-tag">dry run: synthetic numbers</em> : null}
          </span>
          <span className={h.docker.available ? 'ok' : 'bad'}>
            Docker: <b>{h.docker.available ? h.docker.version : 'not available'}</b>
          </span>
          <span className={h.compose.available ? 'ok' : 'bad'}>
            Compose: <b>{h.compose.available ? h.compose.version : 'not available'}</b>
          </span>
          {!h.docker.available ? <p className="rl-msg bad">{h.docker.error ?? 'Start Docker Desktop (or the Docker engine) and click Reconnect.'}</p> : null}
          {h.docker.available && !h.compose.available ? <p className="rl-msg bad">{h.compose.error}</p> : null}
          {h.activeRun && h.activeRun.id !== s.run?.id ? (
            <p className="rl-msg">
              A test started earlier is still {h.activeRun.phase} on the helper.{' '}
              <button className="btn ghost" onClick={() => realActions.cancelRemote(h.activeRun!.id)}>
                Cancel it
              </button>
            </p>
          ) : null}
        </div>
      ) : null}
      <p className="bfield-h">The token stays in this tab's memory only (never saved); reloading the page forgets it.</p>
    </div>
  )
}

/** Run real test / Cancel */
export function RealRunControls({ design, files, cfg, disabled }: { design: Design; files: SourceFile[]; cfg: LoadConfig; disabled: boolean }) {
  const s = useRealLoad()
  const active = s.starting || (!!s.run && !isTerminal(s.run.phase))
  const h = s.conn.health
  const ready = s.conn.status === 'ok' && !!h?.docker.available && !!h.compose.available
  return (
    <>
      <div className="lbtns">
        {active ? (
          <button className="btn" onClick={() => realActions.cancel()} disabled={s.starting || s.run?.phase === 'stopping'}>
            <Square size={14} /> {s.run?.phase === 'stopping' ? 'Cleaning up…' : 'Cancel'}
          </button>
        ) : (
          <button
            className="btn primary"
            onClick={() => realActions.run(design, files, cfg)}
            disabled={disabled || !ready}
            title={ready ? 'Build and start the stack, run k6, then remove everything' : 'Connect to the helper first'}
          >
            <Play size={14} /> Run real test
          </button>
        )}
        {s.run && !active ? (
          <button className="btn ghost" onClick={realActions.clear}>
            <X size={14} /> Clear results
          </button>
        ) : null}
      </div>
      {cfg.peakRps > HELPER_MAX_RPS ? <p className="rl-msg bad">Real tests are limited to {n0(HELPER_MAX_RPS)} req/s.</p> : null}
      {s.startError ? <p className="rl-msg bad">{s.startError}</p> : null}
    </>
  )
}

const STEPS: { phase: Phase; label: string }[] = [
  { phase: 'preparing', label: 'Prepare' },
  { phase: 'building', label: 'Build' },
  { phase: 'starting', label: 'Start' },
  { phase: 'warming', label: 'Warm up' },
  { phase: 'running', label: 'Load test' },
  { phase: 'stopping', label: 'Clean up' },
]

function Progress({ run }: { run: RealRun }) {
  const end = isTerminal(run.phase)
  const failed = run.phase === 'error' || run.phase === 'cancelled'
  const cur = STEPS.findIndex((x) => x.phase === run.phase)
  const stop = STEPS.findIndex((x) => x.phase === run.reached)
  const cls = (x: Phase, i: number) => {
    if (run.phase === 'done') return 'done'
    if (failed) return x === 'stopping' ? 'done' : i < stop ? 'done' : i === stop ? 'bad' : ''
    if (run.phase === 'stopping' && x !== 'stopping') return i <= stop ? 'done' : ''
    return i < cur ? 'done' : i === cur ? 'on' : ''
  }
  return (
    <div className="rl-progress" aria-live="polite">
      <ol className="rl-steps">
        {STEPS.map((x, i) => (
          <li key={x.phase} className={cls(x.phase, i)}>
            {x.label}
          </li>
        ))}
      </ol>
      {run.phase === 'running' ? (
        <div className="rl-bar" role="progressbar" aria-valuemin={0} aria-valuemax={run.durationS} aria-valuenow={run.points.length}>
          <span style={{ width: `${Math.min(100, (run.points.length / run.durationS) * 100)}%` }} />
        </div>
      ) : null}
      <p className={`rl-msg ${run.phase === 'error' ? 'bad' : run.phase === 'done' ? 'good' : ''}`}>
        {run.phase === 'running' ? `${run.message} · ${run.points.length} / ${run.durationS} s` : run.message}
      </p>
      {run.phase === 'error' && run.logTail.length ? <pre className="rl-log">{run.logTail.slice(-8).join('\n')}</pre> : null}
      {!end && (run.phase === 'building' || run.phase === 'starting' || run.phase === 'warming') && run.log.length ? <pre className="rl-log">{run.log.join('\n')}</pre> : null}
    </div>
  )
}

/** live progress + measured results next to the model, in the same charts */
export function RealResults({ design, files, onPick }: { design: Design; files: SourceFile[]; onPick: (id: string) => void }) {
  const s = useRealLoad()
  const run = s.run
  if (!run)
    return (
      <div className="lempty">
        <FlaskConical size={22} />
        <p>
          A real test builds and starts this stack, sends traffic along the same pattern, and draws what it measured next to the model. Services built from <span className="mono">./&lt;name&gt;</span> have no
          source code here, so the helper puts a tiny placeholder server in each (it answers immediately): the numbers then show proxy, network and container limits, not your app's own work.
        </p>
      </div>
    )

  const m = summarizeMeasured(run.points, run.sloMs)
  const D = run.durationS
  const shown = run.points.length
  const pad = (f: (t: number) => number) => Array.from({ length: D }, (_, t) => f(t))
  const at = new Map(run.points.map((p) => [p.t, p]))
  const model = run.model
  const byName = new Map(run.services.map((x) => [x.name, x]))
  const svcNames = [...new Set(run.points.flatMap((p) => Object.keys(p.svc)))]
  const peak = (name: string, k: 'cpu' | 'memMb') => Math.max(0, ...run.points.map((p) => p.svc[name]?.[k] ?? 0))
  const util = svcNames
    .map((name) => {
      const svc = byName.get(name)
      const cores = Math.max(1, svc?.replicas ?? 1) * (svc?.cpus && svc.cpus > 0 ? svc.cpus : 1)
      return { id: svc?.id ?? name, name, util: peak(name, 'cpu') / 100 / cores, detail: `peak ${n0(peak(name, 'cpu'))}% CPU of ${cores} core${cores === 1 ? '' : 's'}, ${n0(peak(name, 'memMb'))} MB memory (measured)` }
    })
    .sort((a, b) => b.util - a.util)
  const stale = (files.find((f) => f.path === 'compose.yaml')?.content ?? '') !== run.compose
  const modelErr = (model.totals.failed / Math.max(1, model.totals.requests)) * 100
  const nameOf = (id?: string) => design.services.find((x) => x.id === id)?.name ?? run.services.find((x) => x.id === id)?.name ?? '—'

  return (
    <>
      <Progress run={run} />
      {stale ? <p className="rl-msg">The design changed since this test ran; the results describe the earlier version.</p> : null}
      {run.dryRun ? <p className="rl-msg">The helper is in dry-run mode: these “measured” numbers are synthetic.</p> : null}
      {run.placeholders.length ? (
        <p className="bfield-h">
          Placeholder servers were used for <span className="mono">{run.placeholders.join(', ')}</span> (no source code in the builder).
        </p>
      ) : null}

      {shown ? (
        <>
          <div className="lsub">Model vs measured</div>
          <table className="rl-compare">
            <thead>
              <tr>
                <th />
                <th>Model</th>
                <th>Measured</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th>Max sustainable</th>
                <td>{n0(model.capacity.sustainableRps)} req/s</td>
                <td>
                  {m.broke ? '' : '≥ '}
                  {n0(m.sustainableRps)} req/s
                  {!m.broke && isTerminal(run.phase) ? <em> held up to the peak tested</em> : null}
                </td>
              </tr>
              <tr>
                <th>First to run out</th>
                <td>
                  <span className="mono">{nameOf(model.capacity.bottleneckId)}</span> at {n0(model.capacity.saturationRps)} req/s
                </td>
                <td>{util[0] ? <><span className="mono">{util[0].name}</span> busiest ({n0(util[0].util * 100)}% CPU)</> : '—'}</td>
              </tr>
              <tr>
                <th>Peak succeeded</th>
                <td>{n0(model.totals.peakGood)} req/s</td>
                <td>{n0(m.peakOk)} req/s</td>
              </tr>
              <tr>
                <th>Worst p95</th>
                <td>{ms(model.totals.worstP95)} ms</td>
                <td>{ms(m.worstP95)} ms</td>
              </tr>
              <tr>
                <th>Failed</th>
                <td>{modelErr.toFixed(1)}%</td>
                <td className={m.errorPct >= 1 ? 'bad' : ''}>
                  {m.errorPct.toFixed(1)}% <em>of {n0(m.requests)}</em>
                </td>
              </tr>
            </tbody>
          </table>
          <p className="bfield-h">
            Max sustainable: the highest rate with &lt; 1% errors and p95 within {run.sloMs} ms. Dashed lines are the queueing model for the same plan; solid lines are measured.
          </p>

          <LineChart
            title="Throughput (req/s)"
            unit="req/s"
            revealed={shown}
            series={[
              { name: 'Offered', color: 'var(--series-1)', values: pad((t) => at.get(t)?.offered ?? 0) },
              { name: 'Measured', color: 'var(--series-2)', values: pad((t) => at.get(t)?.ok ?? 0) },
              { name: 'Model', color: 'var(--series-2)', values: pad((t) => model.ticks[t]?.good ?? 0), dashed: true },
            ]}
          />
          <LineChart
            title="p95 latency (ms)"
            unit="ms"
            revealed={shown}
            reference={{ value: run.sloMs, label: 'target' }}
            series={[
              { name: 'Measured', color: 'var(--series-1)', values: pad((t) => at.get(t)?.p95 ?? 0) },
              { name: 'Model', color: 'var(--series-1)', values: pad((t) => model.ticks[t]?.p95Ms ?? 0), dashed: true },
            ]}
          />
          <LineChart
            title="Error rate (%)"
            unit="%"
            revealed={shown}
            series={[
              { name: 'Measured', color: 'var(--series-1)', values: pad((t) => at.get(t)?.errorPct ?? 0) },
              { name: 'Model', color: 'var(--series-1)', values: pad((t) => model.ticks[t]?.errorPct ?? 0), dashed: true },
            ]}
          />
          {util.length ? (
            <>
              <div className="lsub">Peak CPU per service (measured)</div>
              <UtilBars onPick={(id) => design.services.some((x) => x.id === id) && onPick(id)} rows={util} />
              <p className="bfield-h">From docker stats, sampled about once a second; 100% = one core per replica (or its CPU limit).</p>
            </>
          ) : null}
        </>
      ) : null}
    </>
  )
}
