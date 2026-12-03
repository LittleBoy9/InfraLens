// End-to-end over HTTP against the helper in --dry-run mode (no Docker needed).
import { request } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startHelper } from './infralens-helper.mjs'

const port = 20000 + Math.floor(Math.random() * 20000)
const ORIGIN = 'http://localhost:5173'
let h

/** raw http.request so the Host header can be forged */
function call(method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (d) => (data += d))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

beforeAll(async () => {
  h = await startHelper({ port, origins: [ORIGIN], dryRun: true, quiet: true, token: 'test-token' })
})
afterAll(async () => {
  await h?.shutdown()
})

const auth = { Authorization: 'Bearer test-token', Origin: ORIGIN }

describe('helper HTTP API (dry run)', () => {
  it('answers /health with the token and a known origin', async () => {
    const r = await call('GET', '/health', { headers: auth })
    expect(r.status).toBe(200)
    expect(r.headers['access-control-allow-origin']).toBe(ORIGIN)
    expect(JSON.parse(r.body)).toMatchObject({ name: 'infralens-helper', dryRun: true, docker: { available: true } })
  })
  it('rejects a wrong token, a foreign origin and a rebound Host', async () => {
    expect((await call('GET', '/health', { headers: { ...auth, Authorization: 'Bearer nope' } })).status).toBe(401)
    const evil = await call('GET', '/health', { headers: { ...auth, Origin: 'https://evil.example' } })
    expect(evil.status).toBe(403)
    expect(evil.headers['access-control-allow-origin']).toBeUndefined()
    expect((await call('GET', '/health', { headers: { ...auth, Host: `evil.example:${port}` } })).status).toBe(403)
  })
  it('answers preflights for allowed origins only', async () => {
    const ok = await call('OPTIONS', '/runs', { headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST' } })
    expect(ok.status).toBe(204)
    expect(ok.headers['access-control-allow-headers']).toContain('Authorization')
    expect((await call('OPTIONS', '/runs', { headers: { Origin: 'https://evil.example' } })).status).toBe(403)
  })
  it('rejects bad run requests', async () => {
    const post = (body, type = 'application/json') => call('POST', '/runs', { headers: { ...auth, 'Content-Type': type }, body })
    expect((await post('{}', 'text/plain')).status).toBe(415)
    expect((await post('not json')).status).toBe(400)
    const bad = await post(JSON.stringify({ files: [{ path: '../evil', content: '' }], plan: {} }))
    expect(bad.status).toBe(400)
    expect(JSON.parse(bad.body).error).toMatch(/not allowed/)
  })
  it('runs, streams SSE events, refuses a second run and cleans up', async () => {
    const body = JSON.stringify({
      files: [
        { path: 'compose.yaml', content: 'services:\n  api:\n    build: ./api\n' },
        { path: 'api/Dockerfile', content: 'FROM node:20-alpine\n' },
      ],
      plan: { entry: { service: 'api', port: 3000 }, startRate: 5, stages: [{ target: 10, durationS: 2 }], timeoutMs: 1000 },
      placeholders: { api: { kind: 'node', port: 3000 } },
    })
    const r = await call('POST', '/runs', { headers: { ...auth, 'Content-Type': 'application/json' }, body })
    expect(r.status).toBe(201)
    const { id, placeholders } = JSON.parse(r.body)
    expect(placeholders).toEqual(['api'])
    const dir = h.current.dir
    expect(dir).toBeTruthy()
    expect((await call('POST', '/runs', { headers: { ...auth, 'Content-Type': 'application/json' }, body })).status).toBe(409)

    const ev = await call('GET', `/runs/${id}/events`, { headers: auth })
    expect(ev.headers['content-type']).toContain('text/event-stream')
    const types = [...ev.body.matchAll(/^event: (\w+)$/gm)].map((m) => m[1])
    const phases = [...ev.body.matchAll(/^event: phase\ndata: (.*)$/gm)].map((m) => JSON.parse(m[1]).phase)
    expect(phases).toEqual(['preparing', 'building', 'starting', 'warming', 'running', 'stopping', 'done'])
    expect(types.filter((t) => t === 'point')).toHaveLength(2)
    const { existsSync } = await import('node:fs')
    expect(existsSync(dir)).toBe(false)
    expect((await call('DELETE', `/runs/${id}`, { headers: auth })).status).toBe(200)
    expect((await call('GET', `/runs/${id}/events`, { headers: auth })).status).toBe(404)
  }, 15000)
})
