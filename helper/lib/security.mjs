/**
 * Request gatekeeping for the local helper: which hosts, origins and tokens are accepted.
 * Pure functions so they can be unit tested without a server.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

/** the dev server; production origins are added with --origin */
export const DEFAULT_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173']

/** a random pairing token, printed once on start (192 bits, URL-safe, easy to copy) */
export const newToken = () => randomBytes(24).toString('base64url')

/** canonical "scheme://host[:port]" for an origin given on the command line; throws on anything else */
export function normalizeOrigin(value) {
  const u = new URL(String(value))
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`origin must be http(s): ${value}`)
  if (u.pathname !== '/' || u.search || u.hash || u.username || u.password) throw new Error(`origin must not have a path, query or credentials: ${value}`)
  return u.origin
}

/** exact match only: no wildcards, no suffix matching */
export const isAllowedOrigin = (origin, allowed) => typeof origin === 'string' && allowed.includes(origin)

/**
 * DNS-rebinding protection: a page on evil.example that re-points its DNS to 127.0.0.1 still
 * sends `Host: evil.example`, so only literal loopback names with our port are accepted.
 */
export function isLoopbackHost(host, port) {
  if (typeof host !== 'string') return false
  const h = host.trim().toLowerCase()
  return h === `localhost:${port}` || h === `127.0.0.1:${port}` || h === `[::1]:${port}`
}

const digest = (s) => createHash('sha256').update(String(s)).digest()

/** `Authorization: Bearer <token>`, compared in constant time */
export function hasValidToken(authorization, token) {
  if (typeof authorization !== 'string' || !token) return false
  const m = /^Bearer\s+(\S+)\s*$/i.exec(authorization)
  if (!m) return false
  return timingSafeEqual(digest(m[1]), digest(token))
}

/**
 * Decide what to do with a request before routing it.
 * Returns { ok: true, cors } or { ok: false, status, error } (rejections carry no CORS headers,
 * so a page on another origin cannot even read the error).
 */
export function gate({ method, host, origin, authorization, privateNetwork }, { port, token, origins }) {
  if (!isLoopbackHost(host, port)) return { ok: false, status: 403, error: 'Host not allowed: the helper only answers requests to localhost / 127.0.0.1.' }
  if (origin !== undefined && !isAllowedOrigin(origin, origins)) return { ok: false, status: 403, error: `Origin not allowed: ${origin}. Restart the helper with --origin ${origin} if you trust that page.` }
  const cors = origin
    ? {
        'Access-Control-Allow-Origin': origin,
        Vary: 'Origin',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Max-Age': '600',
        // Chrome's Private Network Access: a public https page calling localhost needs this on the preflight
        ...(privateNetwork ? { 'Access-Control-Allow-Private-Network': 'true' } : {}),
      }
    : {}
  // preflights never carry credentials; the real request that follows does
  if (method === 'OPTIONS') return { ok: true, cors, preflight: true }
  if (!hasValidToken(authorization, token)) return { ok: false, status: 401, error: 'Missing or wrong token. Use the token the helper printed when it started.', cors }
  return { ok: true, cors }
}
