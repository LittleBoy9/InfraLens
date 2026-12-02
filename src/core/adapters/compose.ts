/**
 * Docker Compose adapter (compose.yaml / docker-compose.yml, incl. overrides).
 *
 * Graph: networks / volumes / secrets / configs → services (with depends_on
 * start order), the host machine → services that publish ports, ${VAR}
 * interpolation → env variables, and `build:` → the Dockerfile's final image.
 */
import { isMap, isScalar, LineCounter, parseDocument, type Pair } from 'yaml'
import { looksSecret, type AdapterResult, type Dep, type InfraNode, type SourceFile } from '../model/build'
import type { Category } from '../model/catalog'
import type { HclAttribute } from '../parser/hcl'

interface Options {
  envFiles: SourceFile[]
  dockerfiles: string[]
}

const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')

function joinPath(...parts: string[]) {
  const out: string[] = []
  for (const part of parts.join('/').split('/')) {
    if (!part || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return out.join('/')
}

/** image / name patterns → category, icon, plain-English role (shared with the Kubernetes adapter) */
export const SERVICE_KINDS: [RegExp, Category, string, string][] = [
  [/(postgres|postgis|timescale|mysql|mariadb|mongo|cockroach|cassandra|scylla|couchdb|neo4j|influxdb|clickhouse|mssql|sqlserver|oracle)/, 'database', 'Database', 'Database'],
  [/(redis|valkey|memcached|keydb|dragonfly)/, 'database', 'Database', 'Cache'],
  [/(elasticsearch|opensearch|meilisearch|typesense|solr)/, 'database', 'Search', 'Search engine'],
  [/(nginx|traefik|caddy|haproxy|envoy|kong|apache|httpd)/, 'loadbalancer', 'Shuffle', 'Web server / reverse proxy'],
  [/(rabbitmq|kafka|redpanda|nats|zookeeper|activemq|mosquitto|pulsar|mailhog|mailpit)/, 'messaging', 'MessageSquare', 'Messaging'],
  [/(prometheus|grafana|loki|jaeger|tempo|otel|opentelemetry|kibana|zipkin|alertmanager|cadvisor|node-exporter|datadog)/, 'monitoring', 'Activity', 'Monitoring'],
  [/(minio|localstack|azurite|seaweedfs)/, 'storage', 'HardDrive', 'Object storage'],
  [/(keycloak|vault|authelia|authentik|oauth2-proxy|dex)/, 'identity', 'KeyRound', 'Auth / secrets'],
]

/** list-valued settings written wrong (a scalar, a map, null entries) must not crash the build */
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v.filter((x) => x !== null && x !== undefined) : v === null || v === undefined ? [] : typeof v === 'object' ? [] : [v])

const asMap = <T>(v: unknown): Record<string, T> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, T>) : {})

const INTERP = /\$\$|\$\{([A-Za-z_]\w*)(?:(:?[-?+])([^}]*))?\}|\$([A-Za-z_]\w*)/g

/** compact one-line rendering of a YAML value, masking secret-looking env values */
function fmt(key: string, v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'string') return JSON.stringify(v)
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (key === 'environment') {
    if (Array.isArray(v)) v = v.map((e) => (typeof e === 'string' && looksSecret(e.split('=')[0]) && e.includes('=') ? `${e.split('=')[0]}=••••` : e))
    else if (typeof v === 'object') v = Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, looksSecret(k) && x ? '••••' : x]))
  }
  const s = JSON.stringify(v)
  return s.length > 300 ? s.slice(0, 300) + '…' : s
}

function parseEnv(src: string) {
  const m = new Map<string, string>()
  for (const line of src.split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith('#')) continue
    const r = /^(?:export\s+)?([A-Za-z_][\w.]*)\s*=\s*(.*)$/.exec(t)
    if (r) m.set(r[1], r[2].replace(/^(['"])(.*)\1$/, '$2'))
  }
  return m
}

export function composeAdapter(files: SourceFile[], opts: Options): AdapterResult {
  const nodes = new Map<string, InfraNode>()
  const errors: AdapterResult['errors'] = []
  const unresolved: AdapterResult['unresolved'] = []
  const dirs = new Set(files.map((f) => dirOf(f.path)))
  const multiDir = dirs.size > 1

  // base compose files first, overrides after (docker-compose.override.yml merges on top)
  const ordered = [...files].sort((a, b) => Number(/override/i.test(a.path)) - Number(/override/i.test(b.path)) || a.path.localeCompare(b.path))

  for (const f of ordered) {
    const dir = dirOf(f.path)
    const P = multiDir && dir ? `${dir}/` : ''
    const lc = new LineCounter()
    const doc = parseDocument(f.content, { lineCounter: lc, uniqueKeys: false })
    for (const e of doc.errors) errors.push({ file: f.path, line: lc.linePos(e.pos[0]).line, message: e.message.split('\n')[0] })
    const js = (doc.toJS({ maxAliasCount: 1000 }) ?? {}) as Record<string, unknown>
    if (!js || typeof js !== 'object') continue
    const env = new Map<string, string>()
    // Compose only reads a file named exactly `.env` next to the compose file (.env.example etc. are ignored)
    const envFile = opts.envFiles.find((e) => e.path === (dir ? `${dir}/.env` : '.env'))
    if (envFile) for (const [k, v] of parseEnv(envFile.content)) env.set(k, v)
    const envFileName = '.env'

    // ---- line helpers
    const lineOf = (offset: number) => lc.linePos(offset).line
    const endLineOf = (offset: number) => {
      const p = lc.linePos(offset)
      return p.col === 1 ? p.line - 1 : p.line
    }
    const pairIn = (map: unknown, key: string): Pair | undefined =>
      isMap(map) ? (map.items as Pair[]).find((p) => isScalar(p.key) && String(p.key.value) === key) : undefined
    const section = (name: string) => pairIn(doc.contents, name)?.value
    const span = (map: unknown, key: string) => {
      const p = pairIn(map, key)
      const k = p?.key as { range?: [number, number, number] } | undefined
      const v = p?.value as { range?: [number, number, number] } | undefined
      const line = k?.range ? lineOf(k.range[0]) : 1
      return { line, endLine: v?.range ? Math.max(line, endLineOf(v.range[1])) : line }
    }

    const mk = (n: Partial<InfraNode> & Pick<InfraNode, 'id' | 'kind' | 'type' | 'name' | 'line' | 'endLine'>): InfraNode => {
      const existing = nodes.get(n.id)
      if (existing) {
        // override file: merge onto the base definition
        existing.attributes.push(...(n.attributes ?? []))
        return existing
      }
      const node: InfraNode = {
        format: 'compose',
        file: f.path,
        modulePath: [],
        attributes: [],
        blocks: [],
        deps: [],
        category: 'container',
        friendly: n.type,
        description: '',
        icon: 'Box',
        provider: 'docker',
        ...n,
      }
      nodes.set(node.id, node)
      return node
    }
    const addDep = (n: InfraNode, d: Dep) => {
      if (d.target === n.id || n.deps.some((x) => x.target === d.target && x.via === d.via)) return
      n.deps.push(d)
    }

    const attrsOf = (map: unknown, obj: Record<string, unknown>): HclAttribute[] =>
      Object.entries(obj ?? {}).map(([k, v]) => ({ name: k, expr: fmt(k, v), line: span(map, k).line }))

    // ---- ${VAR} interpolation → env variable nodes
    const varNode = (name: string, def: string | undefined, required: boolean, line: number) => {
      const id = `${P}env.${name}`
      const fromFile = env.get(name)
      const value = fromFile ?? def
      const n = mk({
        id,
        kind: 'variable',
        type: 'variable',
        name,
        line,
        endLine: line,
        icon: 'Variable',
        category: 'other',
        friendly: 'Environment variable',
        kindLabel: 'Env variable',
        pillLabel: 'env',
        description: `Substituted into the Compose file wherever \${${name}} appears. Compose reads it from your shell or the ${envFileName} file next to the compose file.`,
        value,
        valueFrom: fromFile !== undefined ? envFileName : def !== undefined ? 'default in compose file' : undefined,
        secret: looksSecret(name),
      })
      if (value === undefined)
        n.requiredHint = required ? `Required: Compose stops with an error if ${name} is not set (in your shell or ${envFileName}).` : `Not set: Compose will use an empty string unless you set ${name} in your shell or ${envFileName}.`
      return n
    }
    const interp = (n: InfraNode, value: unknown, via: string, line: number) => {
      const walk = (v: unknown) => {
        if (typeof v === 'string') {
          for (const m of v.matchAll(INTERP)) {
            const name = m[1] ?? m[4]
            if (!name) continue
            const op = m[2]
            const vn = varNode(name, op?.endsWith('-') ? m[3] : undefined, !!op?.endsWith('?'), line)
            addDep(n, { target: vn.id, via, explicit: false })
          }
        } else if (Array.isArray(v)) v.forEach(walk)
        else if (v && typeof v === 'object') Object.values(v).forEach(walk)
      }
      walk(value)
    }

    // ---- top-level networks / volumes / secrets / configs
    const topLevel = (key: 'networks' | 'volumes' | 'secrets' | 'configs') => {
      const map = section(key)
      for (const [name, def] of Object.entries(asMap<unknown>(js[key]))) {
        const sp = span(map, name)
        const d = asMap<unknown>(def)
        const external = !!d.external
        const meta = {
          networks: { cat: 'network' as Category, icon: 'Network', label: 'Network', desc: `A private virtual network (${String(d.driver ?? 'bridge')} driver). Containers on the same network can reach each other by service name.` },
          volumes: { cat: 'storage' as Category, icon: 'HardDrive', label: 'Volume', desc: 'A named volume: persistent storage managed by Docker that survives container restarts and re-creation.' },
          secrets: { cat: 'security' as Category, icon: 'Lock', label: 'Secret', desc: 'A secret mounted into containers as a file under /run/secrets, instead of an environment variable.' },
          configs: { cat: 'utility' as Category, icon: 'FileText', label: 'Config', desc: 'A configuration file mounted into containers.' },
        }[key]
        const n = mk({
          id: `${P}${key.slice(0, -1)}.${name}`,
          kind: 'resource',
          type: key.slice(0, -1),
          name,
          ...sp,
          icon: meta.icon,
          category: meta.cat,
          kindLabel: meta.label,
          friendly: external ? `${meta.label} · external` : meta.label,
          description: meta.desc + (external ? ' It is marked external: it must already exist, Compose will not create it.' : ''),
          attributes: attrsOf(isMap(map) ? pairIn(map, name)?.value : undefined, d as Record<string, unknown>),
          creatable: external ? false : undefined,
          containerRank: key === 'networks' ? 3 : undefined,
        })
        interp(n, d, 'definition', sp.line)
      }
    }
    topLevel('networks')
    topLevel('volumes')
    topLevel('secrets')
    topLevel('configs')

    // ---- services
    const servicesMap = section('services')
    const services = asMap<unknown>(js.services)
    let usesDefaultNet = false
    let publishes = false
    const hostId = `${P}host`
    const networkDeps: [InfraNode, string][] = []

    for (const [name, raw] of Object.entries(services)) {
      const svc = asMap<unknown>(raw)
      const svcAst = pairIn(servicesMap, name)?.value
      const sp = span(servicesMap, name)
      const image = typeof svc.image === 'string' ? svc.image : undefined
      const build = svc.build as string | { context?: string; dockerfile?: string; target?: string } | undefined
      const ctx = typeof build === 'string' ? build : build?.context ?? (build ? '.' : undefined)
      const probe = `${image ?? ''} ${name}`.toLowerCase()
      const kindHit = SERVICE_KINDS.find(([re]) => re.test(probe))
      const replicas = (svc.deploy as { replicas?: number } | undefined)?.replicas ?? (svc.scale as number | undefined)

      const n = mk({
        id: `${P}service.${name}`,
        kind: 'resource',
        type: image ?? (ctx ? `build: ${ctx}` : 'service'),
        name,
        ...sp,
        icon: kindHit?.[2] === 'Search' ? 'Search' : (kindHit?.[2] ?? 'Container'),
        category: kindHit?.[1] ?? 'container',
        kindLabel: 'Service',
        friendly: `${kindHit?.[3] ?? 'Service'} · ${image ?? (ctx ? `built from ${ctx}` : 'container')}`,
        attributes: attrsOf(svcAst, svc),
        count: replicas && replicas !== 1 ? String(replicas) : undefined,
      })
      const notes: string[] = []

      // depends_on: start order (with health conditions)
      const dependsOn = svc.depends_on
      const depList: [string, string | undefined][] =
        dependsOn && typeof dependsOn === 'object' && !Array.isArray(dependsOn)
          ? Object.entries(dependsOn as Record<string, { condition?: string } | null>).map(([k, v]) => [k, v?.condition])
          : asArray(dependsOn).map((d) => [String(d), undefined])
      for (const [dep, cond] of depList) {
        const label = cond === 'service_healthy' ? 'depends_on (healthy)' : cond === 'service_completed_successfully' ? 'depends_on (completed)' : 'depends_on'
        addDep(n, { target: `${P}service.${dep}`, via: label, explicit: true })
        if (cond === 'service_healthy') notes.push(`Waits until "${dep}" reports healthy before starting.`)
        if (cond === 'service_completed_successfully') notes.push(`Waits until "${dep}" has run to completion (e.g. a migration job) before starting.`)
      }
      for (const l of asArray(svc.links)) addDep(n, { target: `${P}service.${String(l).split(':')[0]}`, via: 'links', explicit: false })
      for (const v of asArray(svc.volumes_from)) {
        const s = String(v).split(':')[0]
        if (s !== 'container') addDep(n, { target: `${P}service.${s}`, via: 'volumes_from', explicit: false })
      }
      const netMode = typeof svc.network_mode === 'string' ? svc.network_mode : undefined
      if (netMode?.startsWith('service:')) addDep(n, { target: `${P}service.${netMode.slice(8)}`, via: 'network_mode', explicit: false })
      const ext = svc.extends as { service?: string; file?: string } | undefined
      if (ext?.service && !ext.file) addDep(n, { target: `${P}service.${ext.service}`, via: 'extends', explicit: false })

      // networks
      const nets = svc.networks && typeof svc.networks === 'object' && !Array.isArray(svc.networks) ? Object.keys(svc.networks) : asArray(svc.networks).map(String)
      if (!nets.length && !netMode) networkDeps.push([n, 'default'])
      for (const net of nets) networkDeps.push([n, net])
      // `default` named explicitly (networks: [default, backend]) is still the auto-created network
      if ((!nets.length && !netMode) || nets.includes('default')) usesDefaultNet = true
      if (netMode === 'host') notes.push('Uses the host network directly (network_mode: host): no network isolation.')

      // volumes
      for (const raw of asArray(svc.volumes)) {
        const v = (typeof raw === 'object' ? raw : String(raw)) as string | { type?: string; source?: string; target?: string }
        const src = typeof v === 'string' ? v.split(':')[0] : v.source
        const target = typeof v === 'string' ? v.split(':')[1] : v.target
        const isNamed = src && !/^[./~$]/.test(src) && (typeof v === 'string' ? v.includes(':') : v.type === 'volume')
        if (isNamed) {
          const vid = `${P}volume.${src}`
          if (!nodes.has(vid)) unresolved.push({ from: n.id, ref: `volume "${src}" (not declared under top-level volumes:)` })
          addDep(n, { target: vid, via: target ? `mount ${target}` : 'volume', explicit: false })
        } else if (src && target) notes.push(`Mounts ${src} from your machine at ${target}.`)
      }
      for (const key of ['secrets', 'configs'] as const)
        for (const s of asArray(svc[key])) {
          const sname = typeof s === 'object' ? (s as { source?: string }).source : String(s)
          if (sname) addDep(n, { target: `${P}${key.slice(0, -1)}.${sname}`, via: key, explicit: false })
        }

      // published ports → host
      const ports = asArray(svc.ports)
        .map((raw) => {
          const p = raw as string | number | { published?: string | number; target?: number }
          if (typeof p === 'object') {
            if (p.target === undefined || p.target === null) return ''
            return p.published !== undefined && p.published !== null && p.published !== '' ? `${p.published}→${p.target}` : `random→${p.target}`
          }
          const parts = String(p).replace(/\/(tcp|udp)$/, '').split(':')
          return parts.length === 1 ? `random→${parts[0]}` : `${parts[parts.length - 2]}→${parts[parts.length - 1]}`
        })
        .filter(Boolean)
      if (ports.length) {
        publishes = true
        addDep(n, { target: hostId, via: `ports ${ports.join(', ')}`, explicit: false })
        notes.push(...ports.map((p) => (p.startsWith('random') ? `Container port ${p.split('→')[1]} is published on a random host port.` : `Reachable from your machine at localhost:${p.split('→')[0]} (container port ${p.split('→')[1]}).`)))
      } else if (!netMode) notes.push('No published ports: only other containers on its networks can reach it.')

      // build: → Dockerfile
      if (ctx) {
        const dockerfile = joinPath(dir, ctx, typeof build === 'object' && build.dockerfile ? build.dockerfile : 'Dockerfile')
        if (opts.dockerfiles.includes(dockerfile)) addDep(n, { target: `${dockerfile}#image`, via: typeof build === 'object' && build.target ? `build (--target ${build.target})` : 'build', explicit: false })
        else notes.push(`Built from ${dockerfile} (not uploaded, so its stages are not shown).`)
      }
      if (svc.healthcheck) notes.push('Has a health check, so other services can wait for it to be healthy.')
      if (svc.restart) notes.push(`Restart policy: ${String(svc.restart)}.`)
      if (Array.isArray(svc.profiles) && svc.profiles.length) {
        // services behind a profile are not started by a plain `docker compose up`
        n.creatable = false
        n.kindLabel = 'Service (optional profile)'
        notes.push(`Only started when its profile is enabled: docker compose --profile ${String(svc.profiles[0])} up.`)
      }

      // ${VAR} interpolation anywhere in the service
      for (const [k, v] of Object.entries(svc)) interp(n, v, k, span(svcAst, k).line)

      const what = kindHit ? kindHit[3].toLowerCase() : 'application'
      n.description = `A container (${what}) ${image ? `running the image ${image}` : `built from the Dockerfile in ${ctx}`}. Compose starts it after everything it depends on${replicas && replicas > 1 ? `, and runs ${replicas} copies of it` : ''}.`
      n.notes = [...new Set([...(n.notes ?? []), ...notes])]
    }

    if (usesDefaultNet && !nodes.has(`${P}network.default`))
      mk({
        id: `${P}network.default`,
        kind: 'resource',
        type: 'network',
        name: 'default',
        line: span(servicesMap ? doc.contents : undefined, 'services').line,
        endLine: span(servicesMap ? doc.contents : undefined, 'services').line,
        icon: 'Network',
        category: 'network',
        kindLabel: 'Network',
        friendly: 'Network · created automatically',
        description: 'Compose creates this network automatically for services that do not list networks. Services on it reach each other by service name (e.g. http://api:3000).',
        containerRank: 3,
      })
    for (const [n, net] of networkDeps) {
      const id = `${P}network.${net}`
      if (!nodes.has(id)) unresolved.push({ from: n.id, ref: `network "${net}"` })
      addDep(n, { target: id, via: 'networks', explicit: false })
    }

    if (publishes && !nodes.has(hostId))
      mk({
        id: hostId,
        kind: 'resource',
        type: 'host',
        name: 'host',
        line: 1,
        endLine: 1,
        icon: 'Globe',
        category: 'network',
        kindLabel: 'Host',
        friendly: 'Your machine / outside world',
        description: 'The machine running Docker. Containers that publish ports (ports:) can be reached from here, and from outside if the machine is public.',
        creatable: false,
        easy: true,
      })
  }

  return { nodes: [...nodes.values()], errors, unresolved }
}
