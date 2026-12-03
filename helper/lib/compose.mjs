/**
 * Defence in depth for the compose project the helper is asked to start. The files come from
 * the InfraLens builder (which only emits named volumes and ./<service>/ bind mounts), but the
 * helper still refuses anything that would reach outside the run directory or the container
 * sandbox. Input is the normalised output of `docker compose config --format json`, so Docker
 * itself has resolved paths, `extends`, `include` and interpolation.
 */
import { isAbsolute, relative, resolve } from 'node:path'

const inside = (dir, p) => {
  if (typeof p !== 'string' || !isAbsolute(p)) return false
  const rel = relative(dir, resolve(p))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** problems found in a normalised compose config, as readable strings (empty = fine) */
export function checkComposeConfig(cfg, runDir) {
  const problems = []
  const services = cfg?.services ?? {}
  for (const [name, s] of Object.entries(services)) {
    const no = (what) => problems.push(`${name}: ${what} is not allowed in a helper run`)
    if (s.privileged) no('privileged: true')
    if (s.network_mode && !/^(bridge|none|service:.+)$/.test(s.network_mode)) no(`network_mode: ${s.network_mode}`)
    for (const k of ['pid', 'ipc', 'userns_mode', 'uts', 'cgroup']) if (s[k] === 'host' || String(s[k] ?? '').startsWith('container:')) no(`${k}: ${s[k]}`)
    if (s.cap_add?.length) no('cap_add')
    if (s.devices?.length) no('devices')
    if (s.device_cgroup_rules?.length) no('device_cgroup_rules')
    if (s.security_opt?.length) no('security_opt')
    if (s.cgroup_parent) no('cgroup_parent')
    if (s.volumes_from?.length) no('volumes_from')
    for (const v of s.volumes ?? []) {
      if (v.type === 'bind' && !inside(runDir, v.source)) no(`bind mount of ${v.source}`)
      if (v.type === 'npipe') no('npipe mounts')
    }
    if (s.build) {
      const ctx = s.build.context
      if (!inside(runDir, ctx)) no(`build context ${ctx}`)
      for (const c of Object.values(s.build.additional_contexts ?? {})) if (!inside(runDir, c)) no(`additional build context ${c}`)
      if (s.build.privileged) no('build.privileged')
      if (s.build.entitlements?.length) no('build.entitlements')
      if (s.build.network === 'host') no('build.network: host')
    }
    for (const f of s.env_file ?? []) {
      const p = typeof f === 'string' ? f : f?.path
      if (!inside(runDir, p)) no(`env_file ${p}`)
    }
  }
  for (const [name, v] of Object.entries(cfg?.volumes ?? {})) {
    // the local driver with driver_opts (type=none, o=bind, device=/...) mounts host paths
    if ((v?.driver && v.driver !== 'local') || (v?.driver_opts && Object.keys(v.driver_opts).length)) problems.push(`volume ${name}: custom drivers / driver_opts are not allowed`)
    if (v?.external) problems.push(`volume ${name}: external volumes are not allowed`)
  }
  for (const kind of ['secrets', 'configs'])
    for (const [name, v] of Object.entries(cfg?.[kind] ?? {})) {
      if (v?.file && !inside(runDir, v.file)) problems.push(`${kind} ${name}: file ${v.file} is outside the project`)
      if (v?.external) problems.push(`${kind} ${name}: external ${kind} are not allowed`)
    }
  for (const [name, n] of Object.entries(cfg?.networks ?? {})) if (n?.external) problems.push(`network ${name}: external networks are not allowed`)
  return problems
}

/** services that publish host ports */
export const publishingServices = (cfg) => Object.entries(cfg?.services ?? {}).filter(([, s]) => s.ports?.length).map(([n]) => n)

/**
 * Compose override that removes published host ports: k6 reaches the entry service on the
 * project network, so nothing needs to listen on the host (no port clashes, nothing exposed to
 * the LAN). Service names are JSON-quoted, which is valid YAML.
 */
export function noPortsOverride(services) {
  if (!services.length) return 'services: {}\n'
  return `services:\n${services.map((n) => `  ${JSON.stringify(n)}:\n    ports: !reset []\n`).join('')}`
}
