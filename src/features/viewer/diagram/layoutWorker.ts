// Runs ELK in Web Workers so laying out a big diagram doesn't freeze the page.
//
// elkjs ships a classic worker script (elk-worker.min.js) that answers
// { id, cmd: 'register' | 'layout', … } messages with { id, data } or { id, error }. It is
// copied to dist as-is (`?url`) and started as a classic Worker. AUTO lays out both
// directions at once, one worker each. A new run terminates workers still busy with the
// previous one (an old 10 s layout must not delay the new one); the old run resolves to null.
// If workers are unavailable or fail, the run falls back to elkjs on the main thread.
import elkWorkerUrl from 'elkjs/lib/elk-worker.min.js?url'
import type { ElkNode } from 'elkjs/lib/elk-api'
import { inThreadElk, layoutBest, type Direction, type DirectionChoice, type ElkEngine, type LayoutResult } from '../../../core/model/layout'
import type { ViewGraph } from '../../../core/model/view'

/** the parts of `Worker` used here (tests pass a fake) */
export interface WorkerLike {
  postMessage(msg: unknown): void
  terminate(): void
  onmessage: ((ev: { data: unknown }) => void) | null
  onerror: ((ev: unknown) => void) | null
}

export type WorkerFactory = () => WorkerLike

// same list elkjs's own API registers, so worker and main-thread layouts are identical
const ALGORITHMS = ['layered', 'stress', 'mrtree', 'radial', 'force', 'disco', 'sporeOverlap', 'sporeCompaction', 'rectpacking']

const defaultFactory: WorkerFactory | null =
  typeof Worker === 'undefined' ? null : () => new Worker(elkWorkerUrl, { type: 'classic', name: 'elk-layout' }) as unknown as WorkerLike

interface Reply {
  id: number
  data?: unknown
  error?: unknown
}

/** one worker; `layout` rejects if the worker dies, fails to load or is terminated */
class ElkWorker implements ElkEngine {
  private readonly worker: WorkerLike
  private readonly pending = new Map<number, { resolve: (g: ElkNode) => void; reject: (e: unknown) => void }>()
  private nextId = 1
  /** set once the worker answered its first message (the script loaded and runs) */
  ready = false
  dead = false
  private readonly onDead: (w: ElkWorker, failed: boolean) => void

  constructor(factory: WorkerFactory, onDead: (w: ElkWorker, failed: boolean) => void) {
    this.onDead = onDead
    this.worker = factory()
    this.worker.onmessage = (ev) => {
      const msg = ev.data as Reply
      this.ready = true
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      if (msg.error !== undefined) p.reject(msg.error instanceof Error ? msg.error : new Error(String((msg.error as { message?: string })?.message ?? msg.error)))
      else p.resolve(msg.data as ElkNode)
    }
    // script failed to load, or an uncaught error inside the worker (e.g. an error it can't post back)
    this.worker.onerror = (ev) => {
      ;(ev as { preventDefault?: () => void })?.preventDefault?.()
      this.kill(new Error('ELK layout worker failed'), true)
    }
    this.send({ cmd: 'register', algorithms: ALGORITHMS }).catch(() => {})
  }

  get busy(): boolean {
    return this.pending.size > 0
  }

  layout(graph: ElkNode): Promise<ElkNode> {
    return this.send({ cmd: 'layout', graph, layoutOptions: {}, options: { logging: false, measureExecutionTime: false } })
  }

  /** terminate the worker; `failed` = it broke (vs. we stopped it) */
  kill(reason: unknown, failed = false): void {
    if (this.dead) return
    this.dead = true
    this.worker.terminate()
    for (const p of this.pending.values()) p.reject(reason)
    this.pending.clear()
    this.onDead(this, failed)
  }

  private send(msg: Record<string, unknown>): Promise<ElkNode> {
    if (this.dead) return Promise.reject(new Error('ELK layout worker is gone'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        this.worker.postMessage({ ...msg, id })
      } catch (err) {
        this.pending.delete(id)
        reject(err)
      }
    })
  }
}

export interface LayoutRunner {
  /** lay out `view`; resolves to null if a newer run (or dispose) superseded this one */
  run(view: ViewGraph, choice: DirectionChoice, screenW: number, screenH: number): Promise<LayoutResult | null>
  /** stop all work and terminate the workers (the runner stays usable) */
  dispose(): void
  /** true while layouts go to workers (false after a worker failed to start) */
  readonly usingWorkers: boolean
}

export function createLayoutRunner(factory: WorkerFactory | null = defaultFactory): LayoutRunner {
  // slot 0 lays out RIGHT (or the chosen direction), slot 1 lays out DOWN for AUTO
  const slots: (ElkWorker | null)[] = [null, null]
  let enabled = factory !== null
  let current: AbortController | null = null

  const slot = (i: number): ElkWorker => {
    let w = slots[i]
    if (!w || w.dead) {
      w = new ElkWorker(factory!, (dead, failed) => {
        // a worker that failed before it ever answered couldn't start (blocked, 404 …): stop trying
        if (failed && !dead.ready) enabled = false
        if (slots[i] === dead) slots[i] = null
      })
      slots[i] = w
    }
    return w
  }

  // abort the previous run first, so its layoutView sees the abort and doesn't retry or warn
  const stop = (reason: unknown, onlyBusy: boolean) => {
    current?.abort(reason)
    current = null
    for (const w of slots) if (w && (!onlyBusy || w.busy)) w.kill(reason)
  }

  return {
    get usingWorkers() {
      return enabled
    },
    async run(view, choice, screenW, screenH) {
      const superseded = new DOMException('Layout superseded', 'AbortError')
      stop(superseded, true)
      const ctrl = new AbortController()
      current = ctrl
      const { signal } = ctrl
      try {
        if (enabled) {
          // a dying worker aborts this attempt, so layoutView doesn't take it for an ELK error
          // (no "retrying flat" warning) and the run goes straight to the main thread
          const broke = new AbortController()
          const elkFor = (d: Direction): ElkEngine => {
            const w = slot(choice === 'AUTO' && d === 'DOWN' ? 1 : 0)
            return {
              layout: (g) =>
                w.layout(g).catch((err: unknown) => {
                  if (w.dead && !signal.aborted) broke.abort(err)
                  throw err
                }),
            }
          }
          try {
            return await layoutBest(view, choice, screenW, screenH, { elkFor, signal: AbortSignal.any([signal, broke.signal]) })
          } catch {
            if (signal.aborted) return null
            // the worker failed: fall through to the main thread
          }
        }
        const res = await layoutBest(view, choice, screenW, screenH, { elkFor: () => inThreadElk, signal })
        return signal.aborted ? null : res
      } finally {
        if (current === ctrl) current = null
      }
    },
    dispose() {
      stop(new DOMException('Layout runner disposed', 'AbortError'), false)
    },
  }
}
