/**
 * Turning raw tool output into per-second points:
 * - k6 `--out json` lines → { t, rps, ok, p50, p95, errorPct, dropped }
 * - `docker stats --no-stream --format '{{json .}}'` lines → per-service CPU % / memory MB
 */

/** "2026-12-02T10:00:01.123456789+01:00" → epoch ms (Date.parse is unreliable beyond 3 fraction digits) */
export function parseTime(s) {
  if (typeof s !== 'string') return NaN
  return Date.parse(s.replace(/(\.\d{3})\d+/, '$1'))
}

/** one k6 JSON line → { metric, time, value, failed? } for the metrics we use, else null */
export function parseK6Line(line) {
  if (!line || line[0] !== '{') return null
  let o
  try {
    o = JSON.parse(line)
  } catch {
    return null
  }
  if (o?.type !== 'Point' || !o.data) return null
  const { metric } = o
  if (metric !== 'http_req_duration' && metric !== 'http_req_failed' && metric !== 'http_reqs' && metric !== 'dropped_iterations') return null
  const time = parseTime(o.data.time)
  const value = Number(o.data.value)
  if (!Number.isFinite(time) || !Number.isFinite(value)) return null
  return { metric, time, value }
}

/** nearest-rank percentile of an unsorted array */
export function percentile(values, p) {
  if (!values.length) return 0
  const s = [...values].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]
}

const round1 = (v) => Math.round(v * 10) / 10

/**
 * Buckets k6 points by whole seconds since the first point. `flush()` returns finished seconds
 * (one second behind the newest data, since k6 writes points slightly out of order);
 * `flush(true)` returns everything left. Each second is returned once.
 */
export function createAggregator() {
  let t0 = null
  let newest = -1
  let next = 0
  const buckets = new Map()
  const bucket = (sec) => {
    let b = buckets.get(sec)
    if (!b) buckets.set(sec, (b = { reqs: 0, failed: 0, durations: [], dropped: 0 }))
    return b
  }
  const point = (t, b) => {
    const rps = b.reqs
    const errorPct = rps ? (b.failed / rps) * 100 : 0
    return {
      t,
      rps,
      ok: rps - b.failed,
      p50: round1(percentile(b.durations, 50)),
      p95: round1(percentile(b.durations, 95)),
      errorPct: round1(errorPct),
      dropped: b.dropped,
    }
  }
  return {
    push(line) {
      const p = parseK6Line(line)
      if (!p) return
      if (t0 === null) t0 = p.time
      const sec = Math.max(0, Math.floor((p.time - t0) / 1000))
      if (sec < next) return // late data for a second already sent: drop rather than resend
      newest = Math.max(newest, sec)
      const b = bucket(sec)
      if (p.metric === 'http_reqs') b.reqs += p.value
      else if (p.metric === 'http_req_failed') b.failed += p.value
      else if (p.metric === 'http_req_duration') b.durations.push(p.value)
      else b.dropped += p.value
    },
    flush(final = false) {
      const upto = final ? newest : newest - 1
      const out = []
      for (; next <= upto; next++) {
        out.push(point(next, buckets.get(next) ?? { reqs: 0, failed: 0, durations: [], dropped: 0 }))
        buckets.delete(next)
      }
      return out
    },
  }
}

const UNITS = { b: 1 / 1e6, kb: 1e3 / 1e6, kib: 1024 / 1048576, mb: 1, mib: 1, gb: 1e3, gib: 1024, tb: 1e6, tib: 1048576 }

/** "12.5MiB / 7.6GiB" → 12.5 (MB, used part only) */
export function parseMem(s) {
  const m = /^\s*([\d.]+)\s*([A-Za-z]+)/.exec(String(s ?? ''))
  if (!m) return 0
  const f = UNITS[m[2].toLowerCase()]
  return f ? Number(m[1]) * f : 0
}

/** compose container name "<project>-<service>-<n>" → service */
export function serviceOf(container, project) {
  const name = String(container ?? '').replace(/^\//, '')
  if (!name.startsWith(`${project}-`)) return null
  const rest = name.slice(project.length + 1).replace(/-\d+$/, '')
  return rest || null
}

/** docker stats JSON lines → { [service]: { cpu, memMb } }, replicas summed */
export function parseStats(text, project) {
  const out = {}
  for (const line of String(text).split('\n')) {
    if (!line.trim().startsWith('{')) continue
    let o
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    const svc = serviceOf(o.Name, project)
    if (!svc) continue
    const cpu = Number.parseFloat(String(o.CPUPerc ?? '0'))
    const cur = (out[svc] ??= { cpu: 0, memMb: 0 })
    cur.cpu = round1(cur.cpu + (Number.isFinite(cpu) ? cpu : 0))
    cur.memMb = round1(cur.memMb + parseMem(o.MemUsage))
  }
  return out
}
