/**
 * Instant checks on a builder design. Errors would make `docker compose up`
 * fail or behave wrongly; warnings are risky for real use; info is advice.
 */
import { buildProject } from '../../core/model/build'
import { envReference, secretVar, type Design, type Generated } from './design'
import { isStateful, templateById } from './templates'

export type Severity = 'error' | 'warning' | 'info'

export interface Issue {
  severity: Severity
  message: string
  /** what to do about it */
  fix?: string
  serviceId?: string
  linkId?: string
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]*$/
/** the "Any image" palette entry's example image: must be replaced before it can run */
const PLACEHOLDER_IMAGE_RE = /(^|\/)your-(org|app)\b/
const badPort = (p: number) => !Number.isInteger(p) || p < 1 || p > 65535

export function validate(design: Design, gen: Generated): Issue[] {
  const issues: Issue[] = []
  const svcs = design.services
  const byId = new Map(svcs.map((s) => [s.id, s]))

  if (!svcs.length) return [{ severity: 'info', message: 'The canvas is empty.', fix: 'Drag components from the left panel, or load the starter template.' }]

  // ---- names
  const seen = new Map<string, string>()
  for (const s of svcs) {
    if (!NAME_RE.test(s.name)) issues.push({ severity: 'error', serviceId: s.id, message: `"${s.name}" is not a valid service name.`, fix: 'Use lowercase letters, numbers, "-" or "_", starting with a letter or number.' })
    if (seen.has(s.name)) issues.push({ severity: 'error', serviceId: s.id, message: `Two services are called "${s.name}".`, fix: 'Service names must be unique: rename one of them.' })
    seen.set(s.name, s.id)
  }

  // ---- images
  for (const s of svcs) {
    if (!s.build && !s.image.trim()) issues.push({ severity: 'error', serviceId: s.id, message: `${s.name}: no image set.`, fix: 'Enter an image such as nginx:1.27-alpine, or switch to "build from source".' })
    else if (!s.build && PLACEHOLDER_IMAGE_RE.test(s.image))
      issues.push({ severity: 'warning', serviceId: s.id, message: `${s.name}: "${s.image}" is a placeholder image.`, fix: 'Replace it with the real image of your app (registry/name:version), or switch to "build from source".' })
    else if (!s.build && (!/:[^/]+$/.test(s.image) || /:latest$/.test(s.image)))
      issues.push({ severity: 'warning', serviceId: s.id, message: `${s.name}: image "${s.image}" has no fixed version.`, fix: 'Pin a version tag (e.g. postgres:16.4) so every deploy runs the same thing.' })
  }

  // ---- ports
  const hostPorts = new Map<number, string>()
  for (const s of svcs) {
    if (s.containerPort !== undefined && badPort(s.containerPort))
      issues.push({ severity: 'error', serviceId: s.id, message: `${s.name}: container port ${s.containerPort} is not a valid port.`, fix: 'Use a whole number between 1 and 65535, or leave it empty.' })
    if (s.hostPort === undefined) continue
    if (badPort(s.hostPort)) {
      issues.push({ severity: 'error', serviceId: s.id, message: `${s.name}: host port ${s.hostPort} is not a valid port.`, fix: 'Use a whole number between 1 and 65535, or leave it empty.' })
      continue
    }
    if (!s.containerPort) issues.push({ severity: 'error', serviceId: s.id, message: `${s.name}: a host port is published but the container port is empty.`, fix: 'Set the port the app listens on inside the container.' })
    const other = hostPorts.get(s.hostPort)
    if (other) issues.push({ severity: 'error', serviceId: s.id, message: `${s.name} and ${other} both publish host port ${s.hostPort}.`, fix: 'Only one service can use a host port: change one of them.' })
    hostPorts.set(s.hostPort, s.name)
    if (s.replicas > 1)
      issues.push({ severity: 'error', serviceId: s.id, message: `${s.name}: ${s.replicas} replicas cannot all publish host port ${s.hostPort}.`, fix: 'Remove the host port and put a reverse proxy in front, which spreads traffic across replicas.' })
    const role = templateById(s.template).role
    if (role === 'db' || role === 'cache' || role === 'queue')
      issues.push({ severity: 'warning', serviceId: s.id, message: `${s.name} is reachable from outside on port ${s.hostPort}.`, fix: 'Databases, caches and queues normally should not be published; other containers reach them by name anyway.' })
  }
  if (!svcs.some((s) => s.hostPort && templateById(s.template).role !== 'monitor'))
    issues.push({ severity: 'warning', message: 'Nothing is reachable from outside: no app or proxy publishes a port.', fix: 'Publish a host port on your proxy or main app (e.g. 80 or 8080).' })

  // ---- per role
  for (const s of svcs) {
    const t = templateById(s.template)
    if (t.volumeMount && !s.volume && (t.role === 'db' || t.role === 'storage' || t.role === 'queue'))
      issues.push({ severity: 'warning', serviceId: s.id, message: `${s.name}: no volume, so all data is lost when the container is re-created.`, fix: 'Turn on "Persistent volume".' })
    if (isStateful(t.role) && s.replicas > 1)
      issues.push({ severity: 'error', serviceId: s.id, message: `${s.name}: ${t.label} cannot be scaled by adding Compose replicas.`, fix: 'Each replica would be a separate, unsynchronised copy. Keep 1 replica; scale with a bigger machine, a cache or a managed cluster.' })
    if (t.role === 'proxy' && !design.links.some((l) => l.from === s.id))
      issues.push({ severity: 'warning', serviceId: s.id, message: `${s.name}: the proxy is not connected to any app.`, fix: 'Drag a connection from the proxy to the app(s) it should forward to.' })
    for (const e of s.env) {
      const key = e.key.trim()
      const managed = t.secrets?.[key]
      if (managed) {
        // generate() always takes this key from .env, so whatever was typed here is not used
        const v = secretVar(s, managed)
        issues.push({ severity: 'warning', serviceId: s.id, message: `${s.name}: the ${key} you typed is ignored; it comes from ${v} in .env.`, fix: `Remove ${key} from the environment list. To choose the password yourself, change ${v} in .env.` })
      } else if (/pass|secret|token|key/i.test(key) && e.value && !envReference(e.value))
        issues.push({ severity: 'warning', serviceId: s.id, message: `${s.name}: ${key} is written directly in the compose file.`, fix: 'Put secrets in .env and reference them as ${NAME} so they stay out of git (InfraLens adds NAME to .env for you).' })
    }
    if (!design.links.some((l) => l.from === s.id || l.to === s.id) && svcs.length > 1)
      issues.push({ severity: 'info', serviceId: s.id, message: `${s.name} is not connected to anything.`, fix: 'Drag from its right edge to a service it uses, or remove it.' })
    if (!Number.isInteger(s.replicas) || s.replicas < 1) issues.push({ severity: 'error', serviceId: s.id, message: `${s.name}: replicas must be a whole number of at least 1.` })
    if (s.cpus !== undefined && !(s.cpus > 0))
      issues.push({ severity: 'error', serviceId: s.id, message: `${s.name}: CPU limit ${s.cpus} is not valid.`, fix: 'Use a number above 0 (e.g. 0.5 or 2), or leave it empty.' })
    if (s.memoryMb !== undefined && !(s.memoryMb >= 6))
      issues.push({ severity: 'error', serviceId: s.id, message: `${s.name}: memory limit ${s.memoryMb} MB is not valid.`, fix: 'Docker needs at least 6 MB; use e.g. 256 or 512, or leave it empty.' })
    if (!(s.capacity > 0) || !(s.latencyMs >= 0))
      issues.push({ severity: 'error', serviceId: s.id, message: `${s.name}: performance settings must be positive numbers.`, fix: 'Set requests/s per replica above 0 and own latency to 0 ms or more.' })
    if (t.role === 'proxy')
      for (const l of design.links.filter((l) => l.from === s.id)) {
        const up = byId.get(l.to)
        if (up && !up.containerPort)
          issues.push({ severity: 'error', serviceId: s.id, linkId: l.id, message: `${s.name} forwards to ${up.name}, but ${up.name} has no container port.`, fix: `Set the port ${up.name} listens on, or the proxy has nowhere to send its traffic.` })
      }
  }

  // ---- links
  for (const l of design.links) {
    const a = byId.get(l.from)
    const b = byId.get(l.to)
    if (!a || !b) continue
    if (l.waitHealthy && !b.healthcheck)
      issues.push({ severity: 'error', linkId: l.id, serviceId: a.id, message: `${a.name} waits for ${b.name} to be healthy, but ${b.name} has no health check.`, fix: `Turn on ${b.name}'s health check, or untick "wait until healthy" on this connection.` })
    if (templateById(b.template).role === 'worker')
      issues.push({ severity: 'warning', linkId: l.id, serviceId: a.id, message: `${a.name} connects to the worker ${b.name}, but workers do not accept requests.`, fix: 'Connect both to a queue (RabbitMQ/NATS) or cache instead.' })
    if (!(l.calls >= 0)) issues.push({ severity: 'error', linkId: l.id, message: `${a.name} → ${b.name}: calls per request must be a number ≥ 0.` })
  }

  // ---- cycles in depends_on
  const adj = new Map<string, string[]>()
  for (const l of design.links) (adj.get(l.from) ?? adj.set(l.from, []).get(l.from)!).push(l.to)
  const state = new Map<string, 1 | 2>()
  const cycle: string[] = []
  const dfs = (id: string, path: string[]): boolean => {
    state.set(id, 1)
    for (const n of adj.get(id) ?? []) {
      if (state.get(n) === 1) {
        cycle.push(...path.slice(path.indexOf(n)), n)
        return true
      }
      if (!state.has(n) && dfs(n, [...path, n])) return true
    }
    state.set(id, 2)
    return false
  }
  for (const s of svcs) if (!state.has(s.id) && dfs(s.id, [s.id])) break
  if (cycle.length)
    issues.push({
      severity: 'error',
      serviceId: cycle[0],
      message: `Circular dependency: ${cycle.map((id) => byId.get(id)?.name).join(' → ')}.`,
      fix: 'Compose cannot decide which to start first. Remove one of these connections.',
    })

  // ---- resource limits (advice, once)
  if (svcs.length && !svcs.some((s) => s.memoryMb || s.cpus))
    issues.push({ severity: 'info', message: 'No CPU or memory limits set.', fix: 'Limits stop one runaway container from starving the others. Set them in each service under "Resources".' })

  // ---- round-trip: does our own Compose reader understand the generated file?
  try {
    const p = buildProject(gen.files)
    for (const e of p.errors) issues.push({ severity: 'error', message: `compose.yaml line ${e.line}: ${e.message}` })
  } catch (e) {
    issues.push({ severity: 'error', message: `Generated compose.yaml could not be read back: ${(e as Error).message}` })
  }

  const order: Record<Severity, number> = { error: 0, warning: 1, info: 2 }
  return issues.sort((a, b) => order[a.severity] - order[b.severity])
}
