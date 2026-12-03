/**
 * State for real load tests through the local helper. A module-level store (not component
 * state) so a running test keeps streaming while the user switches builder tabs.
 *
 * The token and port live only in this module's memory: never in localStorage/sessionStorage,
 * gone on reload. Nothing here contacts the helper until the user clicks Connect / Run / Cancel.
 */
import { useSyncExternalStore } from 'react'
import type { SourceFile } from '../../core/model/build'
import type { Design } from './design'
import { runLoadTest, type LoadConfig, type LoadResult } from './loadModel'
import {
  buildRunRequest,
  cancelRun,
  DEFAULT_HELPER_PORT,
  getHealth,
  HelperError,
  isTerminal,
  startRun,
  streamEvents,
  type HelperEvent,
  type HelperHealth,
  type Phase,
  type RealPoint,
} from './helperClient'

export type LoadMode = 'model' | 'real'

export interface RealRun {
  id: string
  phase: Phase
  /** last working phase reached before stopping (shows where an error or cancel happened) */
  reached: Phase
  message: string
  points: RealPoint[]
  /** last build / start output lines */
  log: string[]
  /** command output that explains an error */
  logTail: string[]
  durationS: number
  sloMs: number
  /** the queueing model for the same plan, for side-by-side charts */
  model: LoadResult
  /** services as they were when the test started (names → ids, replicas, CPU limits) */
  services: { id: string; name: string; replicas: number; cpus?: number }[]
  /** compose.yaml the test ran, to flag results that no longer match the design */
  compose: string
  dryRun: boolean
  placeholders: string[]
}

export interface RealState {
  mode: LoadMode
  port: number
  token: string
  conn: { status: 'idle' | 'connecting' | 'ok' | 'error'; health?: HelperHealth; error?: string }
  durationS: number
  starting: boolean
  startError?: string
  run: RealRun | null
}

let state: RealState = { mode: 'model', port: DEFAULT_HELPER_PORT, token: '', conn: { status: 'idle' }, durationS: 60, starting: false, run: null }
const listeners = new Set<() => void>()
let stream: AbortController | null = null

const set = (patch: Partial<RealState> | ((s: RealState) => Partial<RealState>)) => {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }
  for (const l of listeners) l()
}
const setRun = (patch: Partial<RealRun>) => set((s) => (s.run ? { run: { ...s.run, ...patch } } : {}))

export function useRealLoad(): RealState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => state,
    () => state,
  )
}

const message = (e: unknown) => (e instanceof HelperError ? e.message : `Unexpected error: ${(e as Error)?.message ?? e}`)

export const realActions = {
  setMode: (mode: LoadMode) => set({ mode }),
  setPort: (port: number) => set({ port, conn: { status: 'idle' } }),
  setToken: (token: string) => set({ token: token.trim(), conn: { status: 'idle' } }),
  setDuration: (durationS: number) => set({ durationS }),

  async connect() {
    const { port, token } = state
    if (!token) return set({ conn: { status: 'error', error: 'Paste the token the helper printed when it started.' } })
    set({ conn: { status: 'connecting' } })
    try {
      const health = await getHealth(port, token, AbortSignal.timeout(15000))
      set({ conn: { status: 'ok', health } })
    } catch (e) {
      set({ conn: { status: 'error', error: (e as Error)?.name === 'TimeoutError' ? 'The helper did not answer in time.' : message(e) } })
    }
  },

  async run(design: Design, files: SourceFile[], cfg: LoadConfig) {
    if (state.starting || (state.run && !isTerminal(state.run.phase))) return
    const c = { ...cfg, durationS: state.durationS }
    const req = buildRunRequest(design, files, c)
    if (!req.ok) return set({ startError: req.error })
    set({ starting: true, startError: undefined })
    const { port, token } = state
    try {
      const started = await startRun(port, token, req.request)
      stream?.abort()
      stream = new AbortController()
      set({
        starting: false,
        run: {
          id: started.id,
          phase: 'preparing',
          reached: 'preparing',
          message: 'Starting…',
          points: [],
          log: [],
          logTail: [],
          durationS: c.durationS,
          sloMs: c.sloMs,
          model: runLoadTest(design, c),
          services: design.services.map((s) => ({ id: s.id, name: s.name, replicas: s.replicas, cpus: s.cpus })),
          compose: files.find((f) => f.path === 'compose.yaml')?.content ?? '',
          dryRun: started.dryRun,
          placeholders: started.placeholders,
        },
      })
      void follow(started.id, stream.signal)
    } catch (e) {
      set({ starting: false, startError: message(e) })
      if (e instanceof HelperError && (e.status === 0 || e.status === 401)) set({ conn: { status: 'error', error: e.message } })
    }
  },

  async cancel() {
    const run = state.run
    if (!run || isTerminal(run.phase)) return
    setRun({ phase: 'stopping', message: 'Cancelling: removing containers, volumes and images…' })
    try {
      await cancelRun(state.port, state.token, run.id)
      if (state.run?.id === run.id && !isTerminal(state.run.phase)) setRun({ phase: 'cancelled', message: 'Cancelled; everything was removed' })
    } catch (e) {
      setRun({ phase: 'error', message: message(e) })
    }
  },

  /** cancel a run started elsewhere (e.g. before a page reload) */
  async cancelRemote(id: string) {
    try {
      await cancelRun(state.port, state.token, id)
    } catch {
      /* reconnect below shows the state */
    }
    await realActions.connect()
  },

  clear: () => set({ run: null, startError: undefined }),
}

async function follow(id: string, signal: AbortSignal) {
  const onEvent = (e: HelperEvent) => {
    if (state.run?.id !== id) return
    if (e.type === 'point') setRun({ points: [...state.run.points.filter((p) => p.t !== e.point.t), e.point].sort((a, b) => a.t - b.t) })
    else if (e.type === 'log') setRun({ log: [...state.run.log.slice(-11), e.line] })
    else
      setRun({
        phase: e.phase,
        message: e.message,
        ...(e.logTail.length ? { logTail: e.logTail } : {}),
        ...(e.phase !== 'stopping' && !isTerminal(e.phase) ? { reached: e.phase } : {}),
      })
  }
  try {
    await streamEvents(state.port, state.token, id, onEvent, signal)
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') return
    if (state.run?.id === id && !isTerminal(state.run.phase)) setRun({ phase: 'error', message: `Lost the connection to the helper. ${message(e)}` })
    return
  }
  if (state.run?.id === id && !isTerminal(state.run.phase) && state.run.phase !== 'stopping')
    setRun({ phase: 'error', message: 'The helper closed the event stream early (was it stopped?). It cleans up on exit.' })
}
