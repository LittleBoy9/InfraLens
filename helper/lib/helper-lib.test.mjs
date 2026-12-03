import { describe, expect, it } from 'vitest'
import { checkComposeConfig, noPortsOverride, publishingServices } from './compose.mjs'
import { checkPath, DIR_MODE, fileMode, InputError, validateFiles, withPlaceholders } from './files.mjs'
import { createAggregator, parseK6Line, parseMem, parseStats, percentile, serviceOf } from './metrics.mjs'
import { k6Script, targetRateAt, validatePlan } from './plan.mjs'
import { gate, hasValidToken, isAllowedOrigin, isLoopbackHost, normalizeOrigin } from './security.mjs'

describe('path validation', () => {
  it('accepts plain relative paths', () => {
    for (const p of ['compose.yaml', '.env', 'api/Dockerfile', 'proxy/default.conf', 'web/dist/index.html']) expect(checkPath(p)).toBeNull()
  })
  it('rejects absolute, traversal and odd paths', () => {
    for (const p of ['/etc/passwd', '../x', 'a/../../x', 'a/./b', 'C:/x', 'a\\b', 'a//b', '', 'a b', 'a/b/c/d/e', 'x'.repeat(201), '\0x']) expect(checkPath(p)).not.toBeNull()
  })
  it('validates the whole file list', () => {
    const ok = [{ path: 'compose.yaml', content: 'services: {}' }]
    expect(validateFiles(ok)).toHaveLength(1)
    expect(() => validateFiles([])).toThrow(InputError)
    expect(() => validateFiles([{ path: 'api/Dockerfile', content: '' }])).toThrow(/compose.yaml/)
    expect(() => validateFiles([...ok, { path: 'Compose.yaml', content: '' }])).toThrow(/duplicate/)
    expect(() => validateFiles([...ok, { path: '../x', content: '' }])).toThrow(/not allowed/)
    expect(() => validateFiles([...ok, { path: 'big', content: 'x'.repeat(600 * 1024) }])).toThrow(/larger/)
    expect(() => validateFiles([{ path: 'compose.yaml', content: 1 }])).toThrow(/string/)
  })
  it('adds placeholder sources only next to a lone Dockerfile', () => {
    const files = [
      { path: 'compose.yaml', content: '' },
      { path: 'api/Dockerfile', content: '' },
      { path: 'web/Dockerfile', content: '' },
      { path: 'web/package.json', content: '{}' },
    ]
    const r = withPlaceholders(files, { api: { kind: 'node', port: 3000 }, web: { kind: 'static' }, '../x': { kind: 'node' }, db: { kind: 'evil' } })
    expect(r.added).toEqual(['api'])
    expect(r.files.map((f) => f.path)).toContain('api/dist/index.js')
    expect(r.files.find((f) => f.path === 'api/dist/index.js').content).toContain('|| 3000')
    expect(r.files.filter((f) => f.path.startsWith('web/'))).toHaveLength(2)
  })
})

describe('plan + k6 script', () => {
  const plan = { entry: { service: 'proxy', port: 80 }, targets: [{ path: '/', weight: 1 }, { path: '/api/', weight: 3 }], startRate: 0, stages: [{ target: 100, durationS: 7 }, { target: 100, durationS: 3 }], timeoutMs: 5000 }
  it('normalises a valid plan', () => {
    const p = validatePlan(plan)
    expect(p.durationS).toBe(10)
    expect(p.stages[0]).toEqual({ target: 100, durationS: 7 })
  })
  it('rejects bad plans', () => {
    expect(() => validatePlan({ ...plan, entry: { service: 'Bad Name', port: 80 } })).toThrow(InputError)
    expect(() => validatePlan({ ...plan, entry: { service: 'x', port: 0 } })).toThrow(/port/)
    expect(() => validatePlan({ ...plan, targets: [{ path: 'http://evil/', weight: 1 }] })).toThrow(/path/)
    expect(() => validatePlan({ ...plan, targets: [{ path: "/'+x+'", weight: 1 }] })).toThrow(/path/)
    expect(() => validatePlan({ ...plan, stages: [{ target: 99999, durationS: 5 }] })).toThrow(/req\/s/)
    expect(() => validatePlan({ ...plan, stages: [{ target: 1, durationS: 601 }] })).toThrow(/600/)
    expect(() => validatePlan({ ...plan, stages: [{ target: 1, durationS: 0.5 }] })).toThrow(/whole/)
  })
  it('interpolates the target rate like k6 does', () => {
    const p = validatePlan(plan)
    expect(targetRateAt(p, 0)).toBe(0)
    expect(targetRateAt(p, 3.5)).toBe(50)
    expect(targetRateAt(p, 8)).toBe(100)
    expect(targetRateAt(p, 99)).toBe(100)
  })
  it('generates a ramping-arrival-rate script that follows the plan', () => {
    const s = k6Script(validatePlan(plan))
    expect(s).toContain("executor\": \"ramping-arrival-rate\"")
    expect(s).toContain('"duration": "7s"')
    expect(s).toContain('const BASE = "http://proxy:80"')
    expect(s).toContain('[{"path":"/","weight":1},{"path":"/api/","weight":3}]')
    expect(s).toContain('"5000ms"')
    expect(s).toMatch(/maxVUs": \d+/)
  })
})

describe('k6 JSON → points', () => {
  const line = (metric, time, value) => JSON.stringify({ type: 'Point', metric, data: { time, value, tags: {} } })
  it('parses the lines it needs and ignores the rest', () => {
    expect(parseK6Line(line('http_reqs', '2026-12-02T10:00:00.123456789+01:00', 1))).toEqual({ metric: 'http_reqs', time: Date.parse('2026-12-02T10:00:00.123+01:00'), value: 1 })
    expect(parseK6Line('{"type":"Metric","metric":"http_reqs","data":{}}')).toBeNull()
    expect(parseK6Line(line('data_sent', '2026-12-02T10:00:00Z', 1))).toBeNull()
    expect(parseK6Line('time="..." level=info msg=hello')).toBeNull()
    expect(parseK6Line('{broken')).toBeNull()
  })
  it('percentile uses nearest rank', () => {
    expect(percentile([], 95)).toBe(0)
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3)
    expect(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 95)).toBe(95)
  })
  it('buckets per second, one second behind, and flushes the rest at the end', () => {
    const agg = createAggregator()
    const at = (s, ms = 0) => new Date(Date.UTC(2026, 0, 1, 0, 0, s, ms)).toISOString()
    for (let i = 0; i < 10; i++) {
      agg.push(line('http_reqs', at(0, i * 10), 1))
      agg.push(line('http_req_duration', at(0, i * 10), i + 1))
      agg.push(line('http_req_failed', at(0, i * 10), i === 0 ? 1 : 0))
    }
    agg.push(line('http_reqs', at(1, 500), 1))
    agg.push(line('http_req_failed', at(1, 500), 0))
    agg.push(line('http_req_duration', at(1, 500), 50))
    expect(agg.flush()).toEqual([{ t: 0, rps: 10, ok: 9, p50: 5, p95: 10, errorPct: 10, dropped: 0 }])
    agg.push(line('dropped_iterations', at(3), 4))
    const rest = agg.flush(true)
    expect(rest.map((p) => p.t)).toEqual([1, 2, 3])
    expect(rest[1]).toMatchObject({ rps: 0, errorPct: 0 })
    expect(rest[2].dropped).toBe(4)
    expect(agg.flush(true)).toEqual([])
  })
})

describe('docker stats', () => {
  it('maps containers to services and sums replicas', () => {
    const text = [
      JSON.stringify({ Name: 'infralens-ab12cd34-api-1', CPUPerc: '40.5%', MemUsage: '50MiB / 7.6GiB' }),
      JSON.stringify({ Name: 'infralens-ab12cd34-api-2', CPUPerc: '20%', MemUsage: '1GiB / 7.6GiB' }),
      JSON.stringify({ Name: 'infralens-ab12cd34-my-db-1', CPUPerc: '1%', MemUsage: '512KiB / 1GiB' }),
      JSON.stringify({ Name: 'other-container', CPUPerc: '99%', MemUsage: '1GiB / 1GiB' }),
      'garbage',
    ].join('\n')
    expect(parseStats(text, 'infralens-ab12cd34')).toEqual({ api: { cpu: 60.5, memMb: 1074 }, 'my-db': { cpu: 1, memMb: 0.5 } })
  })
  it('parses memory units and names', () => {
    expect(parseMem('1.5GiB / 2GiB')).toBe(1536)
    expect(parseMem('n/a')).toBe(0)
    expect(serviceOf('/p-web-3', 'p')).toBe('web')
    expect(serviceOf('q-web-1', 'p')).toBeNull()
  })
})

describe('compose sanity checks', () => {
  const dir = '/tmp/run'
  it('accepts what the builder generates', () => {
    const cfg = {
      services: {
        proxy: { volumes: [{ type: 'bind', source: '/tmp/run/proxy/default.conf', target: '/etc/nginx/conf.d/default.conf' }], ports: [{ target: 80, published: '80' }] },
        api: { build: { context: '/tmp/run/api', dockerfile: 'Dockerfile' } },
        db: { volumes: [{ type: 'volume', source: 'db-data', target: '/var/lib/postgresql/data' }] },
      },
      volumes: { 'db-data': {} },
    }
    expect(checkComposeConfig(cfg, dir)).toEqual([])
    expect(publishingServices(cfg)).toEqual(['proxy'])
  })
  it('refuses escapes from the run dir and the container sandbox', () => {
    const cfg = {
      services: {
        a: { privileged: true, network_mode: 'host', pid: 'host', cap_add: ['SYS_ADMIN'], volumes: [{ type: 'bind', source: '/var/run/docker.sock', target: '/s' }] },
        b: { build: { context: '/tmp/run-other' }, volumes: [{ type: 'bind', source: '/tmp/run/../etc', target: '/x' }] },
      },
      volumes: { v: { driver_opts: { type: 'none', o: 'bind', device: '/' } } },
      secrets: { s: { file: '/etc/shadow' } },
    }
    const p = checkComposeConfig(cfg, dir).join('\n')
    for (const s of ['privileged', 'network_mode: host', 'pid: host', 'cap_add', 'docker.sock', 'build context /tmp/run-other', '/tmp/run/../etc', 'driver_opts', '/etc/shadow']) expect(p).toContain(s)
  })
  it('writes a port-reset override with quoted names', () => {
    expect(noPortsOverride(['proxy'])).toBe('services:\n  "proxy":\n    ports: !reset []\n')
    expect(noPortsOverride([])).toBe('services: {}\n')
  })
})

describe('origin / host / token checks', () => {
  const opts = { port: 7337, token: 'secret-token', origins: ['http://localhost:5173', 'https://app.example'] }
  const req = { method: 'GET', host: '127.0.0.1:7337', origin: 'http://localhost:5173', authorization: 'Bearer secret-token' }
  it('normalises origins', () => {
    expect(normalizeOrigin('https://App.Example:443/')).toBe('https://app.example')
    expect(() => normalizeOrigin('https://app.example/path')).toThrow()
    expect(() => normalizeOrigin('file:///x')).toThrow()
  })
  it('only accepts loopback Host headers with our port', () => {
    for (const h of ['localhost:7337', '127.0.0.1:7337', '[::1]:7337', 'LOCALHOST:7337']) expect(isLoopbackHost(h, 7337)).toBe(true)
    for (const h of ['evil.example:7337', 'localhost', '127.0.0.1:80', 'localhost.evil.example:7337', undefined]) expect(isLoopbackHost(h, 7337)).toBe(false)
  })
  it('matches origins exactly', () => {
    expect(isAllowedOrigin('https://app.example', opts.origins)).toBe(true)
    expect(isAllowedOrigin('https://app.example.evil', opts.origins)).toBe(false)
    expect(isAllowedOrigin('null', opts.origins)).toBe(false)
  })
  it('checks the bearer token', () => {
    expect(hasValidToken('Bearer secret-token', 'secret-token')).toBe(true)
    expect(hasValidToken('bearer secret-token', 'secret-token')).toBe(true)
    expect(hasValidToken('Bearer secret-tokenX', 'secret-token')).toBe(false)
    expect(hasValidToken('secret-token', 'secret-token')).toBe(false)
    expect(hasValidToken(undefined, 'secret-token')).toBe(false)
  })
  it('gates requests in the right order', () => {
    expect(gate(req, opts)).toMatchObject({ ok: true, cors: { 'Access-Control-Allow-Origin': 'http://localhost:5173' } })
    expect(gate({ ...req, host: 'rebound.evil:7337' }, opts)).toMatchObject({ ok: false, status: 403 })
    expect(gate({ ...req, origin: 'https://evil.example' }, opts)).toMatchObject({ ok: false, status: 403 })
    expect(gate({ ...req, origin: 'https://evil.example' }, opts).cors).toBeUndefined()
    expect(gate({ ...req, authorization: 'Bearer nope' }, opts)).toMatchObject({ ok: false, status: 401 })
    expect(gate({ ...req, origin: undefined }, opts)).toMatchObject({ ok: true, cors: {} })
    const pre = gate({ method: 'OPTIONS', host: 'localhost:7337', origin: 'https://app.example', privateNetwork: true }, opts)
    expect(pre).toMatchObject({ ok: true, preflight: true, cors: { 'Access-Control-Allow-Private-Network': 'true' } })
  })
})

describe('file modes in the run directory', () => {
  it('build files are readable by a non-root container user; .env stays private', () => {
    // regression: 0600/0700 made `USER node` images fail with "Cannot find module /app/dist/index.js"
    expect(fileMode('api/dist/index.js')).toBe(0o644)
    expect(fileMode('compose.yaml')).toBe(0o644)
    expect(fileMode('proxy/default.conf')).toBe(0o644)
    expect(fileMode('.env')).toBe(0o600)
    expect(fileMode('api/.env.production')).toBe(0o600)
    expect(DIR_MODE).toBe(0o755)
  })
})
