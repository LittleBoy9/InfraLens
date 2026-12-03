/**
 * Builder design model and the generator that turns it into real files:
 * compose.yaml, .env (random passwords), nginx config, starter Dockerfiles.
 */
import { Document, Scalar } from 'yaml'
import type { SourceFile } from '../../core/model/build'
import { STARTER_DOCKERFILES, templateById, type Template } from './templates'

export interface EnvVar {
  key: string
  value: string
}

/** what the builder generates: Docker Compose (default, and every design saved before targets existed) or Terraform for AWS */
export type TargetId = 'compose' | 'aws'

/** a component setting of the Terraform target (CIDR, instance type, …) */
export type PropValue = string | number | boolean

export interface Service {
  id: string
  name: string
  template: string
  image: string
  /** built from ./<name> instead of pulling `image` */
  build: boolean
  containerPort?: number
  /** published on the host when set */
  hostPort?: number
  replicas: number
  env: EnvVar[]
  volume: boolean
  healthcheck: boolean
  command?: string
  cpus?: number
  memoryMb?: number
  /** load model: requests/second one replica handles, and its own latency */
  capacity: number
  latencyMs: number
  /** Terraform target only: the component's settings (keys come from its AWS template) */
  props?: Record<string, PropValue>
  x: number
  y: number
}

export interface Link {
  id: string
  /** caller (uses) */
  from: string
  /** callee (is used) */
  to: string
  /** start only after the callee is healthy */
  waitHealthy: boolean
  /** calls made to `to` per request handled by `from` (load model) */
  calls: number
}

export interface Design {
  /** missing = 'compose' (old saved designs and share links have no target) */
  target?: TargetId
  name: string
  services: Service[]
  links: Link[]
  /** stable random secrets per variable name, so regenerating does not change them */
  secrets: Record<string, string>
}

export const uid = () => Math.random().toString(36).slice(2, 10)

export function randomSecret(len = 20) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
  const buf = new Uint32Array(len)
  crypto.getRandomValues(buf)
  return Array.from(buf, (n) => chars[n % chars.length]).join('')
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'service'

const DEFAULT_NAMES: Record<string, string> = {
  nginx: 'proxy',
  web: 'web',
  'node-api': 'api',
  'python-api': 'api',
  'go-api': 'api',
  image: 'app',
  worker: 'worker',
  postgres: 'db',
  mysql: 'db',
  mongo: 'mongo',
  redis: 'cache',
  minio: 'storage',
  rabbitmq: 'queue',
  nats: 'nats',
  prometheus: 'prometheus',
  grafana: 'grafana',
}

export function newService(templateId: string, existing: Service[], x: number, y: number): Service {
  const t = templateById(templateId)
  const base = DEFAULT_NAMES[t.id] ?? slug(t.label)
  let name = base
  for (let i = 2; existing.some((s) => s.name === name); i++) name = `${base}${i}`
  const usedPorts = new Set(existing.map((s) => s.hostPort).filter(Boolean))
  let hostPort = t.publish
  while (hostPort && usedPorts.has(hostPort)) hostPort++
  return {
    id: uid(),
    name,
    template: t.id,
    image: t.image ?? '',
    build: !!t.build,
    containerPort: t.containerPort,
    hostPort,
    replicas: 1,
    env: Object.entries(t.env ?? {}).map(([key, value]) => ({ key, value })),
    volume: !!t.volumeMount,
    healthcheck: !!t.healthcheck,
    command: t.command,
    capacity: t.perf.capacity,
    latencyMs: t.perf.latencyMs,
    x,
    y,
  }
}

export const secretVar = (svc: Service, suffix: string) => `${svc.name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_${suffix}`

/** a service's own value for an env key (falls back to the template default) */
export function envValue(svc: Service, key: string): string {
  const own = svc.env.find((e) => e.key.trim() === key)
  return own ? own.value : (templateById(svc.template).env?.[key] ?? '')
}

/** container port as text, for {port} placeholders */
const portOf = (svc: Service, t: Template) => String(svc.containerPort ?? t.containerPort ?? 80)

/** Compose interpolates `$` everywhere: escape it so a literal value stays literal */
export const escapeDollar = (v: string) => v.replace(/\$/g, '$$$$')

/** `${VAR}`, `${VAR:-x}`, `${VAR:?msg}` or `$VAR` as the whole value: an intended reference to .env */
const REF_RE = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?::?[-?+][^}]*)?\}|([A-Za-z_][A-Za-z0-9_]*))$/
export function envReference(v: string): string | undefined {
  const m = REF_RE.exec(v.trim())
  return m ? (m[1] ?? m[2]) : undefined
}

/** user-typed env value as written to compose.yaml: references kept, other `$` escaped */
export const composeEnvValue = (v: string) => (envReference(v) ? v.trim() : escapeDollar(v))

function connectValue(t: Template, callee: Service) {
  if (!t.connect) return undefined
  return {
    key: t.connect.key,
    value: t.connect.value
      .replace('{name}', callee.name)
      .replace(/\{env:(\w+)\}/g, (_, k: string) => encodeURIComponent(envValue(callee, k)))
      .replace(/\{secret:(\w+)\}/g, (_, suf: string) => `\${${secretVar(callee, suf)}}`),
  }
}

/** template health check with {env:KEY} / {port} filled from the service */
export function healthcheckTest(svc: Service): string[] | undefined {
  const t = templateById(svc.template)
  return t.healthcheck?.map((part) =>
    part.replace(/\{port\}/g, portOf(svc, t)).replace(/\{env:(\w+)\}/g, (_, k: string) => escapeDollar(envValue(svc, k))),
  )
}

/** env var a caller receives for one link (e.g. DATABASE_URL), de-duplicated by key */
export function linkEnv(design: Design, svc: Service): EnvVar[] {
  const out: EnvVar[] = []
  const seen = new Set(svc.env.map((e) => e.key))
  for (const l of design.links.filter((l) => l.from === svc.id)) {
    const callee = design.services.find((s) => s.id === l.to)
    if (!callee) continue
    const t = templateById(callee.template)
    const kv = connectValue(t, callee)
    if (!kv) continue
    let key = kv.key
    // two databases → DATABASE_URL, DB2_DATABASE_URL
    if (seen.has(key)) key = `${callee.name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_${kv.key}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ key, value: kv.value })
  }
  return out
}

/** nginx config: first upstream at /, others at /<name>/ */
export function nginxConf(design: Design, proxy: Service): string {
  const targets = design.links
    .filter((l) => l.from === proxy.id)
    .map((l) => design.services.find((s) => s.id === l.to))
    .filter((s): s is Service => !!s && !!s.containerPort)
  const loc = (path: string, s: Service) => `    location ${path} {
        proxy_pass http://${s.name}:${s.containerPort}${path === '/' ? '' : '/'};
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }`
  return `# Generated by InfraLens. Docker's DNS spreads requests across all replicas of a service.
server {
    listen ${proxy.containerPort ?? 80};

    location = /healthz {
        access_log off;
        return 200 "ok";
    }

${targets.length ? targets.map((s, i) => loc(i === 0 ? '/' : `/${s.name}/`, s)).join('\n\n') : '    # Connect this proxy to an app in InfraLens to route traffic to it.\n    location / { return 503; }'}
}
`
}

export interface Generated {
  files: SourceFile[]
  /** service id → [first line, last line] in compose.yaml */
  lines: Map<string, [number, number]>
  /** Terraform target: resource address (`aws_vpc.main`) → the component it came from */
  owners?: Map<string, string>
}

export function generate(design: Design): Generated {
  const doc = new Document({}) as Document
  const projectName = slug(design.name)
  const services: Record<string, unknown> = {}
  const volumes: Record<string, unknown> = {}
  const files: SourceFile[] = []
  const envLines: string[] = []
  /** variables the user references as ${NAME} in env values: they get an entry in .env to fill in */
  const refs: { name: string; by: string }[] = []

  for (const s of design.services) {
    const t = templateById(s.template)
    const svc: Record<string, unknown> = {}
    if (s.build) svc.build = `./${s.name}`
    else svc.image = s.image || 'missing-image'
    if (s.command) svc.command = s.command
    if (s.hostPort && s.containerPort) {
      // always quote "80:80": unquoted xx:yy can be read as a base-60 number by YAML 1.1 parsers
      const port = new Scalar(`${s.hostPort}:${s.containerPort}`)
      port.type = Scalar.QUOTE_DOUBLE
      svc.ports = [port]
    }

    const env: Record<string, string> = {}
    for (const e of s.env) {
      const key = e.key.trim()
      if (!key || t.secrets?.[key]) continue
      // the template's PORT default follows the container port the user picked
      let value = key === 'PORT' && t.env?.PORT === e.value && s.containerPort ? String(s.containerPort) : e.value
      value = composeEnvValue(value)
      env[key] = value
      const ref = envReference(value)
      if (ref && !refs.some((r) => r.name === ref)) refs.push({ name: ref, by: `${s.name}.${key}` })
    }
    // secret keys always come from .env (validate() flags a value typed over them)
    for (const [key, suffix] of Object.entries(t.secrets ?? {})) {
      const v = secretVar(s, suffix)
      env[key] = `\${${v}:?set ${v} in .env}`
      if (!envLines.some((l) => l.startsWith(v + '='))) envLines.push(`${v}=${design.secrets[v] ?? 'change-me'}`)
    }
    for (const e of linkEnv(design, s)) env[e.key] = e.value
    if (Object.keys(env).length) svc.environment = env

    const deps = design.links.filter((l) => l.from === s.id)
    if (deps.length) {
      const d: Record<string, unknown> = {}
      for (const l of deps) {
        const callee = design.services.find((x) => x.id === l.to)
        if (callee) d[callee.name] = { condition: l.waitHealthy ? 'service_healthy' : 'service_started' }
      }
      svc.depends_on = d
    }

    const vols: string[] = []
    if (s.volume && t.volumeMount) {
      const vname = `${slug(s.name)}-data`
      vols.push(`${vname}:${t.volumeMount}`)
      volumes[vname] = {}
    }
    if (t.role === 'proxy') {
      vols.push(`./${s.name}/default.conf:/etc/nginx/conf.d/default.conf:ro`)
      files.push({ path: `${s.name}/default.conf`, content: nginxConf(design, s) })
    }
    if (vols.length) svc.volumes = vols

    if (s.healthcheck && t.healthcheck) svc.healthcheck = { test: healthcheckTest(s), interval: '5s', timeout: '3s', retries: 10, start_period: '10s' }

    const deploy: Record<string, unknown> = {}
    if (s.replicas > 1) deploy.replicas = s.replicas
    if (s.cpus || s.memoryMb) deploy.resources = { limits: { ...(s.cpus ? { cpus: String(s.cpus) } : {}), ...(s.memoryMb ? { memory: `${s.memoryMb}M` } : {}) } }
    if (Object.keys(deploy).length) svc.deploy = deploy
    svc.restart = 'unless-stopped'
    services[s.name] = svc

    if (s.build && t.build) files.push({ path: `${s.name}/Dockerfile`, content: STARTER_DOCKERFILES[t.build](s.containerPort) })
  }

  const isSet = (name: string) => envLines.some((l) => l.startsWith(name + '='))
  const userVars = refs.filter((r) => !isSet(r.name))
  if (userVars.length) envLines.push('', '# Referenced in your environment variables: fill these in', ...userVars.flatMap((r) => [`# used by ${r.by}`, `${r.name}=`]))

  doc.contents = doc.createNode({ name: projectName, services, ...(Object.keys(volumes).length ? { volumes } : {}) }) as never
  const yaml = `# Generated by InfraLens. Start it with: docker compose up -d\n${doc.toString({ lineWidth: 0 })}`

  // line ranges per service for "show in code"
  const lines = new Map<string, [number, number]>()
  const all = yaml.split('\n')
  for (const s of design.services) {
    const start = all.findIndex((l) => l === `  ${s.name}:`)
    if (start < 0) continue
    let end = start + 1
    while (end < all.length && (all[end].startsWith('    ') || all[end] === '')) end++
    lines.set(s.id, [start + 1, end])
  }

  const out: SourceFile[] = [{ path: 'compose.yaml', content: yaml }]
  if (envLines.length) out.push({ path: '.env', content: `# Generated by InfraLens: passwords and settings. Keep this file out of git.\n${envLines.join('\n')}\n` })
  return { files: [...out, ...files], lines }
}

/** make sure every secret variable has a stable random value */
export function ensureSecrets(design: Design): Design {
  const secrets = { ...design.secrets }
  let changed = false
  for (const s of design.services)
    for (const suffix of Object.values(templateById(s.template).secrets ?? {})) {
      const v = secretVar(s, suffix)
      if (!secrets[v]) {
        secrets[v] = randomSecret()
        changed = true
      }
    }
  return changed ? { ...design, secrets } : design
}

/** A ready-made starting point */
export function starterDesign(): Design {
  const d: Design = { name: 'my-app', services: [], links: [], secrets: {} }
  const add = (t: string, x: number, y: number) => {
    const s = newService(t, d.services, x, y)
    d.services.push(s)
    return s
  }
  const proxy = add('nginx', 0, 160)
  const web = add('web', 320, 40)
  const api = add('node-api', 320, 280)
  api.replicas = 2
  const db = add('postgres', 660, 200)
  const cache = add('redis', 660, 360)
  const queue = add('rabbitmq', 660, 520)
  const worker = add('worker', 1000, 440)
  const link = (a: Service, b: Service, waitHealthy: boolean, calls = 1) => d.links.push({ id: uid(), from: a.id, to: b.id, waitHealthy, calls })
  // from a proxy, `calls` is a traffic-share weight: 25% of requests go to web, 75% to the API
  link(proxy, web, false, 1)
  link(proxy, api, false, 3)
  link(api, db, true, 2)
  link(api, cache, true, 1)
  link(api, queue, true, 0.2)
  link(worker, queue, true, 1)
  link(worker, db, true, 1)
  return ensureSecrets(d)
}
