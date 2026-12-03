/**
 * Docker Compose adapter (compose.yaml / docker-compose.yml, incl. overrides).
 *
 * Graph: networks / volumes / secrets / configs → services (with depends_on
 * start order), the host machine → services that publish ports, ${VAR}
 * interpolation → env variables, and `build:` → the Dockerfile's final image.
 *
 * Multi-file: `include:` pulls other compose files into the project (nested,
 * cycle-safe, conflicts reported) and `extends:` merges a base service in.
 */
import { isMap, isScalar, isSeq, LineCounter, parseDocument, type Document, type Pair } from 'yaml'
import { looksSecret, type AdapterResult, type Dep, type InfraNode, type SourceFile } from '../model/build'
import type { Category } from '../model/catalog'
import type { HclAttribute } from '../parser/hcl'
import { asArray, asMap, dirOf, joinPath, mergeService, rebaseService } from './composeMerge'
import { expectedPath, findProvided, isRemoteRef, KIND_TEXT, NO_DOWNLOAD_TEXT, parseRemoteRef, REMOTE_DIR, REMOTE_INCLUDE_TYPE, type RemoteInclude, type RemoteRef } from './composeRemote'

interface Options {
  envFiles: SourceFile[]
  dockerfiles: string[]
  /** other uploaded files (YAML not detected as Compose, env files) that `include:`, `extends.file` and `env_file` may point at */
  extraFiles?: SourceFile[]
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

interface Loaded {
  file: SourceFile
  doc: Document
  lc: LineCounter
  js: Record<string, unknown>
}

interface IncludeEntry {
  /** upload-relative; several paths merge as overrides of each other */
  paths: string[]
  projectDir?: string
  envFiles?: string[]
  /** remote references in `path` that have no file yet (the entry is skipped) */
  missing: RemoteRef[]
  /** remote references in `path` that resolved to a project file */
  mapped: { ref: RemoteRef; path: string }[]
  line: number
  endLine: number
}

/** one Compose load: the directory relative paths resolve against, the env it interpolates with, and its place in the include tree */
interface Ctx {
  /** id prefix of the top-level project (`dir/` when several compose dirs) */
  P: string
  dir: string
  env: Map<string, string>
  envLabel: string
  /** [group, file, include entry, file, entry, file …] ids, for conflict detection */
  chain: number[]
}

type Range = { range?: [number, number, number] | null }

const pairIn = (map: unknown, key: string): Pair | undefined =>
  isMap(map) ? (map.items as Pair[]).find((p) => isScalar(p.key) && String(p.key.value) === key) : undefined

const isOverride = (p: string) => /override/i.test(p.split('/').pop() ?? p)
// base compose files first, overrides after (docker-compose.override.yml merges on top)
const byLoadOrder = (a: SourceFile, b: SourceFile) => Number(isOverride(a.path)) - Number(isOverride(b.path)) || a.path.localeCompare(b.path)

export function composeAdapter(files: SourceFile[], opts: Options): AdapterResult {
  const nodes = new Map<string, InfraNode>()
  const errors: AdapterResult['errors'] = []
  const unresolved: AdapterResult['unresolved'] = []
  const remotes: RemoteInclude[] = []

  // everything include: / extends.file / env_file may point at
  const byPath = new Map<string, SourceFile>()
  for (const f of [...(opts.extraFiles ?? []), ...opts.envFiles, ...files]) byPath.set(f.path, f)
  const cache = new Map<string, Loaded | undefined>()
  const load = (path: string): Loaded | undefined => {
    if (cache.has(path)) return cache.get(path)
    const file = byPath.get(path)
    let l: Loaded | undefined
    if (file) {
      const lc = new LineCounter()
      const doc = parseDocument(file.content, { lineCounter: lc, uniqueKeys: false })
      for (const e of doc.errors) errors.push({ file: path, line: lc.linePos(e.pos[0]).line, message: e.message.split('\n')[0] })
      l = { file, doc, lc, js: asMap<unknown>(doc.toJS({ maxAliasCount: 1000 })) }
    }
    cache.set(path, l)
    return l
  }

  // ---- remote include / extends sources: never downloaded, resolved to a provided or uploaded copy
  const remoteCache = new Map<string, { ref: RemoteRef; mapped?: string }>()
  const resolveRemote = (raw: string) => {
    let hit = remoteCache.get(raw)
    if (!hit) {
      const ref = parseRemoteRef(raw)!
      hit = { ref, mapped: findProvided(ref, byPath.keys()) }
      remoteCache.set(raw, hit)
    }
    return hit
  }
  /** upload path a compose file refers to (`dir`-relative local path or a mapped remote one) */
  const localOf = (dir: string, p: string) => (isRemoteRef(p) ? resolveRemote(p).mapped : joinPath(dir, p))
  const noteRemote = (r: RemoteInclude) => {
    if (!remotes.some((x) => x.file === r.file && x.line === r.line && x.ref.raw === r.ref.raw)) remotes.push(r)
  }

  // ---- include: (short form `- path`, long form `- path: … project_directory: … env_file: …`)
  const includesOf = (l: Loaded): IncludeEntry[] => {
    const dir = dirOf(l.file.path)
    const key = pairIn(l.doc.contents, 'include')
    const items = isSeq(key?.value) ? key.value.items : []
    const keyRange = (key?.key as Range | undefined)?.range
    const keyLine = keyRange ? l.lc.linePos(keyRange[0]).line : 1
    const raw = l.js.include
    const list = Array.isArray(raw) ? raw : asArray(raw)
    const out: IncludeEntry[] = []
    list.forEach((entry, i) => {
      if (entry === null || entry === undefined) return
      const r = (items[i] as Range | undefined)?.range
      const line = r ? l.lc.linePos(r[0]).line : keyLine
      const end = r ? l.lc.linePos(r[1]) : undefined
      const endLine = end ? Math.max(line, end.col === 1 ? end.line - 1 : end.line) : line
      const item = typeof entry === 'string' ? { path: entry } : asMap<unknown>(entry)
      const paths = asArray(item.path).map(String)
      if (!paths.length) return
      const missing: RemoteRef[] = []
      const mappedRefs: IncludeEntry['mapped'] = []
      const local: string[] = []
      for (const p of paths) {
        if (!isRemoteRef(p)) local.push(joinPath(dir, p))
        else {
          const { ref, mapped } = resolveRemote(p)
          if (mapped) {
            local.push(mapped)
            mappedRefs.push({ ref, path: mapped })
          } else missing.push(ref)
        }
      }
      // a remote project directory has no local meaning; the mapped copy's folder stands in for it
      const projectDir = typeof item.project_directory === 'string' && !isRemoteRef(item.project_directory) ? joinPath(dir, item.project_directory) : undefined
      out.push({
        paths: missing.length ? [] : local,
        projectDir,
        envFiles: item.env_file !== undefined && item.env_file !== null ? asArray(item.env_file).map((e) => joinPath(dir, String(e))) : undefined,
        missing,
        mapped: mappedRefs,
        line,
        endLine,
      })
    })
    return out
  }
  const extendsSpec = (svc: unknown) => {
    const ext = asMap<unknown>(svc).extends
    const spec = typeof ext === 'string' ? { service: ext } : asMap<unknown>(ext)
    return { service: typeof spec.service === 'string' ? spec.service : undefined, file: typeof spec.file === 'string' ? spec.file : undefined }
  }

  // ---- which files are projects: a file that another compose file includes or extends from belongs to that project
  const refCache = new Map<string, string[]>()
  const refsOf = (path: string): string[] => {
    const hit = refCache.get(path)
    if (hit) return hit
    refCache.set(path, [])
    const l = load(path)
    const refs = l
      ? [
          ...includesOf(l).flatMap((e) => e.paths),
          ...Object.values(asMap<unknown>(l.js.services)).flatMap((s) => {
            const f = extendsSpec(s).file
            const local = f ? localOf(dirOf(path), f) : undefined
            return local ? [local] : []
          }),
        ]
      : []
    refCache.set(path, refs)
    return refs
  }
  const sorted = [...files].sort(byLoadOrder)
  const reach = (p: string, seen: Set<string>) => {
    if (seen.has(p)) return
    seen.add(p)
    for (const r of refsOf(p)) reach(r, seen)
  }
  // transitively: a compose file included via a non-Compose YAML (e.g. one with only networks:) is referenced too
  const referenced = new Set<string>()
  for (const f of sorted) {
    const seen = new Set<string>()
    for (const r of refsOf(f.path)) reach(r, seen)
    seen.delete(f.path)
    for (const p of seen) referenced.add(p)
  }
  // files provided for remote sources only count when something includes them (a provided repo folder may hold other stacks)
  const isProvided = (f: SourceFile) => f.path.startsWith(`${REMOTE_DIR}/`)
  const roots = sorted.filter((f) => !referenced.has(f.path) && !isProvided(f))
  const reached = new Set<string>()
  roots.forEach((f) => reach(f.path, reached))
  // files only reachable through an include cycle are still shown: promote one (a standard compose name first) to a project
  const standard = (f: SourceFile) => Number(!/^(docker-)?compose\.ya?ml$/i.test(f.path.split('/').pop() ?? ''))
  for (const f of [...sorted].sort((a, b) => standard(a) - standard(b)))
    if (!reached.has(f.path) && !isProvided(f)) {
      roots.push(f)
      reach(f.path, reached)
    }
  roots.sort(byLoadOrder)
  const groups = new Map<string, SourceFile[]>()
  for (const f of roots) {
    const d = dirOf(f.path)
    groups.set(d, [...(groups.get(d) ?? []), f])
  }
  const multiDir = groups.size > 1

  const readEnv = (paths: string[], explicit: boolean, from: string) => {
    const env = new Map<string, string>()
    for (const p of paths) {
      const ef = byPath.get(p)
      if (ef) for (const [k, v] of parseEnv(ef.content)) env.set(k, v)
      else if (explicit) unresolved.push({ from, ref: `env_file ${p}: file not in the upload` })
    }
    return env
  }

  // ---- include conflicts: a file and its includes must not define the same resource; override files merge freely
  let seq = 0
  const owners = new Map<string, { chain: number[]; def: string; file: string }>()
  const claim = (id: string, what: string, def: unknown, ctx: Ctx, file: string, line: number) => {
    const json = JSON.stringify(def ?? null)
    const o = owners.get(id)
    if (!o) {
      owners.set(id, { chain: ctx.chain, def: json, file })
      return true
    }
    let i = 0
    while (i < o.chain.length && i < ctx.chain.length && o.chain[i] === ctx.chain[i]) i++
    // same file, or sibling files of one group / include path list (chains diverge at a file slot): override merge
    const merge = i < o.chain.length && i < ctx.chain.length ? i % 2 === 1 || i === 0 : o.chain.length === ctx.chain.length
    if (merge) return true
    // the very same definition reached twice (a file included from two places) is fine
    if (o.def !== json)
      errors.push({ file, line, message: `${what} conflicts with the one defined in ${o.file}: Compose does not let a file redefine an included resource (list an override file in the include's path instead)` })
    return false
  }

  // ---- placeholder card for a remote source the user hasn't provided yet
  /** compose files that are a provided / uploaded copy of a remote source → that source */
  const mappedFrom = new Map<string, RemoteRef>()
  /** placeholder ids per project prefix, so depends_on on a service it would define can point at it */
  const placeholders = new Map<string, Set<string>>()
  const remoteNode = (P: string, ref: RemoteRef, file: string, line: number, endLine: number, via: 'include' | 'extends') => {
    const id = `${P}remote.${`${ref.root.slice(ref.root.indexOf('/') + 1)}/${ref.path}`.replace(/\/+$/, '').replace(/\//g, ':')}`
    if (via === 'include') (placeholders.get(P) ?? placeholders.set(P, new Set()).get(P)!).add(id)
    const existing = nodes.get(id)
    if (existing) return id
    const what = ref.kind === 'git' ? 'a Git repository' : ref.kind === 'oci' ? 'an OCI artifact in a registry' : 'a file on the internet'
    const where = ref.kind === 'git' ? `${ref.path ? `${ref.path} in ` : ''}${ref.host}/${ref.repo}${ref.ref ? ` at ${ref.ref}` : ''}` : ref.label
    nodes.set(id, {
      id,
      format: 'compose',
      kind: 'resource',
      type: REMOTE_INCLUDE_TYPE,
      name: ref.name,
      file,
      line,
      endLine,
      modulePath: [],
      attributes: [
        { name: via === 'include' ? 'include' : 'extends.file', expr: JSON.stringify(ref.raw), line },
        { name: 'source', expr: JSON.stringify(KIND_TEXT[ref.kind]), line },
        { name: 'expected at', expr: JSON.stringify(expectedPath(ref)), line },
      ],
      blocks: [],
      deps: [],
      category: 'other',
      friendly: `Remote ${via} · ${ref.kind === 'git' || ref.kind === 'oci' ? ref.host : KIND_TEXT[ref.kind]} · not downloaded`,
      description: `This ${via === 'include' ? 'include' : 'extends'} points at ${what} (${where}). docker compose would download it when the project starts. ${NO_DOWNLOAD_TEXT}`,
      icon: ref.kind === 'git' ? 'GitBranch' : ref.kind === 'oci' ? 'Package' : 'Globe',
      provider: 'docker',
      kindLabel: 'Remote include',
      creatable: false,
      easy: true,
      notes: [
        via === 'include'
          ? 'Until its file is added, the services, networks and volumes it defines are missing from the diagram.'
          : 'Until its file is added, the settings this service inherits from it are missing.',
      ],
    })
    return id
  }
  /** service node id → placeholder of the remote extends.file it could not read */
  const extendsRemote = new Map<string, { id: string; service: string }>()

  // ---- extends: { service, file? } / extends: name → base config merged in (chains followed, cycles reported)
  const resolveExtends = (
    path: string,
    svc: Record<string, unknown>,
    targetDir: string,
    stack: string[],
    at: { id: string; file: string; line: number; P: string },
  ): { svc: Record<string, unknown>; chain: string[]; inherited: string[] } | undefined => {
    const spec = extendsSpec(svc)
    if (!spec.service) return undefined
    if (spec.file && isRemoteRef(spec.file)) {
      const { ref, mapped } = resolveRemote(spec.file)
      if (!mapped) {
        const id = remoteNode(at.P, ref, at.file, at.line, at.line, 'extends')
        extendsRemote.set(at.id, { id, service: spec.service })
        noteRemote({ ref, via: 'extends', file: at.file, line: at.line, nodeId: id })
        return undefined
      }
      noteRemote({ ref, via: 'extends', file: at.file, line: at.line, mapped })
      mappedFrom.set(mapped, ref)
    }
    const basePath = spec.file ? (localOf(dirOf(path), spec.file) ?? path) : path
    const key = `${basePath}#${spec.service}`
    if (stack.includes(key)) {
      errors.push({ file: at.file, line: at.line, message: `extends cycle: ${[...stack, key].join(' → ')}` })
      return undefined
    }
    const l = load(basePath)
    if (!l) {
      unresolved.push({ from: at.id, ref: `extends ${key}: file not in the upload` })
      return undefined
    }
    const raw = asMap<unknown>(l.js.services)[spec.service]
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      unresolved.push({ from: at.id, ref: `extends ${key}: no service "${spec.service}" in ${basePath}` })
      return undefined
    }
    // relative paths in a base from another file are relative to that file
    const baseDir = basePath === path ? targetDir : dirOf(basePath)
    const deeper = resolveExtends(basePath, raw as Record<string, unknown>, baseDir, [...stack, key], at)
    const base = rebaseService(deeper?.svc ?? (raw as Record<string, unknown>), baseDir, targetDir)
    return { svc: mergeService(base, svc), chain: [key, ...(deeper?.chain ?? [])], inherited: Object.keys(base).filter((k) => k !== 'extends') }
  }

  const loadFile = (path: string, ctx: Ctx, stack: string[]) => {
    const l = load(path)
    if (!l) return
    // included projects load first; their resources join this one
    for (const inc of includesOf(l)) {
      for (const m of inc.mapped) {
        noteRemote({ ref: m.ref, via: 'include', file: path, line: inc.line, mapped: m.path })
        mappedFrom.set(m.path, m.ref)
      }
      if (inc.missing.length) {
        // not downloaded: a placeholder card stands in for the whole entry until its file is added
        for (const ref of inc.missing) noteRemote({ ref, via: 'include', file: path, line: inc.line, nodeId: remoteNode(ctx.P, ref, path, inc.line, inc.endLine, 'include') })
        continue
      }
      const dir = inc.projectDir ?? dirOf(inc.paths[0])
      const env = readEnv(inc.envFiles ?? [dir ? `${dir}/.env` : '.env'], !!inc.envFiles, path)
      const entry = seq++
      for (const p of inc.paths) {
        if (stack.includes(p)) {
          errors.push({ file: path, line: inc.line, message: `include cycle: ${[...stack, p].join(' → ')} (skipped)` })
          continue
        }
        if (!byPath.has(p)) {
          unresolved.push({ from: path, ref: `include ${p}: file not in the upload` })
          continue
        }
        loadFile(p, { P: ctx.P, dir, env, envLabel: inc.envFiles ? inc.envFiles.join(', ') : '.env', chain: [...ctx.chain, entry, seq++] }, [...stack, p])
      }
    }
    processFile(l, ctx)
  }

  const processFile = (l: Loaded, cur: Ctx) => {
    const { file: f, doc, lc, js } = l
    const { P, env, dir, envLabel: envFileName } = cur

    // ---- line helpers
    const lineOf = (offset: number) => lc.linePos(offset).line
    const endLineOf = (offset: number) => {
      const p = lc.linePos(offset)
      return p.col === 1 ? p.line - 1 : p.line
    }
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

    /** line of `key` in `map`, or `fallback` for settings that aren't written there (inherited through extends) */
    const lineIn = (map: unknown, key: string, fallback: number) => (pairIn(map, key) ? span(map, key).line : fallback)
    const attrsOf = (map: unknown, obj: Record<string, unknown>, fallback = 1): HclAttribute[] =>
      Object.entries(obj ?? {}).map(([k, v]) => ({ name: k, expr: fmt(k, v), line: lineIn(map, k, fallback) }))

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
        implicit: true,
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
        if (!claim(`${P}${key.slice(0, -1)}.${name}`, `${key}.${name}`, def, cur, f.path, sp.line)) continue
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
      const own = asMap<unknown>(raw)
      const svcAst = pairIn(servicesMap, name)?.value
      const sp = span(servicesMap, name)
      const id = `${P}service.${name}`
      // extends: merge the base service in; inherited settings point at the `extends:` line
      const extLine = lineIn(svcAst, 'extends', sp.line)
      const ext = own.extends !== undefined && own.extends !== null ? resolveExtends(f.path, own, dir, [`${f.path}#${name}`], { id, file: f.path, line: extLine, P }) : undefined
      const svc = ext?.svc ?? own
      if (!claim(id, `services.${name}`, svc, cur, f.path, sp.line)) continue
      const image = typeof svc.image === 'string' ? svc.image : undefined
      const build = svc.build as string | { context?: string; dockerfile?: string; target?: string } | undefined
      const ctx = typeof build === 'string' ? build : build?.context ?? (build ? '.' : undefined)
      const probe = `${image ?? ''} ${name}`.toLowerCase()
      const kindHit = SERVICE_KINDS.find(([re]) => re.test(probe))
      const replicas = (svc.deploy as { replicas?: number } | undefined)?.replicas ?? (svc.scale as number | undefined)

      const n = mk({
        id,
        kind: 'resource',
        type: image ?? (ctx ? `build: ${ctx}` : 'service'),
        name,
        ...sp,
        icon: kindHit?.[2] === 'Search' ? 'Search' : (kindHit?.[2] ?? 'Container'),
        category: kindHit?.[1] ?? 'container',
        kindLabel: 'Service',
        friendly: `${kindHit?.[3] ?? 'Service'} · ${image ?? (ctx ? `built from ${ctx}` : 'container')}`,
        attributes: attrsOf(svcAst, svc, extLine),
        count: replicas && replicas !== 1 ? String(replicas) : undefined,
      })
      const notes: string[] = []
      if (ext) {
        const via = ext.chain.length > 1 ? `, which extends ${ext.chain.slice(1).join(' → ')}` : ''
        notes.push(`Inherits ${ext.inherited.length ? ext.inherited.join(', ') : 'settings'} from extends ${ext.chain[0]}${via}; its own settings override or add to them.`)
      }
      const missingBase = extendsRemote.get(id)
      if (missingBase) {
        addDep(n, { target: missingBase.id, via: `extends ${missingBase.service}`, explicit: false })
        notes.push(`Extends "${missingBase.service}" from a remote file that InfraLens doesn't download, so the settings it inherits are not shown. Add that file to see them.`)
      }
      const remoteSrc = mappedFrom.get(f.path)
      if (remoteSrc) notes.push(`Comes from the remote source ${remoteSrc.label}, read from ${f.path} (a copy you added; InfraLens never downloads it).`)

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
      for (const [k, v] of Object.entries(svc)) interp(n, v, k, lineIn(svcAst, k, extLine))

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
        implicit: true,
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
        implicit: true,
      })
  }

  for (const [dir, group] of groups) {
    const P = multiDir && dir ? `${dir}/` : ''
    // Compose only reads a file named exactly `.env` next to the compose file (.env.example etc. are ignored)
    const env = readEnv([dir ? `${dir}/.env` : '.env'], false, '')
    const g = seq++
    for (const f of group) loadFile(f.path, { P, dir, env, envLabel: '.env', chain: [g, seq++] }, [f.path])
  }

  // depends_on a service no file defines, while exactly one remote include of that project is missing:
  // it most likely comes from there, so point the edge at the placeholder instead of dropping it
  for (const [P, ids] of placeholders) {
    if (ids.size !== 1) continue
    const [ph] = ids
    for (const n of nodes.values()) {
      if (!n.id.startsWith(`${P}service.`)) continue
      n.deps = n.deps.map((d) => {
        if (!d.target.startsWith(`${P}service.`) || nodes.has(d.target)) return d
        n.notes = [...(n.notes ?? []), `"${d.target.slice(P.length + 8)}" is not defined in the files you have; it is probably defined by the remote include ${remotes.find((r) => r.nodeId === ph)?.ref.label ?? nodes.get(ph)!.name}.`]
        return { ...d, target: ph, via: `${d.via} ${d.target.slice(P.length + 8)}` }
      })
    }
  }

  return { nodes: [...nodes.values()], errors, unresolved, remoteIncludes: remotes }
}
