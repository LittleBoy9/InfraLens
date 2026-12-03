import { describe, expect, it } from 'vitest'
import { generate, newService, starterDesign, uid, type Design } from './design'
import { validate } from './validate'
import { defaultEntryId, findCapacity, runLoadTest, serviceCapacity } from './loadModel'
import { STARTER_DOCKERFILES } from './templates'
import { buildProject } from '../../core/model/build'

const byName = (d: Design, name: string) => d.services.find((s) => s.name === name)!
const fileOf = (d: Design, path: string) => generate(d).files.find((f) => f.path === path)?.content ?? ''
const errorsOf = (d: Design) =>
  validate(d, generate(d))
    .filter((i) => i.severity === 'error')
    .map((i) => i.message)
    .join('\n')
const warningsOf = (d: Design) =>
  validate(d, generate(d))
    .filter((i) => i.severity === 'warning')
    .map((i) => i.message)
    .join('\n')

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

describe('generate: health checks work inside the containers', () => {
  it('the proxy health check uses 127.0.0.1, never localhost', () => {
    // Alpine's busybox wget resolves localhost to ::1 first; the generated nginx only listens on
    // IPv4, so `wget localhost` was refused and `docker compose up --wait` saw an unhealthy proxy.
    const yaml = fileOf(starterDesign(), 'compose.yaml')
    expect(yaml).toContain('http://127.0.0.1:80/healthz')
    expect(yaml).not.toMatch(/wget[^\n]*localhost/)
  })
})

describe('generate: ports follow the container port', () => {
  it('derives PORT, the proxy health check and the static web port from containerPort', () => {
    const d = starterDesign()
    byName(d, 'api').containerPort = 4000
    byName(d, 'proxy').containerPort = 8080
    byName(d, 'web').containerPort = 8081
    const yaml = fileOf(d, 'compose.yaml')
    expect(yaml).toContain('PORT: "4000"')
    expect(yaml).toContain('http://127.0.0.1:8080/healthz')
    expect(yaml).toContain('- "80:8080"')
    expect(fileOf(d, 'proxy/default.conf')).toContain('listen 8080;')
    expect(fileOf(d, 'proxy/default.conf')).toContain('proxy_pass http://web:8081;')
    const web = fileOf(d, 'web/Dockerfile')
    expect(web).toContain('EXPOSE 8081')
    expect(web).toContain("s/listen([[:space:]]+)(\\[::\\]:)?80;/listen\\1\\28081;/")
    expect(errorsOf(d)).toBe('')
  })

  it('keeps the default static Dockerfile on port 80 and builds the Go main package', () => {
    expect(STARTER_DOCKERFILES.static(80)).not.toContain('sed')
    expect(STARTER_DOCKERFILES.go(8080)).toContain('go build -o /out/app .\n')
  })
})

describe('generate: environment values', () => {
  it('escapes $ in literal values but keeps ${VAR} references, which get a .env entry', () => {
    const d = starterDesign()
    byName(d, 'api').env.push({ key: 'F', value: 'pa$word' }, { key: 'API_TOKEN', value: '${API_TOKEN}' }, { key: 'G', value: '$HOME_DIR' }, { key: 'H', value: '${DB_PASSWORD}' })
    const yaml = fileOf(d, 'compose.yaml')
    expect(yaml).toContain('F: pa$$word')
    expect(yaml).toContain('API_TOKEN: ${API_TOKEN}')
    const env = fileOf(d, '.env')
    expect(env).toMatch(/^API_TOKEN=$/m)
    expect(env).toMatch(/^HOME_DIR=$/m)
    // already set by the generated secrets: not added twice
    expect(env.match(/^DB_PASSWORD=/gm)).toHaveLength(1)
    // a reference is not "written directly in the compose file"
    expect(warningsOf(d)).not.toMatch(/API_TOKEN/)
  })

  it('fills connection strings and health checks from the callee env', () => {
    const d = starterDesign()
    const db = byName(d, 'db')
    db.env = db.env.map((e) => (e.key === 'POSTGRES_USER' ? { ...e, value: 'admin' } : e.key === 'POSTGRES_DB' ? { ...e, value: 'shop' } : e))
    const yaml = fileOf(d, 'compose.yaml')
    expect(yaml).toContain('DATABASE_URL: postgres://admin:${DB_PASSWORD}@db:5432/shop')
    expect(yaml).toContain('pg_isready -U admin -d shop')
  })

  it('takes secret keys from .env and flags a typed-over value instead of calling it inline', () => {
    const d = starterDesign()
    byName(d, 'db').env.push({ key: 'POSTGRES_PASSWORD', value: 'hunter2' })
    const yaml = fileOf(d, 'compose.yaml')
    expect(yaml).not.toContain('hunter2')
    expect(yaml).toContain('POSTGRES_PASSWORD: ${DB_PASSWORD:?')
    const w = warningsOf(d)
    expect(w).toMatch(/POSTGRES_PASSWORD you typed is ignored/)
    expect(w).not.toMatch(/POSTGRES_PASSWORD is written directly/)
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

  it('flags a proxy upstream without a container port', () => {
    const d = starterDesign()
    byName(d, 'api').containerPort = undefined
    expect(errorsOf(d)).toMatch(/proxy forwards to api, but api has no container port/)
  })

  it('rejects impossible numbers', () => {
    const d = starterDesign()
    const api = byName(d, 'api')
    api.cpus = -1
    api.memoryMb = 0
    api.replicas = 1.5
    byName(d, 'proxy').hostPort = 80.5
    byName(d, 'web').containerPort = 70000
    const msgs = errorsOf(d)
    expect(msgs).toMatch(/api: CPU limit -1 is not valid/)
    expect(msgs).toMatch(/api: memory limit 0 MB is not valid/)
    expect(msgs).toMatch(/api: replicas must be a whole number/)
    expect(msgs).toMatch(/proxy: host port 80.5 is not a valid port/)
    expect(msgs).toMatch(/web: container port 70000 is not a valid port/)
  })

  it('warns about the placeholder image of "Any image"', () => {
    const d = starterDesign()
    const app = newService('image', d.services, 0, 0)
    d.services.push(app)
    expect(warningsOf(d)).toMatch(/placeholder image/)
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

  it('never produces negative or non-finite capacity from invalid inputs', () => {
    const c = starterDesign()
    const api = byName(c, 'api')
    api.cpus = -1
    api.replicas = Number.NaN
    api.latencyMs = Number.NaN
    expect(serviceCapacity(api)).toBe(600)
    const r = runLoadTest(c, { entryId: byName(c, 'proxy').id, pattern: 'constant', peakRps: 500, durationS: 20, timeoutMs: 5000, sloMs: 300 })
    for (const t of r.ticks) for (const v of [t.good, t.p95Ms, t.errorPct, ...Object.values(t.svc).map((x) => x.util)]) expect(Number.isFinite(v) && v >= 0).toBe(true)
  })

  it('sizes replica advice with the CPU limit and does not tell the proxy to add a proxy', () => {
    const h = starterDesign()
    const api = byName(h, 'api')
    api.cpus = 0.5
    api.replicas = 4
    // api: 4 × 600 × 0.5 = 1200 req/s; at 1300 entry req/s it gets 975 req/s → 975 / (300 × 0.7) → 5 replicas
    const r = runLoadTest(h, { entryId: byName(h, 'proxy').id, pattern: 'constant', peakRps: 1300, durationS: 30, timeoutMs: 5000, sloMs: 300 })
    expect(r.recommendations.join(' ')).toMatch(/Scale api from 4 to 5 replicas/)

    const d = starterDesign()
    byName(d, 'api').replicas = 20
    byName(d, 'web').replicas = 4
    const p = runLoadTest(d, { entryId: byName(d, 'proxy').id, pattern: 'constant', peakRps: 7000, durationS: 30, timeoutMs: 5000, sloMs: 300 })
    const recs = p.recommendations.join(' ')
    expect(recs).toMatch(/proxy would get/)
    expect(recs).not.toMatch(/Scale proxy|put a reverse proxy in front/)
  })

  it('picks an entry even without a proxy or app', () => {
    const d: Design = { name: 'x', services: [newService('postgres', [], 0, 0)], links: [], secrets: {} }
    expect(defaultEntryId(d)).toBe(d.services[0].id)
  })
})
