import { describe, expect, it } from 'vitest'
import { generate, starterDesign } from './design'
import { buildRunRequest, friendlyStatus, helperCommand, parseSse, planStages, summarizeMeasured, toHelperEvent, type RealPoint } from './helperClient'
import { defaultEntryId, rateAt, type LoadConfig } from './loadModel'

describe('SSE parsing', () => {
  it('splits complete messages and keeps the unfinished tail', () => {
    const { messages, rest } = parseSse(': connected\n\nevent: phase\ndata: {"phase":"building"}\n\nevent: point\ndata: {"t":0')
    expect(messages).toEqual([{ event: 'phase', data: '{"phase":"building"}' }])
    expect(rest).toBe('event: point\ndata: {"t":0')
    const next = parseSse(rest + ',"rps":5}\n\n')
    expect(next.messages).toEqual([{ event: 'point', data: '{"t":0,"rps":5}' }])
    expect(next.rest).toBe('')
  })
  it('handles CRLF, multi-line data and missing event names', () => {
    const { messages } = parseSse('data: a\r\ndata: b\r\n\r\nevent:log\ndata:{"line":"x"}\n\n')
    expect(messages).toEqual([
      { event: 'message', data: 'a\nb' },
      { event: 'log', data: '{"line":"x"}' },
    ])
  })
  it('turns messages into typed, sanitised events', () => {
    expect(toHelperEvent({ event: 'phase', data: '{"phase":"error","message":"boom","logTail":["a",1]}' })).toEqual({ type: 'phase', phase: 'error', message: 'boom', logTail: ['a'] })
    expect(toHelperEvent({ event: 'phase', data: '{"phase":"hacked"}' })).toBeNull()
    expect(toHelperEvent({ event: 'point', data: '{"t":3,"rps":10,"ok":9,"p50":"x","p95":-4,"errorPct":250,"svc":{"api":{"cpu":12}}}' })).toEqual({
      type: 'point',
      point: { t: 3, rps: 10, ok: 9, p50: 0, p95: 0, errorPct: 100, dropped: 0, offered: 0, svc: { api: { cpu: 12, memMb: 0 } } },
    })
    expect(toHelperEvent({ event: 'log', data: '{"line":"Step 1/5"}' })).toEqual({ type: 'log', line: 'Step 1/5' })
    expect(toHelperEvent({ event: 'point', data: 'not json' })).toBeNull()
    expect(toHelperEvent({ event: 'other', data: '{}' })).toBeNull()
  })
})

describe('plan from the load-test settings', () => {
  const rateFromStages = (p: ReturnType<typeof planStages>, t: number) => {
    let from = p.startRate
    let at = 0
    for (const s of p.stages) {
      if (t < at + s.durationS) return from + ((s.target - from) * (t - at)) / s.durationS
      at += s.durationS
      from = s.target
    }
    return from
  }
  for (const pattern of ['constant', 'ramp', 'spike', 'steps'] as const)
    for (const D of [30, 60, 120]) {
      it(`${pattern} over ${D}s lasts exactly D and follows rateAt`, () => {
        const p = planStages(pattern, 400, D)
        expect(p.stages.reduce((a, s) => a + s.durationS, 0)).toBe(D)
        expect(p.stages.every((s) => Number.isInteger(s.durationS) && s.durationS >= 1 && Number.isInteger(s.target))).toBe(true)
        // compare away from the step edges, where k6 ramps over 1 s
        for (const t of [0.1, 0.2, 0.3, 0.45, 0.5, 0.65, 0.8, 0.95].map((f) => Math.round(f * D) + 0.5))
          if (pattern === 'ramp' || Math.abs(rateFromStages(p, t) - rateFromStages(p, t - 1)) < 1) expect(rateFromStages(p, t)).toBeCloseTo(rateAt({ pattern, peakRps: 400, durationS: D }, t), -1)
      })
    }
})

describe('run request', () => {
  const design = starterDesign()
  const files = generate(design).files
  const cfg: LoadConfig = { entryId: defaultEntryId(design), pattern: 'ramp', peakRps: 50, durationS: 30, timeoutMs: 5000, sloMs: 300 }
  it('targets the proxy routes by link weight and asks for placeholders', () => {
    const r = buildRunRequest(design, files, cfg)
    if (!r.ok) throw new Error(r.error)
    expect(r.request.plan.entry).toEqual({ service: 'proxy', port: 80 })
    expect(r.request.plan.targets).toEqual([
      { path: '/', weight: 1 },
      { path: '/api/', weight: 3 },
    ])
    expect(r.request.placeholders).toEqual({ web: { kind: 'static', port: 80 }, api: { kind: 'node', port: 3000 }, worker: { kind: 'node', port: undefined } })
    expect(r.request.files.map((f) => f.path)).toContain('compose.yaml')
  })
  it('explains why a run cannot start', () => {
    const worker = design.services.find((s) => s.name === 'worker')!
    expect(buildRunRequest(design, files, { ...cfg, entryId: worker.id })).toMatchObject({ ok: false, error: expect.stringContaining('container port') })
    expect(buildRunRequest(design, files, { ...cfg, peakRps: 9000 })).toMatchObject({ ok: false })
    expect(buildRunRequest(design, files, { ...cfg, entryId: 'nope' })).toMatchObject({ ok: false })
  })
})

describe('measured summary', () => {
  const pt = (t: number, ok: number, rps: number, p95: number, offered = rps, dropped = 0): RealPoint => ({ t, rps, ok, p50: p95 / 2, p95, errorPct: rps ? ((rps - ok) / rps) * 100 : 0, dropped, offered, svc: {} })
  it('finds the highest rate that met the target', () => {
    const s = summarizeMeasured([pt(0, 100, 100, 50), pt(1, 200, 200, 120), pt(2, 250, 300, 900), pt(3, 210, 210, 350)], 300)
    expect(s).toMatchObject({ sustainableRps: 200, broke: true, peakOk: 250, worstP95: 900, requests: 810, failed: 50 })
    expect(s.errorPct).toBeCloseTo((50 / 810) * 100)
  })
  it('says when the system never broke, and counts dropped iterations as a miss', () => {
    expect(summarizeMeasured([pt(0, 50, 50, 10), pt(1, 100, 100, 12)], 300)).toMatchObject({ sustainableRps: 100, broke: false })
    expect(summarizeMeasured([pt(0, 50, 50, 10), pt(1, 60, 60, 12, 100, 40)], 300)).toMatchObject({ sustainableRps: 50, broke: true })
  })
})

describe('messages and command', () => {
  it('gives friendly errors', () => {
    expect(friendlyStatus(0, undefined, 7337)).toMatch(/Can't reach the helper on 127.0.0.1:7337/)
    expect(friendlyStatus(401, 'x', 7337)).toMatch(/token/)
    expect(friendlyStatus(409, undefined, 7337)).toMatch(/already running/)
    expect(friendlyStatus(400, 'plan.stages must have', 7337)).toBe('plan.stages must have')
  })
  it('adds --origin / --port only when needed', () => {
    expect(helperCommand(7337, 'http://localhost:5173')).toBe('node helper/infralens-helper.mjs')
    expect(helperCommand(7400, 'https://infralens.example')).toBe('node helper/infralens-helper.mjs --port 7400 --origin https://infralens.example')
  })
})
