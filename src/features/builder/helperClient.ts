/**
 * Talking to the optional local load-test helper (helper/infralens-helper.mjs).
 *
 * The web app has no backend. This module only ever contacts http://127.0.0.1:<port>, and only
 * when the user clicks Connect / Run real test / Cancel. Events come over Server-Sent Events,
 * read with fetch() (EventSource cannot send the Authorization header) and parsed here.
 */
import type { SourceFile } from '../../core/model/build'
import type { Design } from './design'
import type { LoadConfig, Pattern } from './loadModel'
import { templateById } from './templates'

export const DEFAULT_HELPER_PORT = 7337
/** origins the helper allows without --origin */
export const HELPER_DEFAULT_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173']
/** the helper refuses higher rates */
export const HELPER_MAX_RPS = 5000

export interface HelperHealth {
  name: string
  version: string
  dryRun: boolean
  k6Image: string
  docker: { available: boolean; version?: string; error?: string }
  compose: { available: boolean; version?: string; error?: string }
  activeRun: { id: string; phase: string } | null
}

export type Phase = 'preparing' | 'building' | 'starting' | 'warming' | 'running' | 'stopping' | 'done' | 'error' | 'cancelled'
export const PHASES: Phase[] = ['preparing', 'building', 'starting', 'warming', 'running', 'stopping', 'done', 'error', 'cancelled']
export const isTerminal = (p: Phase) => p === 'done' || p === 'error' || p === 'cancelled'

export interface RealPoint {
  t: number
  /** requests completed in this second */
  rps: number
  /** of which succeeded */
  ok: number
  p50: number
  p95: number
  errorPct: number
  /** iterations k6 could not start (not enough VUs: the system is too slow) */
  dropped: number
  /** planned arrival rate */
  offered: number
  /** per compose service: CPU % (100 = one core) and memory MB, replicas summed */
  svc: Record<string, { cpu: number; memMb: number }>
}

export type HelperEvent =
  | { type: 'phase'; phase: Phase; message: string; logTail: string[] }
  | { type: 'point'; point: RealPoint }
  | { type: 'log'; line: string }

// ---------- SSE parsing

export interface SseMessage {
  event: string
  data: string
}

/** split a text/event-stream buffer into complete messages; `rest` is the unfinished tail */
export function parseSse(buffer: string): { messages: SseMessage[]; rest: string } {
  const text = buffer.replace(/\r\n?/g, '\n')
  const blocks = text.split('\n\n')
  const rest = blocks.pop() ?? ''
  const messages: SseMessage[] = []
  for (const block of blocks) {
    let event = 'message'
    const data: string[] = []
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue
      const i = line.indexOf(':')
      const field = i < 0 ? line : line.slice(0, i)
      const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '')
      if (field === 'event') event = value
      else if (field === 'data') data.push(value)
    }
    if (data.length) messages.push({ event, data: data.join('\n') })
  }
  return { messages, rest }
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)

/** validate an SSE message from the helper into a typed event (null = ignore) */
export function toHelperEvent(m: SseMessage): HelperEvent | null {
  let d: Record<string, unknown>
  try {
    d = JSON.parse(m.data)
  } catch {
    return null
  }
  if (!d || typeof d !== 'object') return null
  if (m.event === 'phase') {
    const phase = d.phase as Phase
    if (!PHASES.includes(phase)) return null
    return { type: 'phase', phase, message: typeof d.message === 'string' ? d.message : '', logTail: Array.isArray(d.logTail) ? d.logTail.filter((l): l is string => typeof l === 'string') : [] }
  }
  if (m.event === 'log') return typeof d.line === 'string' ? { type: 'log', line: d.line } : null
  if (m.event === 'point') {
    const svc: RealPoint['svc'] = {}
    if (d.svc && typeof d.svc === 'object')
      for (const [k, v] of Object.entries(d.svc as Record<string, { cpu?: unknown; memMb?: unknown }>)) svc[k] = { cpu: num(v?.cpu), memMb: num(v?.memMb) }
    return {
      type: 'point',
      point: { t: Math.floor(num(d.t)), rps: num(d.rps), ok: num(d.ok), p50: num(d.p50), p95: num(d.p95), errorPct: Math.min(100, num(d.errorPct)), dropped: num(d.dropped), offered: num(d.offered), svc },
    }
  }
  return null
}

// ---------- plan

export interface Stage {
  target: number
  durationS: number
}

/** the builder's traffic patterns as k6 ramping-arrival-rate stages (same shapes as `rateAt`) */
export function planStages(pattern: Pattern, peakRps: number, durationS: number): { startRate: number; stages: Stage[] } {
  const P = Math.max(1, Math.round(peakRps))
  const D = Math.max(4, Math.round(durationS))
  const q = Math.max(1, Math.round(P / 4))
  const out: Stage[] = []
  const add = (target: number, d: number) => d > 0 && out.push({ target, durationS: d })
  let startRate = P
  switch (pattern) {
    case 'ramp': {
      startRate = 0
      const up = Math.round(0.7 * D)
      add(P, up)
      add(P, D - up)
      break
    }
    case 'spike': {
      startRate = q
      const a = Math.round(0.4 * D)
      const b = Math.max(a + 2, Math.round(0.55 * D))
      add(q, a)
      add(P, 1)
      add(P, b - a - 1)
      add(q, Math.min(1, D - b))
      add(q, D - b - 1)
      break
    }
    case 'steps': {
      startRate = q
      let used = 0
      for (let i = 1; i <= 4; i++) {
        const end = Math.round((i * D) / 4)
        const target = Math.round((i * P) / 4)
        if (i > 1) {
          add(target, 1)
          used += 1
        }
        add(target, end - used)
        used = end
      }
      break
    }
    default:
      add(P, D)
  }
  return { startRate, stages: out }
}

// ---------- run request

export interface RunRequest {
  files: SourceFile[]
  plan: {
    entry: { service: string; port: number }
    targets: { path: string; weight: number }[]
    startRate: number
    stages: Stage[]
    timeoutMs: number
  }
  placeholders: Record<string, { kind: string; port?: number }>
}

/** what to send for a real run, or a readable reason it can't run */
export function buildRunRequest(design: Design, files: SourceFile[], cfg: LoadConfig): { ok: true; request: RunRequest } | { ok: false; error: string } {
  const entry = design.services.find((s) => s.id === cfg.entryId)
  if (!entry) return { ok: false, error: 'Pick the service traffic enters at.' }
  if (!entry.containerPort) return { ok: false, error: `${entry.name} has no container port, so k6 cannot send it HTTP requests. Set one in its settings.` }
  if (cfg.peakRps > HELPER_MAX_RPS) return { ok: false, error: `Real tests are limited to ${HELPER_MAX_RPS.toLocaleString()} req/s. Lower the peak.` }
  // a proxy routes by path (nginxConf: first upstream at /, others at /<name>/), so k6 picks paths by link weight
  let targets = [{ path: '/', weight: 1 }]
  if (templateById(entry.template).role === 'proxy') {
    const routes = design.links
      .filter((l) => l.from === entry.id)
      .map((l) => ({ l, s: design.services.find((s) => s.id === l.to) }))
      .filter((x) => !!x.s?.containerPort)
      .map((x, i) => ({ path: i === 0 ? '/' : `/${x.s!.name}/`, weight: Math.max(0, x.l.calls) }))
      .filter((r) => r.weight > 0)
    if (routes.length) targets = routes
  }
  const placeholders: RunRequest['placeholders'] = {}
  for (const s of design.services) {
    const kind = templateById(s.template).build
    if (s.build && kind) placeholders[s.name] = { kind, port: s.containerPort }
  }
  const { startRate, stages } = planStages(cfg.pattern, cfg.peakRps, cfg.durationS)
  return {
    ok: true,
    request: { files, plan: { entry: { service: entry.name, port: entry.containerPort }, targets, startRate, stages, timeoutMs: cfg.timeoutMs }, placeholders },
  }
}

// ---------- measured summary

export interface MeasuredSummary {
  requests: number
  failed: number
  errorPct: number
  peakOk: number
  worstP95: number
  /** highest succeeded req/s in a second with < 1% errors, p95 within target and no dropped iterations */
  sustainableRps: number
  /** some second missed the target: sustainableRps is a real limit, not just the peak tested */
  broke: boolean
  peakOffered: number
}

export function summarizeMeasured(points: RealPoint[], sloMs: number): MeasuredSummary {
  let requests = 0
  let failed = 0
  let peakOk = 0
  let worstP95 = 0
  let sustainableRps = 0
  let broke = false
  let peakOffered = 0
  for (const p of points) {
    requests += p.rps
    failed += p.rps - p.ok
    peakOk = Math.max(peakOk, p.ok)
    worstP95 = Math.max(worstP95, p.p95)
    peakOffered = Math.max(peakOffered, p.offered)
    if (p.rps <= 0 && p.dropped <= 0) continue
    const good = p.errorPct < 1 && p.p95 <= sloMs && p.dropped <= Math.max(1, p.offered * 0.01)
    if (good) sustainableRps = Math.max(sustainableRps, p.ok)
    else broke = true
  }
  return { requests, failed, errorPct: requests ? (failed / requests) * 100 : 0, peakOk, worstP95, sustainableRps, broke, peakOffered }
}

// ---------- HTTP

export class HelperError extends Error {
  status: number
  constructor(message: string, status = 0) {
    super(message)
    this.status = status
  }
}

export const helperBase = (port: number) => `http://127.0.0.1:${port}`

/** the command shown in the UI, with the flags this page needs */
export function helperCommand(port: number, origin: string) {
  const flags = [port !== DEFAULT_HELPER_PORT ? `--port ${port}` : '', HELPER_DEFAULT_ORIGINS.includes(origin) ? '' : `--origin ${origin}`].filter(Boolean)
  return ['node helper/infralens-helper.mjs', ...flags].join(' ')
}

/** a readable message for a failed call */
export function friendlyStatus(status: number, serverMessage: string | undefined, port: number): string {
  switch (status) {
    case 0:
      return `Can't reach the helper on 127.0.0.1:${port}. Is it running? Start it with the command above. If it is running, check the port, and that it allows this page (the --origin flag).`
    case 401:
      return 'The helper rejected the token. Copy the token it printed when it started: it changes every time the helper restarts.'
    case 403:
      return serverMessage ?? 'The helper refused this page. Restart it with --origin set to this page’s address.'
    case 409:
      return 'Another test is already running on the helper. Cancel it first.'
    case 503:
      return serverMessage ?? 'Docker is not available on this machine.'
    default:
      return serverMessage ?? `The helper answered with an error (HTTP ${status}).`
  }
}

async function call(port: number, token: string, path: string, init: RequestInit = {}): Promise<Response> {
  let res: Response
  try {
    res = await fetch(helperBase(port) + path, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) }, cache: 'no-store', credentials: 'omit' })
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e
    throw new HelperError(friendlyStatus(0, undefined, port), 0)
  }
  if (!res.ok) {
    let msg: string | undefined
    try {
      msg = ((await res.json()) as { error?: string }).error
    } catch {
      /* not JSON */
    }
    throw new HelperError(friendlyStatus(res.status, msg, port), res.status)
  }
  return res
}

export async function getHealth(port: number, token: string, signal?: AbortSignal): Promise<HelperHealth> {
  const h = (await (await call(port, token, '/health', { signal })).json()) as HelperHealth
  if (h?.name !== 'infralens-helper') throw new HelperError(`Something else is answering on port ${port}: it is not the InfraLens helper.`)
  return h
}

export async function startRun(port: number, token: string, req: RunRequest): Promise<{ id: string; durationS: number; placeholders: string[]; dryRun: boolean }> {
  const res = await call(port, token, '/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req) })
  return res.json()
}

export async function cancelRun(port: number, token: string, id: string): Promise<void> {
  await call(port, token, `/runs/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

/** read the run's event stream until it ends (the helper closes it after the final phase) */
export async function streamEvents(port: number, token: string, id: string, onEvent: (e: HelperEvent) => void, signal: AbortSignal): Promise<void> {
  const res = await call(port, token, `/runs/${encodeURIComponent(id)}/events`, { signal, headers: { Accept: 'text/event-stream' } })
  if (!res.body) throw new HelperError('The helper sent no event stream.')
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    const { messages, rest } = parseSse(buf + value)
    buf = rest
    for (const m of messages) {
      const ev = toHelperEvent(m)
      if (ev) onEvent(ev)
    }
  }
}
