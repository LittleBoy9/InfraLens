/**
 * Builder designs in share links (`#v1:b=…`, see lib/share.ts).
 * Outgoing: generated secrets are dropped (the recipient gets fresh ones).
 * Incoming: the JSON is untrusted, so every field is rebuilt from checked plain values.
 */
import { ensureSecrets, type Design, type EnvVar, type Link, type Service } from './design'
import { TEMPLATES } from './templates'
import { isPlainObject } from '../../lib/share'

const MAX_SERVICES = 200
const MAX_LINKS = 2000
const MAX_ENV = 200
const MAX_TEXT = 10_000

/** what goes into the link: the design without its generated .env passwords */
export const designForShare = (d: Design): Design => ({ ...d, secrets: {} })

const str = (v: unknown, max = 500): string | null => (typeof v === 'string' && v.length <= max ? v : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const optNum = (v: unknown): number | undefined | null => (v === undefined || v === null ? undefined : num(v))
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null)

function readService(v: unknown): Service | null {
  if (!isPlainObject(v)) return null
  const id = str(v.id, 64)
  const name = str(v.name, 100)
  const template = str(v.template, 64)
  const image = str(v.image)
  const build = bool(v.build)
  const replicas = num(v.replicas)
  const volume = bool(v.volume)
  const healthcheck = bool(v.healthcheck)
  const capacity = num(v.capacity)
  const latencyMs = num(v.latencyMs)
  const x = num(v.x)
  const y = num(v.y)
  const containerPort = optNum(v.containerPort)
  const hostPort = optNum(v.hostPort)
  const cpus = optNum(v.cpus)
  const memoryMb = optNum(v.memoryMb)
  const command = v.command === undefined || v.command === null ? undefined : str(v.command, MAX_TEXT)
  if (id === null || !id || name === null || template === null || image === null || build === null || replicas === null || volume === null) return null
  if (healthcheck === null || capacity === null || latencyMs === null || x === null || y === null) return null
  if (containerPort === null || hostPort === null || cpus === null || memoryMb === null || command === null) return null
  if (!TEMPLATES.some((t) => t.id === template)) return null
  if (!Array.isArray(v.env) || v.env.length > MAX_ENV) return null
  const env: EnvVar[] = []
  for (const e of v.env as unknown[]) {
    if (!isPlainObject(e)) return null
    const key = str(e.key)
    const value = str(e.value, MAX_TEXT)
    if (key === null || value === null) return null
    env.push({ key, value })
  }
  return { id, name, template, image, build, containerPort, hostPort, replicas, env, volume, healthcheck, command, cpus, memoryMb, capacity, latencyMs, x, y }
}

function readLink(v: unknown, ids: Set<string>): Link | null {
  if (!isPlainObject(v)) return null
  const id = str(v.id, 64)
  const from = str(v.from, 64)
  const to = str(v.to, 64)
  const waitHealthy = bool(v.waitHealthy)
  const calls = num(v.calls)
  if (!id || from === null || to === null || waitHealthy === null || calls === null) return null
  if (!ids.has(from) || !ids.has(to)) return null
  return { id, from, to, waitHealthy, calls }
}

/** a Design rebuilt from untrusted JSON, or null when anything doesn't fit */
export function designFromShare(raw: unknown): Design | null {
  if (!isPlainObject(raw)) return null
  const name = str(raw.name, 200)
  if (name === null || !Array.isArray(raw.services) || !Array.isArray(raw.links)) return null
  if (raw.services.length > MAX_SERVICES || raw.links.length > MAX_LINKS) return null
  const services: Service[] = []
  for (const s of raw.services as unknown[]) {
    const svc = readService(s)
    if (!svc) return null
    services.push(svc)
  }
  const ids = new Set(services.map((s) => s.id))
  if (ids.size !== services.length) return null
  const links: Link[] = []
  for (const l of raw.links as unknown[]) {
    const link = readLink(l, ids)
    if (!link) return null
    links.push(link)
  }
  return ensureSecrets({ name, services, links, secrets: {} })
}
