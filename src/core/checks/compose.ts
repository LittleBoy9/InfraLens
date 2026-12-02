/**
 * Docker Compose checks. The compose files are re-read here (the adapter masks
 * secret values in node attributes), service by service. `${VAR}` values are
 * references and never flagged; values in `.env` are where secrets belong.
 */
import { LineCounter, parseDocument } from 'yaml'
import type { Project } from '../model/build'
import { detectFormat } from '../adapters/detect'
import type { Hit, Rule } from './types'
import { isSecretLiteral, isSecretName, urlWithPassword } from './secrets'

interface Service {
  nodeId: string
  file: string
  name: string
  svc: Record<string, unknown>
  /** line of the value at a path below the service, e.g. ['environment', 'DB_PASSWORD'] */
  line: (...path: (string | number)[]) => number | undefined
}

const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v.filter((x) => x !== null && x !== undefined) : [])

/** every service in every compose file, mapped to its graph node (same id rules as the adapter) */
export function composeServices(p: Project): Service[] {
  const files = p.files.filter((f) => detectFormat(f) === 'compose')
  const multiDir = new Set(files.map((f) => dirOf(f.path))).size > 1
  const out: Service[] = []
  for (const f of files) {
    const dir = dirOf(f.path)
    const P = multiDir && dir ? `${dir}/` : ''
    const lc = new LineCounter()
    let js: unknown
    let doc: ReturnType<typeof parseDocument>
    try {
      doc = parseDocument(f.content, { lineCounter: lc, uniqueKeys: false })
      js = doc.toJS({ maxAliasCount: 1000 })
    } catch {
      continue
    }
    const services = js && typeof js === 'object' ? (js as { services?: unknown }).services : undefined
    if (!services || typeof services !== 'object' || Array.isArray(services)) continue
    for (const [name, raw] of Object.entries(services as Record<string, unknown>)) {
      const nodeId = `${P}service.${name}`
      if (!p.nodes.has(nodeId) || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const line = (...path: (string | number)[]) => {
        for (let i = path.length; i >= 0; i--) {
          const n = doc.getIn(['services', name, ...path.slice(0, i)], true) as { range?: [number, number, number] } | undefined
          if (n?.range) return lc.linePos(n.range[0]).line
        }
        return undefined
      }
      out.push({ nodeId, file: f.path, name, svc: raw as Record<string, unknown>, line })
    }
  }
  return out
}

type Check = (s: Service, p: Project) => Hit[]
const perService = (check: Check) => (p: Project) => composeServices(p).flatMap((s) => check(s, p).map((h) => ({ file: s.file, ...h })))

/** environment as [key, value, path] whether written as a map or a list */
function envEntries(svc: Record<string, unknown>): [string, string | undefined, (string | number)[]][] {
  const env = svc.environment
  if (Array.isArray(env))
    return env.flatMap((e, i) => {
      if (typeof e !== 'string') return []
      const eq = e.indexOf('=')
      return [[eq === -1 ? e : e.slice(0, eq), eq === -1 ? undefined : e.slice(eq + 1), ['environment', i]]] as [string, string | undefined, (string | number)[]][]
    })
  if (env && typeof env === 'object')
    return Object.entries(env as Record<string, unknown>).map(([k, v]) => [k, v === null || v === undefined ? undefined : String(v), ['environment', k]])
  return []
}

const DOCKER_SOCK = /^\/(var\/)?run\/docker\.sock$/
const BAD_CAPS = new Set(['ALL', 'SYS_ADMIN'])

/** "host_ip:published:target", "published:target", "target" → host ip (if any) */
function portBindings(svc: Record<string, unknown>): { hostIp?: string; published: string; target: string; index: number }[] {
  return asArray(svc.ports).flatMap((raw, index) => {
    if (typeof raw === 'object') {
      const o = raw as { host_ip?: string; published?: string | number; target?: number }
      if (o.target === undefined || o.published === undefined || o.published === null || o.published === '') return []
      return [{ hostIp: o.host_ip, published: String(o.published), target: String(o.target), index }]
    }
    const s = String(raw).replace(/\/(tcp|udp|sctp)$/, '')
    // [ipv6]:published:target
    const v6 = /^\[([^\]]+)\]:(.*)$/.exec(s)
    const parts = (v6 ? v6[2] : s).split(':')
    // "5432" alone publishes on a random host port: rarely meant, skipped
    if (parts.length < 2) return []
    const [published, target] = parts.slice(-2)
    return [{ hostIp: v6 ? v6[1] : parts.length > 2 ? parts[0] : undefined, published, target, index }]
  })
}

const LOCAL_IPS = /^(127\.\d+\.\d+\.\d+|::1|localhost)$/

export const COMPOSE_RULES: Rule[] = [
  {
    id: 'compose-privileged', format: 'compose', severity: 'high', title: 'Privileged container',
    why: 'privileged: true gives the container every Linux capability and access to all host devices. A process that breaks out of it is effectively root on the host.',
    fix: 'Remove privileged: true and add only the capability you need, e.g. cap_add: [NET_ADMIN].',
    check: perService((s) => (s.svc.privileged === true || s.svc.privileged === 'true' ? [{ nodeId: s.nodeId, line: s.line('privileged') }] : [])),
  },
  {
    id: 'compose-host-network', format: 'compose', severity: 'medium', title: 'Uses the host network',
    why: 'network_mode: host removes network isolation: the container shares the host\'s interfaces, so everything it listens on is exposed wherever the host is, and it can reach services bound to the host\'s localhost.',
    fix: 'Drop network_mode: host and publish only the ports you need, e.g. ports: ["127.0.0.1:8080:8080"].',
    check: perService((s) => (s.svc.network_mode === 'host' ? [{ nodeId: s.nodeId, line: s.line('network_mode') }] : [])),
  },
  {
    id: 'compose-docker-socket', format: 'compose', severity: 'high', title: 'Docker socket mounted',
    why: 'Mounting /var/run/docker.sock lets the container start other containers, including privileged ones that mount the host filesystem: it is root on the host, even when mounted read-only.',
    fix: 'Remove the mount; if the tool needs Docker events, put a filtering proxy in between (e.g. tecnativa/docker-socket-proxy) and grant only the API calls it uses.',
    check: perService((s) =>
      asArray(s.svc.volumes).flatMap((v, i) => {
        const src = typeof v === 'string' ? v.split(':')[0] : (v as { source?: string }).source
        return src && DOCKER_SOCK.test(src) ? [{ nodeId: s.nodeId, line: s.line('volumes', i) }] : []
      }),
    ),
  },
  {
    id: 'compose-cap-add', format: 'compose', severity: 'high', title: 'Dangerous capability added',
    why: 'cap_add: ALL or SYS_ADMIN gives the container near-root powers over the host kernel (mounting filesystems, changing namespaces), which makes container escapes easy.',
    fix: 'Add only the narrow capability the process needs (e.g. NET_BIND_SERVICE), or none; consider cap_drop: [ALL] first.',
    check: perService((s) =>
      asArray(s.svc.cap_add).flatMap((c, i) => {
        const cap = String(c).toUpperCase().replace(/^CAP_/, '')
        return BAD_CAPS.has(cap) ? [{ nodeId: s.nodeId, line: s.line('cap_add', i), title: `Dangerous capability added (${cap})` }] : []
      }),
    ),
  },
  {
    id: 'compose-image-tag', format: 'compose', severity: 'low', title: 'Image not pinned to a version',
    why: 'Without a tag (or with :latest) every pull can fetch a different version, so the same compose file can start different software tomorrow and rollbacks are guesswork.',
    fix: 'Pin a version, e.g. image: postgres:16.4 (or a digest, postgres@sha256:…).',
    check: perService((s) => {
      const img = typeof s.svc.image === 'string' ? s.svc.image : undefined
      // `image:` next to `build:` names the image being built; `${TAG}` is a reference
      if (!img || s.svc.build || img.includes('$') || img.includes('@')) return []
      const last = img.split('/').pop() ?? ''
      const tag = last.includes(':') ? last.slice(last.lastIndexOf(':') + 1) : undefined
      if (tag !== undefined && tag !== 'latest') return []
      return [{ nodeId: s.nodeId, line: s.line('image'), title: tag ? 'Image uses :latest' : 'Image has no tag (means :latest)' }]
    }),
  },
  {
    id: 'compose-plaintext-secret', format: 'compose', severity: 'medium', title: 'Plain-text secret in environment',
    why: 'The secret is written in the compose file, so it ends up in version control and in docker inspect output for anyone with Docker access.',
    fix: 'Reference it instead: DB_PASSWORD: ${DB_PASSWORD} with the value in a git-ignored .env file, or use Compose secrets: (mounted under /run/secrets).',
    check: perService((s) =>
      envEntries(s.svc).flatMap(([k, v, path]) => {
        if (v === undefined) return []
        if (isSecretName(k) && isSecretLiteral(v)) return [{ nodeId: s.nodeId, line: s.line(...path), title: `Plain-text secret in ${k}` }]
        if (urlWithPassword(v)) return [{ nodeId: s.nodeId, line: s.line(...path), title: `Password inside ${k} URL` }]
        return []
      }),
    ),
  },
  {
    id: 'compose-db-port-public', format: 'compose', severity: 'medium', title: 'Database port published on all interfaces',
    why: 'ports: "5432:5432" listens on 0.0.0.0, so the database is reachable from your network (or the internet on a server). Docker writes its own firewall rules, so ufw/firewalld do not block it.',
    fix: 'Bind to localhost, e.g. "127.0.0.1:5432:5432", or remove ports: entirely; other services reach it by name on the Compose network.',
    check: perService((s, p) => {
      if (p.nodes.get(s.nodeId)?.category !== 'database') return []
      return portBindings(s.svc)
        .filter((b) => !b.hostIp || !LOCAL_IPS.test(b.hostIp))
        .map((b) => ({ nodeId: s.nodeId, line: s.line('ports', b.index), title: `Database port ${b.published} published on all interfaces` }))
    }),
  },
]
