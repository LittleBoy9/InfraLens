/**
 * Simulated load & throughput test for a builder design.
 *
 * Each service is a queue with `replicas` servers, each handling `capacity`
 * requests/second with `latencyMs` of its own work. Traffic enters at the
 * entry service and flows along connections: a proxy *splits* requests across
 * its upstreams (by weight); any other service makes `calls` requests to each
 * dependency per request it handles. Overloaded services build a backlog;
 * requests waiting longer than the timeout are dropped (errors).
 *
 * Queueing delay uses the Sakasegawa approximation for M/M/c queues:
 *   Wq ≈ S · ρ^(√(2(c+1)) − 1) / (c · (1 − ρ))
 * Results are estimates meant for comparing designs and finding bottlenecks,
 * not a replacement for measuring the real system.
 */
import type { Design, Service } from './design'
import { isStateful, templateById } from './templates'

export type Pattern = 'constant' | 'ramp' | 'spike' | 'steps'

export interface LoadConfig {
  entryId: string
  pattern: Pattern
  peakRps: number
  durationS: number
  timeoutMs: number
  sloMs: number
}

export interface SvcTick {
  arrival: number
  served: number
  dropped: number
  util: number
  avgMs: number
  backlog: number
}

export interface Tick {
  t: number
  offered: number
  good: number
  errorPct: number
  avgMs: number
  p95Ms: number
  svc: Record<string, SvcTick>
}

export interface SvcSummary {
  id: string
  peakUtil: number
  peakArrival: number
  capacity: number
}

export interface Capacity {
  /** highest entry rate meeting the SLO with < 1% errors */
  sustainableRps: number
  /** entry rate at which the bottleneck reaches 100% */
  saturationRps: number
  bottleneckId?: string
}

export interface LoadResult {
  config: LoadConfig
  ticks: Tick[]
  /** services on the request path, in traffic order */
  path: string[]
  services: SvcSummary[]
  capacity: Capacity
  recommendations: string[]
  totals: { requests: number; failed: number; peakGood: number; worstP95: number; avgP95: number }
}

const role = (s: Service) => templateById(s.template).role
/** finite and > 0, else the fallback: invalid inputs (flagged by validate) never reach the charts as NaN/∞/negative */
const positive = (v: number | undefined, fallback: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback)
const effectiveReplicas = (s: Service) => (isStateful(role(s)) ? 1 : Math.max(1, Math.round(positive(s.replicas, 1))))
/** one replica's capacity; it assumes ~1 CPU, so a smaller CPU limit scales it down */
const replicaCapacity = (s: Service) => positive(s.capacity, 1) * Math.min(1, positive(s.cpus, 1))
/** capacity of the whole service */
export const serviceCapacity = (s: Service) => effectiveReplicas(s) * replicaCapacity(s)
const ownLatency = (s: Service) => (Number.isFinite(s.latencyMs) ? Math.max(0, s.latencyMs) : 0)

/** services traffic can enter at (workers and monitoring do not take requests) */
export const loadEntries = (design: Design) => design.services.filter((s) => role(s) !== 'worker' && role(s) !== 'monitor')

/** best guess for where traffic enters: a published proxy, then a published app, any app, anything that takes requests */
export function defaultEntryId(design: Design): string {
  const svcs = design.services
  return (
    svcs.find((s) => role(s) === 'proxy' && s.hostPort) ??
    svcs.find((s) => s.hostPort && role(s) === 'app') ??
    svcs.find((s) => role(s) === 'app') ??
    loadEntries(design)[0]
  )?.id ?? ''
}

export type Status = 'good' | 'warning' | 'critical'
export const utilStatus = (u: number): Status => (u >= 0.9 ? 'critical' : u >= 0.7 ? 'warning' : 'good')
export const STATUS_LABEL: Record<Status, string> = { good: 'OK', warning: 'Busy', critical: 'Overloaded' }

export function rateAt(cfg: Pick<LoadConfig, 'pattern' | 'peakRps' | 'durationS'>, t: number): number {
  const D = cfg.durationS
  const P = cfg.peakRps
  switch (cfg.pattern) {
    case 'ramp':
      return t < 0.7 * D ? (P * t) / (0.7 * D) : P
    case 'spike':
      return t >= 0.4 * D && t < 0.55 * D ? P : P * 0.25
    case 'steps':
      return (P * (Math.floor(t / (D / 4)) + 1)) / 4
    default:
      return P
  }
}

interface Graph {
  order: string[]
  out: Map<string, { to: string; share: number }[]>
  byId: Map<string, Service>
}

/** reachable services from the entry in topological order, with traffic shares per edge */
function buildGraph(design: Design, entryId: string): Graph {
  const byId = new Map(design.services.map((s) => [s.id, s]))
  const out = new Map<string, { to: string; share: number }[]>()
  for (const s of design.services) {
    const links = design.links.filter((l) => l.from === s.id && byId.has(l.to) && role(byId.get(l.to)!) !== 'worker')
    const total = links.reduce((a, l) => a + Math.max(0, l.calls), 0)
    out.set(
      s.id,
      links.map((l) => ({ to: l.to, share: role(s) === 'proxy' ? (total > 0 ? Math.max(0, l.calls) / total : 0) : Math.max(0, l.calls) })),
    )
  }
  // reachable + topological order (cycle-safe DFS post-order)
  const order: string[] = []
  const state = new Map<string, number>()
  const visit = (id: string) => {
    if (state.get(id)) return
    state.set(id, 1)
    for (const e of out.get(id) ?? []) if (state.get(e.to) !== 1) visit(e.to)
    state.set(id, 2)
    order.push(id)
  }
  if (byId.has(entryId)) visit(entryId)
  order.reverse()
  return { order, out, byId }
}

interface Step {
  svc: Record<string, SvcTick>
  successE: number
  avgE: number
  p95E: number
}

/** advance one simulated second (backlog carried in `backlog`) */
function step(g: Graph, entryId: string, offered: number, timeoutMs: number, backlog: Map<string, number>, steady: boolean): Step {
  const arr = new Map<string, number>([[entryId, offered]])
  const svc: Record<string, SvcTick> = {}
  const ok = new Map<string, number>()
  const avgOwn = new Map<string, number>()
  const p95Own = new Map<string, number>()
  for (const id of g.order) {
    const s = g.byId.get(id)!
    const lambda = arr.get(id) ?? 0
    const mu = Math.max(1e-6, serviceCapacity(s))
    let B = steady ? 0 : (backlog.get(id) ?? 0)
    B += lambda
    const proc = Math.min(B, mu)
    B -= proc
    const maxB = steady ? 0 : (mu * timeoutMs) / 1000
    const drop = Math.max(0, B - maxB)
    B -= drop
    if (!steady) backlog.set(id, B)
    const c = effectiveReplicas(s)
    const rho = Math.min(proc / mu, 0.995)
    const S = ownLatency(s)
    const wq = rho > 0 ? (S * Math.pow(rho, Math.sqrt(2 * (c + 1)) - 1)) / (c * (1 - rho)) : 0
    const qDelay = (B / mu) * 1000
    avgOwn.set(id, S + wq + qDelay)
    p95Own.set(id, S * 1.3 + 3 * wq + qDelay)
    ok.set(id, lambda > 0 ? Math.max(0, Math.min(1, 1 - drop / lambda)) : 1)
    svc[id] = { arrival: lambda, served: proc, dropped: drop, util: lambda / mu, avgMs: S + wq + qDelay, backlog: B }
    for (const e of g.out.get(id) ?? []) arr.set(e.to, (arr.get(e.to) ?? 0) + proc * e.share)
  }
  // end-to-end, callees first
  const avgE = new Map<string, number>()
  const p95E = new Map<string, number>()
  const succE = new Map<string, number>()
  for (const id of [...g.order].reverse()) {
    const s = g.byId.get(id)!
    const edges = g.out.get(id) ?? []
    let a = avgOwn.get(id) ?? 0
    let p = p95Own.get(id) ?? 0
    let su = ok.get(id) ?? 1
    if (role(s) === 'proxy' && edges.length) {
      // a request goes to ONE upstream
      su *= edges.reduce((acc, e) => acc + e.share * (succE.get(e.to) ?? 1), 0) / Math.max(1e-9, edges.reduce((acc, e) => acc + e.share, 0))
      a += edges.reduce((acc, e) => acc + e.share * (avgE.get(e.to) ?? 0), 0)
      p += Math.max(0, ...edges.map((e) => (e.share > 0 ? (p95E.get(e.to) ?? 0) : 0)))
    } else
      for (const e of edges) {
        // sequential calls; fractional calls (e.g. 0.2) mean "on 20% of requests"
        a += e.share * (avgE.get(e.to) ?? 0)
        p += Math.min(1, e.share) * (p95E.get(e.to) ?? 0) + Math.max(0, e.share - 1) * (avgE.get(e.to) ?? 0)
        su *= Math.pow(succE.get(e.to) ?? 1, e.share)
      }
    avgE.set(id, Math.min(a, timeoutMs))
    p95E.set(id, Math.min(p, timeoutMs))
    succE.set(id, su)
  }
  return { svc, successE: succE.get(entryId) ?? 1, avgE: avgE.get(entryId) ?? 0, p95E: p95E.get(entryId) ?? 0 }
}

/** steady-state numbers at a constant entry rate */
export function steadyState(design: Design, entryId: string, rps: number, timeoutMs: number) {
  const g = buildGraph(design, entryId)
  return { g, ...step(g, entryId, rps, timeoutMs, new Map(), true) }
}

export function findCapacity(design: Design, entryId: string, sloMs: number, timeoutMs: number): Capacity {
  const g = buildGraph(design, entryId)
  // arrivals at r = 1 give each service's multiplier
  const unit = step(g, entryId, 1, timeoutMs, new Map(), true)
  let saturationRps = Infinity
  let bottleneckId: string | undefined
  for (const id of g.order) {
    const k = unit.svc[id]?.arrival ?? 0
    if (k <= 0) continue
    const r = serviceCapacity(g.byId.get(id)!) / k
    if (r < saturationRps) {
      saturationRps = r
      bottleneckId = id
    }
  }
  if (!isFinite(saturationRps)) return { sustainableRps: 0, saturationRps: 0 }
  const good = (r: number) => {
    const st = step(g, entryId, r, timeoutMs, new Map(), true)
    return st.successE >= 0.99 && st.p95E <= sloMs
  }
  let lo = 0
  let hi = saturationRps
  if (!good(1)) return { sustainableRps: 0, saturationRps, bottleneckId }
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2
    if (good(mid)) lo = mid
    else hi = mid
  }
  return { sustainableRps: lo, saturationRps, bottleneckId }
}

export function runLoadTest(design: Design, cfg: LoadConfig): LoadResult {
  const g = buildGraph(design, cfg.entryId)
  const backlog = new Map<string, number>()
  const ticks: Tick[] = []
  for (let t = 0; t < cfg.durationS; t++) {
    const offered = rateAt(cfg, t)
    const st = step(g, cfg.entryId, offered, cfg.timeoutMs, backlog, false)
    ticks.push({ t, offered, good: offered * st.successE, errorPct: (1 - st.successE) * 100, avgMs: st.avgE, p95Ms: st.p95E, svc: st.svc })
  }
  const services: SvcSummary[] = g.order.map((id) => ({
    id,
    peakUtil: Math.max(0, ...ticks.map((t) => t.svc[id]?.util ?? 0)),
    peakArrival: Math.max(0, ...ticks.map((t) => t.svc[id]?.arrival ?? 0)),
    capacity: serviceCapacity(g.byId.get(id)!),
  }))
  const capacity = findCapacity(design, cfg.entryId, cfg.sloMs, cfg.timeoutMs)
  const requests = ticks.reduce((a, t) => a + t.offered, 0)
  const failed = ticks.reduce((a, t) => a + t.offered - t.good, 0)
  const totals = {
    requests,
    failed,
    peakGood: Math.max(0, ...ticks.map((t) => t.good)),
    worstP95: Math.max(0, ...ticks.map((t) => t.p95Ms)),
    avgP95: ticks.reduce((a, t) => a + t.p95Ms * t.offered, 0) / Math.max(1, requests),
  }
  return { config: cfg, ticks, path: g.order, services, capacity, totals, recommendations: recommend(design, cfg, g, capacity) }
}

const fmt = (n: number) => (n >= 100 ? Math.round(n).toLocaleString() : n >= 10 || Number.isInteger(n) ? n.toFixed(0) : n.toFixed(1))

function recommend(design: Design, cfg: LoadConfig, g: Graph, cap: Capacity): string[] {
  const out: string[] = []
  const st = step(g, cfg.entryId, cfg.peakRps, cfg.timeoutMs, new Map(), true)
  const name = (id: string) => g.byId.get(id)?.name ?? id
  const entry = g.byId.get(cfg.entryId)
  for (const id of g.order) {
    const s = g.byId.get(id)!
    const t = st.svc[id]
    if (!t || t.util < 0.8) continue
    const r = role(s)
    if (isStateful(r)) {
      const calls = design.links.filter((l) => l.to === id && g.order.includes(l.from)).reduce((a, l) => a + l.calls, 0)
      out.push(
        `${s.name} would run at ${Math.round(t.util * 100)}% at ${fmt(cfg.peakRps)} req/s. Adding Compose replicas does not scale a ${templateById(s.template).label}: ` +
          (r === 'db' ? `put a cache (Redis) in front, reduce the ${fmt(calls)} quer${calls === 1 ? 'y' : 'ies'} per request, or give it a bigger machine.` : 'give it more CPU/memory or use a managed/clustered service.'),
      )
    } else {
      // per replica, including the CPU-limit factor, so the advice matches the capacity shown
      const need = Math.ceil(t.arrival / (replicaCapacity(s) * 0.7))
      const have = effectiveReplicas(s)
      const behindProxy = design.links.some((l) => l.to === id && g.byId.has(l.from) && role(g.byId.get(l.from)!) === 'proxy')
      const busy = `would get ${fmt(t.arrival)} req/s but ${have} replica${have > 1 ? 's handle' : ' handles'} about ${fmt(serviceCapacity(s))} (${Math.round(t.util * 100)}% busy).`
      if (r === 'proxy' && s.hostPort)
        out.push(`${s.name} ${busy} A proxy that publishes a host port cannot be scaled with Compose replicas: give it more CPU, or put an external load balancer in front of several proxies.`)
      else
        out.push(
          `Scale ${s.name} from ${have} to ${need} replica${need > 1 ? 's' : ''}: it ${busy}` +
            (!behindProxy && s.hostPort && need > 1 ? ' It publishes a host port, so put a reverse proxy in front first.' : ''),
        )
    }
  }
  if (st.p95E > cfg.sloMs && !out.length) {
    const contrib = g.order.map((id) => ({ id, ms: st.svc[id]?.avgMs ?? 0 })).sort((a, b) => b.ms - a.ms)
    out.push(`p95 latency would be about ${fmt(st.p95E)} ms, over your ${cfg.sloMs} ms target, even without overload. The slowest step is ${name(contrib[0].id)} (${fmt(contrib[0].ms)} ms per call): make it faster or call it fewer times per request.`)
  }
  if (cap.bottleneckId) {
    const b = name(cap.bottleneckId)
    if (cfg.peakRps <= cap.sustainableRps)
      out.push(`Your target of ${fmt(cfg.peakRps)} req/s fits. The design sustains about ${fmt(cap.sustainableRps)} req/s within the ${cfg.sloMs} ms p95 target; ${b} is the first thing to run out (saturates at ${fmt(cap.saturationRps)} req/s).`)
    else out.push(`The design sustains about ${fmt(cap.sustainableRps)} req/s within the ${cfg.sloMs} ms p95 target; ${b} is the bottleneck (it saturates at ${fmt(cap.saturationRps)} req/s).`)
  }
  if (entry && role(entry) !== 'proxy' && entry.replicas === 1 && !design.links.some((l) => l.to === entry.id))
    out.push(`All traffic enters through a single ${entry.name} container: if it restarts, the whole app is down. A proxy in front with 2+ replicas behind it avoids that.`)
  return out
}
