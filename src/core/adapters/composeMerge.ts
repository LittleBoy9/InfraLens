/**
 * Pure helpers for Compose multi-file features: path handling for `include:` /
 * `extends.file`, and the Compose merge rules `extends` uses to combine a base
 * service with the service that extends it.
 */

export const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')

/** join and normalise upload-relative paths (`a/./b/../c` → `a/c`) */
export function joinPath(...parts: string[]) {
  const out: string[] = []
  for (const part of parts.join('/').split('/')) {
    if (!part || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return out.join('/')
}

/** path of `to` relative to the directory `from` (both upload-relative) */
export function relPath(from: string, to: string) {
  const a = from.split('/').filter(Boolean)
  const b = to.split('/').filter(Boolean)
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  return [...a.slice(i).map(() => '..'), ...b.slice(i)].join('/') || '.'
}

/** list-valued settings written wrong (a scalar, a map, null entries) must not crash the build */
export const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v.filter((x) => x !== null && x !== undefined) : v === null || v === undefined ? [] : typeof v === 'object' ? [] : [v])

export const asMap = <T>(v: unknown): Record<string, T> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, T>) : {})

type Svc = Record<string, unknown>

const isLocalPath = (p: string) => !/^([a-z][\w+.-]*:\/\/|git@|\/|~|\$)/i.test(p)

/** move a relative path written next to `fromDir` so it means the same thing from `toDir` */
function rebase(p: string, fromDir: string, toDir: string) {
  if (!isLocalPath(p)) return p
  const r = relPath(toDir, joinPath(fromDir, p))
  return r === '.' || r.startsWith('../') ? r : `./${r}`
}

/**
 * Relative paths in a base service from another file are relative to *that*
 * file: rewrite build context, env_file and bind-mount sources for `toDir`.
 */
export function rebaseService(svc: Svc, fromDir: string, toDir: string): Svc {
  if (fromDir === toDir) return svc
  const out: Svc = { ...svc }
  if (typeof svc.build === 'string') out.build = rebase(svc.build, fromDir, toDir)
  else if (svc.build && typeof svc.build === 'object') {
    const b = svc.build as { context?: unknown }
    out.build = { ...b, context: rebase(typeof b.context === 'string' ? b.context : '.', fromDir, toDir) }
  }
  if (svc.env_file !== undefined)
    out.env_file = asArray(svc.env_file).map((e) => (typeof e === 'string' ? rebase(e, fromDir, toDir) : e && typeof e === 'object' && typeof (e as { path?: unknown }).path === 'string' ? { ...e, path: rebase((e as { path: string }).path, fromDir, toDir) } : e))
  if (svc.volumes !== undefined)
    out.volumes = asArray(svc.volumes).map((v) => {
      if (typeof v === 'string') {
        const [src, ...rest] = v.split(':')
        return rest.length && src.startsWith('.') ? [rebase(src, fromDir, toDir), ...rest].join(':') : v
      }
      const m = asMap<unknown>(v)
      return typeof m.source === 'string' && m.source.startsWith('.') ? { ...m, source: rebase(m.source, fromDir, toDir) } : v
    })
  return out
}

/** `KEY=value` lists and maps → map (environment, labels …) */
const toKV = (v: unknown): Svc =>
  Array.isArray(v)
    ? Object.fromEntries(
        asArray(v).map((e) => {
          const s = String(e)
          const i = s.indexOf('=')
          return i < 0 ? [s, null] : [s.slice(0, i), s.slice(i + 1)]
        }),
      )
    : asMap(v)

/** `[a, b]` short syntax → `{ a: null, b: null }` (depends_on, networks) */
const toNamed = (v: unknown): Svc => (Array.isArray(v) ? Object.fromEntries(asArray(v).map((x) => [String(x), null])) : asMap(v))

const toBuild = (v: unknown): Svc => (typeof v === 'string' ? { context: v } : asMap(v))

const volumeTarget = (v: unknown) => {
  if (typeof v === 'string') {
    const parts = v.split(':')
    return parts.length > 1 ? parts[1] : parts[0]
  }
  const t = asMap<unknown>(v).target
  return typeof t === 'string' ? t : JSON.stringify(v)
}

/** key-wise maps (`KEY=value` lists accepted) */
const KV_KEYS = new Set(['environment', 'labels', 'annotations', 'sysctls'])
/** short syntax is a list of names */
const NAMED_KEYS = new Set(['depends_on', 'networks'])
/** maps merged key by key */
const MAP_KEYS = new Set(['healthcheck', 'logging', 'deploy', 'ulimits', 'storage_opt', 'blkio_config', 'develop'])
/** sequences: base entries then the extending service's, duplicates dropped */
const LIST_KEYS = new Set(['ports', 'expose', 'dns', 'dns_search', 'dns_opt', 'cap_add', 'cap_drop', 'env_file', 'external_links', 'links', 'secrets', 'configs', 'security_opt', 'tmpfs', 'devices', 'device_cgroup_rules', 'group_add', 'extra_hosts'])

/**
 * Compose merge rules for `extends`: maps merge key by key (environment,
 * labels, depends_on, networks, healthcheck …), sequences append without
 * duplicates (ports, expose …), volumes merge by container path, everything
 * else (image, build context, command, entrypoint …) is overridden by the
 * extending service.
 */
export function mergeService(base: Svc, local: Svc): Svc {
  const out: Svc = { ...base }
  delete out.extends
  for (const [k, v] of Object.entries(local)) {
    const b = base[k]
    if (v === null || v === undefined) {
      if (b === undefined) out[k] = v
      continue
    }
    if (b === null || b === undefined) out[k] = v
    else if (KV_KEYS.has(k)) out[k] = { ...toKV(b), ...toKV(v) }
    else if (NAMED_KEYS.has(k)) out[k] = { ...toNamed(b), ...toNamed(v) }
    else if (k === 'build') out[k] = { ...toBuild(b), ...toBuild(v) }
    else if (MAP_KEYS.has(k) && typeof b === 'object' && typeof v === 'object') out[k] = { ...asMap(b), ...asMap(v) }
    else if (LIST_KEYS.has(k)) {
      const seen = new Set<string>()
      out[k] = [...asArray(b), ...asArray(v)].filter((x) => {
        const id = JSON.stringify(x)
        return seen.has(id) ? false : (seen.add(id), true)
      })
    } else if (k === 'volumes') {
      const byTarget = new Map<string, unknown>()
      for (const x of [...asArray(b), ...asArray(v)]) byTarget.set(volumeTarget(x), x)
      out[k] = [...byTarget.values()]
    } else out[k] = v
  }
  return out
}
