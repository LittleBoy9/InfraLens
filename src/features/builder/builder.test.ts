import { describe, expect, it } from 'vitest'
import { generate, newService, starterDesign, uid, type Design } from './design'
import { validate } from './validate'
import { findCapacity, runLoadTest } from './loadModel'
import { buildProject } from '../../core/model/build'

const byName = (d: Design, name: string) => d.services.find((s) => s.name === name)!

describe('generate', () => {
  const d = starterDesign()
  const files = generate(d).files
  const file = (p: string) => files.find((f) => f.path === p)?.content ?? ''

  it('writes compose.yaml, .env, nginx config and starter Dockerfiles', () => {
    expect(files.map((f) => f.path)).toEqual(expect.arrayContaining(['compose.yaml', '.env', 'proxy/default.conf', 'api/Dockerfile', 'web/Dockerfile']))
  })

  it('quotes port mappings and wires connections into env + depends_on', () => {
    const yaml = file('compose.yaml')
    expect(yaml).toContain('- "80:80"')
    expect(yaml).toContain('DATABASE_URL: postgres://app:${DB_PASSWORD}@db:5432/app')
    expect(yaml).toMatch(/db:\n\s+condition: service_healthy/)
  })

  it('puts random secrets in .env, not in compose.yaml', () => {
    expect(file('.env')).toMatch(/^DB_PASSWORD=\w{20}$/m)
    expect(file('compose.yaml')).not.toContain(d.secrets.DB_PASSWORD)
  })

  it('routes the proxy to its upstreams', () => {
    const conf = file('proxy/default.conf')
    expect(conf).toContain('proxy_pass http://web:80;')
    expect(conf).toContain('location /api/')
  })

  it('produces files our own Compose reader understands', () => {
    const p = buildProject(files)
    expect(p.errors).toEqual([])
    expect(p.formats).toContain('compose')
  })
})

describe('validate', () => {
  it('accepts the starter design', () => {
    const d = starterDesign()
    expect(validate(d, generate(d)).filter((i) => i.severity === 'error')).toEqual([])
  })

  it('flags host port clashes, health-check waits and cycles', () => {
    const d = starterDesign()
    const extra = newService('go-api', d.services, 0, 0)
    extra.hostPort = 80
    d.services.push(extra)
    const cache = byName(d, 'cache')
    cache.healthcheck = false
    const api = byName(d, 'api')
    d.links.push({ id: uid(), from: cache.id, to: api.id, waitHealthy: false, calls: 1 })
    const msgs = validate(d, generate(d))
      .filter((i) => i.severity === 'error')
      .map((i) => i.message)
      .join('\n')
    expect(msgs).toMatch(/both publish host port 80/)
    expect(msgs).toMatch(/waits for cache to be healthy/)
    expect(msgs).toMatch(/Circular dependency/)
  })
})

describe('load model', () => {
  const d = starterDesign()
  const entryId = byName(d, 'proxy').id

  it('finds the bottleneck and the saturation point exactly', () => {
    // api gets 75% of traffic and handles 2 × 600 req/s → saturates at 1600 entry req/s
    const cap = findCapacity(d, entryId, 300, 5000)
    expect(cap.bottleneckId).toBe(byName(d, 'api').id)
    expect(cap.saturationRps).toBeCloseTo(1600, 6)
    expect(cap.sustainableRps).toBeGreaterThan(1400)
    expect(cap.sustainableRps).toBeLessThan(1600)
  })

  it('reports errors once traffic exceeds capacity', () => {
    const ok = runLoadTest(d, { entryId, pattern: 'constant', peakRps: 500, durationS: 30, timeoutMs: 5000, sloMs: 300 })
    expect(ok.ticks.at(-1)!.errorPct).toBe(0)
    const over = runLoadTest(d, { entryId, pattern: 'constant', peakRps: 3000, durationS: 60, timeoutMs: 5000, sloMs: 300 })
    // web (25%) is fine; api serves 1200 of 2250 → ~35% of all requests fail at steady state
    expect(over.ticks.at(-1)!.errorPct).toBeCloseTo(35, 0)
    expect(over.recommendations.join(' ')).toMatch(/Scale api/)
  })
})
