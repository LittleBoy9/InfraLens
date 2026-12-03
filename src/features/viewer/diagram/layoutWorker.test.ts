import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ElkNode } from 'elkjs/lib/elk-api'
import { buildProject } from '../../../core/model/build'
import { computeView } from '../../../core/model/view'
import { inThreadElk, layoutBest, type LayoutResult } from '../../../core/model/layout'
import { awsSample } from '../../../samples/aws'
import { createLayoutRunner, type WorkerLike } from './layoutWorker'

const view = computeView(buildProject(awsSample), 'easy')

type Mode = 'ok' | 'no-load' | 'crash-on-layout' | 'slow'

/** speaks elk-worker.min.js's protocol, laying out with elkjs on this thread */
class FakeWorker implements WorkerLike {
  onmessage: WorkerLike['onmessage'] = null
  onerror: WorkerLike['onerror'] = null
  terminated = false
  layouts = 0
  readonly mode: Mode

  constructor(mode: Mode) {
    this.mode = mode
  }

  postMessage(raw: unknown): void {
    const msg = structuredClone(raw) as { id: number; cmd: string; graph?: ElkNode }
    setTimeout(async () => {
      if (this.terminated) return
      if (this.mode === 'no-load') return this.onerror?.(new Event('error'))
      if (msg.cmd === 'register') return this.onmessage?.({ data: { id: msg.id } })
      this.layouts++
      if (this.mode === 'crash-on-layout') return this.onerror?.(new Event('error'))
      if (this.mode === 'slow') await new Promise((r) => setTimeout(r, 200))
      const data = await inThreadElk.layout(msg.graph!)
      if (!this.terminated) this.onmessage?.({ data: { id: msg.id, data } })
    }, 0)
  }

  terminate(): void {
    this.terminated = true
  }
}

function factoryOf(mode: Mode) {
  const made: FakeWorker[] = []
  const factory = () => {
    const w = new FakeWorker(mode)
    made.push(w)
    return w
  }
  return { factory, made }
}

const plain = (r: LayoutResult | null) => r && { ...r, positions: Object.fromEntries(r.positions) }
const expected = async (choice: 'AUTO' | 'RIGHT') => plain(await layoutBest(view, choice, 1200, 800))

describe('layout runner', () => {
  afterEach(() => vi.restoreAllMocks())

  it('lays out in workers, one per direction for AUTO, same result as the main thread', async () => {
    const { factory, made } = factoryOf('ok')
    const runner = createLayoutRunner(factory)
    expect(plain(await runner.run(view, 'AUTO', 1200, 800))).toEqual(await expected('AUTO'))
    expect(made.length).toBe(2)
    expect(made.map((w) => w.layouts)).toEqual([1, 1])
    // workers are reused
    expect(plain(await runner.run(view, 'RIGHT', 1200, 800))).toEqual(await expected('RIGHT'))
    expect(made.length).toBe(2)
    runner.dispose()
    expect(made.every((w) => w.terminated)).toBe(true)
  })

  it('falls back to the main thread when there is no Worker (Node)', async () => {
    const runner = createLayoutRunner(null)
    expect(runner.usingWorkers).toBe(false)
    expect(plain(await runner.run(view, 'AUTO', 1200, 800))).toEqual(await expected('AUTO'))
  })

  it('falls back to the main thread when the worker cannot start, and stops trying workers', async () => {
    const warn = vi.spyOn(console, 'warn')
    const { factory, made } = factoryOf('no-load')
    const runner = createLayoutRunner(factory)
    expect(plain(await runner.run(view, 'AUTO', 1200, 800))).toEqual(await expected('AUTO'))
    expect(runner.usingWorkers).toBe(false)
    const before = made.length
    expect(plain(await runner.run(view, 'RIGHT', 1200, 800))).toEqual(await expected('RIGHT'))
    expect(made.length).toBe(before)
    // a dead worker is not an ELK error: no "retrying flat" warning
    expect(warn).not.toHaveBeenCalled()
  })

  it('falls back to the main thread when a worker dies mid-layout, but keeps using workers', async () => {
    const warn = vi.spyOn(console, 'warn')
    const { factory } = factoryOf('crash-on-layout')
    const runner = createLayoutRunner(factory)
    expect(plain(await runner.run(view, 'AUTO', 1200, 800))).toEqual(await expected('AUTO'))
    expect(runner.usingWorkers).toBe(true)
    expect(warn).not.toHaveBeenCalled()
  })

  it('a newer run wins: the stale one resolves to null and its busy worker is terminated', async () => {
    const { factory, made } = factoryOf('slow')
    const runner = createLayoutRunner(factory)
    const stale = runner.run(view, 'RIGHT', 1200, 800)
    await new Promise((r) => setTimeout(r, 20)) // let the first layout reach the worker
    const fresh = runner.run(view, 'RIGHT', 1200, 800)
    expect(await stale).toBeNull()
    expect(plain(await fresh)).toEqual(await expected('RIGHT'))
    expect(made[0].terminated).toBe(true)
    expect(made.length).toBe(2)
    runner.dispose()
  })

  it('dispose resolves the running layout to null', async () => {
    const { factory } = factoryOf('slow')
    const runner = createLayoutRunner(factory)
    const p = runner.run(view, 'AUTO', 1200, 800)
    await new Promise((r) => setTimeout(r, 20))
    runner.dispose()
    expect(await p).toBeNull()
  })
})
