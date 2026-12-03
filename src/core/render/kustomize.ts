/**
 * Kustomize, in the browser: every kustomization (kustomization.yaml / .yml /
 * Kustomization) is built like `kustomize build <dir>` into one manifest stream.
 *
 * Supported: resources (files and other kustomization folders, recursive, cycle-safe),
 * bases (legacy), components, namespace, namePrefix / nameSuffix, commonLabels and
 * labels (incl. selectors / templates), commonAnnotations, images, replicas,
 * configMapGenerator / secretGenerator (literals, envs, files, behavior create /
 * merge / replace, generatorOptions, name hash suffix), patchesStrategicMerge,
 * patches (strategic merge or JSON 6902, with target selectors) and patchesJson6902.
 *
 * Renaming (prefix / suffix / hash) updates these references, like kustomize's
 * nameReference config for the common cases: ConfigMap and Secret refs in pod specs
 * (env valueFrom, envFrom, volumes, projected volumes, imagePullSecrets), Ingress TLS
 * secrets, Service names in Ingress backends and StatefulSet serviceName,
 * ServiceAccount in pod specs and role bindings, Role / ClusterRole in role
 * bindings, PVC claimName in volumes, and HPA scaleTargetRef.
 *
 * Not supported: remote resources (git / http), helmCharts, replacements, vars,
 * openapi, crds, configurations (custom field specs), generator plugins.
 */
import { LineCounter, parseAllDocuments, parseDocument, stringify } from 'yaml'
import type { SourceFile } from '../model/build'
import {
  asList, asObj, b64encode, basename, CLUSTER_SCOPED, dirname, freePath, isObj, joinPath, sha256, str,
  type Obj, type RenderError, type RenderOutput, type RenderedFile,
} from './common'
import { DELETED, jsonPatch, strategicMerge } from './patch'

const KUST_NAME = /^(kustomization\.ya?ml|Kustomization)$/
export const isKustomizationName = (p: string) => KUST_NAME.test(basename(p.replace(/\\/g, '/')))

/** one object in the build, with where it came from and every name it had (patches may use any) */
interface Res {
  obj: Obj
  origin: string
  names: string[]
  /** generated ConfigMap/Secret that gets the content hash suffix at the end */
  hash?: boolean
}

const kindOf = (r: Res) => str(r.obj.kind) ?? ''
const meta = (o: Obj): Obj => (isObj(o.metadata) ? o.metadata : (o.metadata = {}))
const nameOf = (r: Res) => str(asObj(r.obj.metadata).name) ?? ''
const nsOf = (r: Res) => str(asObj(r.obj.metadata).namespace)
const isRemote = (p: string) => /^(https?:|git@|ssh:|git::|github\.com\/|gitlab\.com\/|bitbucket\.org\/)/.test(p) || /\?ref=/.test(p)

// ------------------------------------------------------------------ pod specs and references

const WORKLOADS = new Set(['Deployment', 'ReplicaSet', 'StatefulSet', 'DaemonSet', 'Job', 'ReplicationController'])

/** pod templates (objects with metadata + spec) of a workload */
function podTemplates(o: Obj): Obj[] {
  const kind = str(o.kind)
  const spec = asObj(o.spec)
  if (kind === 'CronJob') {
    const t = asObj(asObj(asObj(spec.jobTemplate).spec).template)
    return isObj(asObj(asObj(spec.jobTemplate).spec).template) ? [t] : []
  }
  if (kind && WORKLOADS.has(kind) && isObj(spec.template)) return [spec.template]
  return []
}

function podSpecs(o: Obj): Obj[] {
  if (str(o.kind) === 'Pod') return isObj(o.spec) ? [o.spec] : []
  return podTemplates(o)
    .map((t) => t.spec)
    .filter(isObj)
}

const containersOf = (spec: Obj): Obj[] =>
  [...asList(spec.containers), ...asList(spec.initContainers), ...asList(spec.ephemeralContainers)].filter(isObj)

/** every place one object names another: [kind referred to, getter/setter] */
type Ref = { kind: string; get: () => unknown; set: (v: string) => void }
const ref = (kind: string, o: Obj, key: string): Ref => ({ kind, get: () => o[key], set: (v) => (o[key] = v) })

function refsIn(o: Obj): Ref[] {
  const out: Ref[] = []
  for (const spec of podSpecs(o)) {
    for (const c of containersOf(spec)) {
      for (const e of asList(c.env).filter(isObj)) {
        const vf = asObj(e.valueFrom)
        if (isObj(vf.configMapKeyRef)) out.push(ref('ConfigMap', vf.configMapKeyRef, 'name'))
        if (isObj(vf.secretKeyRef)) out.push(ref('Secret', vf.secretKeyRef, 'name'))
      }
      for (const e of asList(c.envFrom).filter(isObj)) {
        if (isObj(e.configMapRef)) out.push(ref('ConfigMap', e.configMapRef, 'name'))
        if (isObj(e.secretRef)) out.push(ref('Secret', e.secretRef, 'name'))
      }
    }
    for (const v of asList(spec.volumes).filter(isObj)) {
      if (isObj(v.configMap)) out.push(ref('ConfigMap', v.configMap, 'name'))
      if (isObj(v.secret)) out.push(ref('Secret', v.secret, 'secretName'))
      if (isObj(v.persistentVolumeClaim)) out.push(ref('PersistentVolumeClaim', v.persistentVolumeClaim, 'claimName'))
      for (const s of asList(asObj(v.projected).sources).filter(isObj)) {
        if (isObj(s.configMap)) out.push(ref('ConfigMap', s.configMap, 'name'))
        if (isObj(s.secret)) out.push(ref('Secret', s.secret, 'name'))
      }
    }
    for (const s of asList(spec.imagePullSecrets).filter(isObj)) out.push(ref('Secret', s, 'name'))
    if (typeof spec.serviceAccountName === 'string') out.push(ref('ServiceAccount', spec, 'serviceAccountName'))
    if (typeof spec.serviceAccount === 'string') out.push(ref('ServiceAccount', spec, 'serviceAccount'))
  }
  const kind = str(o.kind)
  const spec = asObj(o.spec)
  if (kind === 'Ingress') {
    const backend = (b: unknown) => {
      const be = asObj(b)
      if (isObj(be.service)) out.push(ref('Service', be.service, 'name'))
      if (typeof be.serviceName === 'string') out.push(ref('Service', be, 'serviceName'))
    }
    backend(spec.defaultBackend)
    backend(spec.backend)
    for (const r of asList(spec.rules).filter(isObj)) for (const p of asList(asObj(r.http).paths).filter(isObj)) backend(p.backend)
    for (const t of asList(spec.tls).filter(isObj)) if (typeof t.secretName === 'string') out.push(ref('Secret', t, 'secretName'))
  }
  if (kind === 'StatefulSet' && typeof spec.serviceName === 'string') out.push(ref('Service', spec, 'serviceName'))
  if (kind === 'HorizontalPodAutoscaler' && isObj(spec.scaleTargetRef)) {
    const t = spec.scaleTargetRef
    out.push(ref(str(t.kind) ?? 'Deployment', t, 'name'))
  }
  if (kind === 'RoleBinding' || kind === 'ClusterRoleBinding') {
    const rr = asObj(o.roleRef)
    if (isObj(o.roleRef)) out.push(ref(str(rr.kind) ?? 'Role', o.roleRef, 'name'))
    for (const s of asList(o.subjects).filter(isObj)) if (s.kind === 'ServiceAccount') out.push(ref('ServiceAccount', s, 'name'))
  }
  return out
}

/** rename references to `kind` `from` → `to` in every object of the build */
function renameRefs(all: Res[], renames: Map<string, string>) {
  if (!renames.size) return
  for (const r of all)
    for (const x of refsIn(r.obj)) {
      const v = x.get()
      if (typeof v !== 'string') continue
      const to = renames.get(`${x.kind}/${v}`)
      if (to !== undefined) x.set(to)
    }
}

// ------------------------------------------------------------------ selectors (patch targets)

const anchored = (pattern: string, value: string) => {
  try {
    return new RegExp(`^(?:${pattern})$`).test(value)
  } catch {
    return pattern === value
  }
}

/** `app=web,tier!=db,team` against labels */
function labelSelectorMatches(sel: string, labels: Obj): boolean {
  return sel
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .every((term) => {
      let m = /^([^!=\s]+)\s*!=\s*(.*)$/.exec(term)
      if (m) return String(labels[m[1]] ?? '') !== m[2]
      m = /^([^!=\s]+)\s*==?\s*(.*)$/.exec(term)
      if (m) return m[1] in labels && String(labels[m[1]]) === m[2]
      m = /^!\s*(\S+)$/.exec(term)
      if (m) return !(m[1] in labels)
      return term in labels
    })
}

function targetMatches(r: Res, target: Obj): boolean {
  const apiVersion = str(r.obj.apiVersion) ?? ''
  const [group, version] = apiVersion.includes('/') ? apiVersion.split('/') : ['', apiVersion]
  const t = (k: string) => str(target[k])
  if (t('kind') && !anchored(t('kind')!, kindOf(r))) return false
  if (t('name') && !r.names.some((n) => anchored(t('name')!, n))) return false
  if (t('namespace') && !anchored(t('namespace')!, nsOf(r) ?? 'default')) return false
  if (t('group') !== undefined && target.group !== '' && !anchored(t('group')!, group)) return false
  if (t('version') && !anchored(t('version')!, version)) return false
  if (t('labelSelector') && !labelSelectorMatches(t('labelSelector')!, asObj(asObj(r.obj.metadata).labels))) return false
  if (t('annotationSelector') && !labelSelectorMatches(t('annotationSelector')!, asObj(asObj(r.obj.metadata).annotations))) return false
  return true
}

// ------------------------------------------------------------------ the builder

interface Ctx {
  files: Map<string, string>
  /** folder → its kustomization file */
  kusts: Map<string, string>
  errors: RenderError[]
  /** every uploaded file read while building (inputs) */
  read: Set<string>
}

const yamlErr = (doc: { errors: { message: string; linePos?: { line: number }[] }[] }) => doc.errors[0]

/** documents of a manifest file (`kind: List` unwrapped), as plain objects */
function readManifests(ctx: Ctx, path: string): Obj[] {
  const text = ctx.files.get(path) ?? ''
  ctx.read.add(path)
  const lc = new LineCounter()
  const out: Obj[] = []
  for (const doc of parseAllDocuments(text, { lineCounter: lc, uniqueKeys: false })) {
    const e = yamlErr(doc)
    if (e) {
      ctx.errors.push({ file: path, line: e.linePos?.[0]?.line ?? 1, message: e.message.split('\n')[0] })
      continue
    }
    const js = doc.toJS({ maxAliasCount: 1000 }) as unknown
    if (js === null || js === undefined) continue
    if (!isObj(js)) {
      ctx.errors.push({ file: path, line: 1, message: 'A document here is not a Kubernetes object: skipped.' })
      continue
    }
    if (js.kind === 'List') out.push(...asList(js.items).filter(isObj))
    else out.push(js)
  }
  return out
}

/** YAML text of a patch: a file next to the kustomization or inline */
function patchText(ctx: Ctx, dir: string, kfile: string, entry: { path?: unknown; patch?: unknown }): { text: string; file: string } | undefined {
  if (typeof entry.patch === 'string') return { text: entry.patch, file: kfile }
  if (typeof entry.path === 'string') {
    const p = joinPath(dir, entry.path)
    if (!ctx.files.has(p)) {
      ctx.errors.push({ file: kfile, line: 1, message: `Patch file "${entry.path}" was not found in the upload: skipped.` })
      return undefined
    }
    ctx.read.add(p)
    return { text: ctx.files.get(p)!, file: p }
  }
  return undefined
}

function parseYamlDocs(text: string): { docs: unknown[]; error?: string } {
  const docs: unknown[] = []
  for (const d of parseAllDocuments(text, { uniqueKeys: false })) {
    if (d.errors.length) return { docs, error: d.errors[0].message.split('\n')[0] }
    const js = d.toJS({ maxAliasCount: 1000 }) as unknown
    if (js !== null && js !== undefined) docs.push(js)
  }
  return { docs }
}

/** `key=value` (value may be quoted) */
function splitPair(s: string): [string, string] | undefined {
  const i = s.indexOf('=')
  if (i <= 0) return undefined
  let v = s.slice(i + 1)
  if (/^(["']).*\1$/s.test(v)) v = v.slice(1, -1)
  return [s.slice(0, i).trim(), v]
}

function parseEnvFile(text: string): [string, string][] {
  const out: [string, string][] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const p = splitPair(line)
    if (p) out.push(p)
  }
  return out
}

function generate(ctx: Ctx, dir: string, kfile: string, gen: Obj, kind: 'ConfigMap' | 'Secret', options: Obj): { res: Res; behavior: string } | undefined {
  const name = str(gen.name)
  if (!name) {
    ctx.errors.push({ file: kfile, line: 1, message: `${kind} generator without a name: skipped.` })
    return undefined
  }
  const data: Record<string, string> = {}
  for (const l of asList(gen.literals)) {
    const p = typeof l === 'string' ? splitPair(l) : undefined
    if (p) data[p[0]] = p[1]
    else ctx.errors.push({ file: kfile, line: 1, message: `${kind} generator "${name}": literal ${JSON.stringify(l)} is not key=value.` })
  }
  const envs = [...asList(gen.envs), ...(typeof gen.env === 'string' ? [gen.env] : [])]
  for (const e of envs) {
    if (typeof e !== 'string') continue
    const p = joinPath(dir, e)
    if (!ctx.files.has(p)) {
      ctx.errors.push({ file: kfile, line: 1, message: `${kind} generator "${name}": env file "${e}" was not found in the upload (only YAML, .env/.properties and a few other files are read).` })
      continue
    }
    ctx.read.add(p)
    for (const [k, v] of parseEnvFile(ctx.files.get(p)!)) data[k] = v
  }
  for (const f of asList(gen.files)) {
    if (typeof f !== 'string') continue
    const pair = splitPair(f)
    const [key, rel] = pair ?? [basename(f), f]
    const p = joinPath(dir, rel)
    if (!ctx.files.has(p)) {
      ctx.errors.push({ file: kfile, line: 1, message: `${kind} generator "${name}": file "${rel}" was not found in the upload; the key "${key}" is empty here.` })
      data[key] = ''
      continue
    }
    ctx.read.add(p)
    data[key] = ctx.files.get(p)!
  }
  const opts = { ...options, ...asObj(gen.options) }
  const md: Obj = { name }
  if (str(gen.namespace)) md.namespace = str(gen.namespace)
  if (isObj(opts.labels) && Object.keys(opts.labels).length) md.labels = { ...opts.labels }
  if (isObj(opts.annotations) && Object.keys(opts.annotations).length) md.annotations = { ...opts.annotations }
  const obj: Obj = { apiVersion: 'v1', kind, metadata: md }
  if (kind === 'Secret') obj.type = str(gen.type) ?? 'Opaque'
  obj.data = kind === 'Secret' ? Object.fromEntries(Object.entries(data).map(([k, v]) => [k, b64encode(v)])) : data
  if (opts.immutable === true) obj.immutable = true
  return { res: { obj, origin: kfile, names: [name], hash: opts.disableNameSuffixHash !== true }, behavior: str(gen.behavior) ?? 'create' }
}

/** kustomize's name hash: sha256 of the JSON encoding, first 10 hex chars with look-alike letters swapped */
function nameHash(o: Obj): string {
  const sortKeys = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sortKeys) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v
  const m: Obj = { kind: o.kind, name: str(asObj(o.metadata).name) ?? '', data: o.data ?? {} }
  if (o.kind === 'Secret') m.type = o.type ?? ''
  if (isObj(o.binaryData) && Object.keys(o.binaryData).length) m.binaryData = o.binaryData
  const hex = sha256(JSON.stringify(sortKeys(m)))
  return hex
    .slice(0, 10)
    .replace(/[013ae]/g, (c) => ({ '0': 'g', '1': 'h', '3': 'k', a: 'm', e: 't' })[c] ?? c)
}

function addLabels(r: Res, labels: Obj, selectors: boolean, templates: boolean) {
  const o = r.obj
  meta(o).labels = { ...asObj(meta(o).labels), ...labels }
  const kind = kindOf(r)
  const spec = isObj(o.spec) ? o.spec : undefined
  if (templates || selectors) {
    for (const t of podTemplates(o)) meta(t).labels = { ...asObj(meta(t).labels), ...labels }
    if (kind === 'CronJob' && spec && isObj(spec.jobTemplate)) meta(spec.jobTemplate).labels = { ...asObj(meta(spec.jobTemplate).labels), ...labels }
  }
  if (!selectors || !spec) return
  if (['Deployment', 'ReplicaSet', 'StatefulSet', 'DaemonSet'].includes(kind)) {
    const sel = isObj(spec.selector) ? spec.selector : (spec.selector = {})
    sel.matchLabels = { ...asObj(sel.matchLabels), ...labels }
  } else if (kind === 'Service' || kind === 'ReplicationController') {
    spec.selector = { ...asObj(spec.selector), ...labels }
  } else if (kind === 'Job' && isObj(spec.selector) && isObj(spec.selector.matchLabels)) {
    spec.selector.matchLabels = { ...spec.selector.matchLabels, ...labels }
  } else if (kind === 'PodDisruptionBudget' && isObj(spec.selector)) {
    spec.selector.matchLabels = { ...asObj(spec.selector.matchLabels), ...labels }
  } else if (kind === 'NetworkPolicy') {
    if (isObj(spec.podSelector)) spec.podSelector.matchLabels = { ...asObj(spec.podSelector.matchLabels), ...labels }
    for (const rule of [...asList(spec.ingress), ...asList(spec.egress)].filter(isObj))
      for (const peer of [...asList(rule.from), ...asList(rule.to)].filter(isObj))
        if (isObj(peer.podSelector)) peer.podSelector.matchLabels = { ...asObj(peer.podSelector.matchLabels), ...labels }
  }
}

function addAnnotations(r: Res, ann: Obj) {
  meta(r.obj).annotations = { ...asObj(meta(r.obj).annotations), ...ann }
  for (const t of podTemplates(r.obj)) meta(t).annotations = { ...asObj(meta(t).annotations), ...ann }
}

/** `repo/name:tag@digest` → parts */
function splitImage(image: string): { name: string; tag?: string; digest?: string } {
  let rest = image
  let digest: string | undefined
  const at = rest.indexOf('@')
  if (at >= 0) {
    digest = rest.slice(at + 1)
    rest = rest.slice(0, at)
  }
  const colon = rest.lastIndexOf(':')
  if (colon > rest.lastIndexOf('/')) return { name: rest.slice(0, colon), tag: rest.slice(colon + 1), digest }
  return { name: rest, digest }
}

function setImages(r: Res, images: Obj[]) {
  const visit = (list: unknown) => {
    for (const c of asList(list).filter(isObj)) {
      if (typeof c.image !== 'string') continue
      const cur = splitImage(c.image)
      const rule = images.find((i) => str(i.name) === cur.name)
      if (!rule) continue
      const name = str(rule.newName) ?? cur.name
      const digest = str(rule.digest)
      const tag = str(rule.newTag)
      c.image = digest ? `${name}@${digest}` : tag ? `${name}:${tag}` : `${name}${cur.tag ? `:${cur.tag}` : ''}${cur.digest ? `@${cur.digest}` : ''}`
    }
  }
  for (const spec of podSpecs(r.obj)) {
    visit(spec.containers)
    visit(spec.initContainers)
    visit(spec.ephemeralContainers)
  }
}

/** build the kustomization in `dir` (and, for a component, on top of `input`) */
function build(ctx: Ctx, dir: string, stack: string[], input: Res[] = []): { res: Res[] } {
  const kfile = ctx.kusts.get(dir)!
  ctx.read.add(kfile)
  if (stack.includes(dir)) {
    ctx.errors.push({ file: kfile, line: 1, message: `Kustomization cycle: ${[...stack, dir].map((d) => d || '.').join(' → ')}. Skipped the repeated folder.` })
    return { res: input }
  }
  const here = [...stack, dir]
  const doc = parseDocument(ctx.files.get(kfile) ?? '', { uniqueKeys: false })
  if (doc.errors.length) {
    const e = doc.errors[0]
    ctx.errors.push({ file: kfile, line: e.linePos?.[0]?.line ?? 1, message: e.message.split('\n')[0] })
    return { res: input }
  }
  const k = asObj(doc.toJS({ maxAliasCount: 1000 }))
  const lineOf = (key: string) => {
    const items = (doc.contents as { items?: { key?: { value?: unknown; range?: [number, number, number] } }[] } | null)?.items ?? []
    const at = items.find((i) => i.key?.value === key)?.key?.range?.[0]
    return at === undefined ? 1 : (ctx.files.get(kfile) ?? '').slice(0, at).split('\n').length
  }
  const err = (key: string, message: string) => ctx.errors.push({ file: kfile, line: lineOf(key), message })
  let res: Res[] = [...input]

  // ---- resources (+ legacy bases)
  for (const key of ['resources', 'bases'] as const) {
    for (const entry of asList(k[key])) {
      if (typeof entry !== 'string') continue
      if (isRemote(entry)) {
        err(key, `Remote resource "${entry}" isn't fetched (nothing leaves the browser): skipped.`)
        continue
      }
      const p = joinPath(dir, entry)
      if (ctx.kusts.has(p)) res.push(...build(ctx, p, here).res)
      else if (ctx.files.has(p)) for (const obj of readManifests(ctx, p)) res.push({ obj, origin: p, names: [str(asObj(obj.metadata).name) ?? ''] })
      else if ([...ctx.files.keys()].some((f) => f.startsWith(`${p}/`))) err(key, `"${entry}" is a folder without a kustomization.yaml: skipped.`)
      else err(key, `"${entry}" was not found in the upload: skipped.`)
    }
  }

  // ---- components: built on top of what we have so far
  for (const entry of asList(k.components)) {
    if (typeof entry !== 'string') continue
    const p = joinPath(dir, entry)
    if (isRemote(entry)) err('components', `Remote component "${entry}" isn't fetched: skipped.`)
    else if (ctx.kusts.has(p)) res = build(ctx, p, here, res).res
    else err('components', `Component "${entry}" was not found (needs a kustomization.yaml with kind: Component): skipped.`)
  }

  // ---- generators
  const genOpts = asObj(k.generatorOptions)
  for (const [key, kind] of [['configMapGenerator', 'ConfigMap'], ['secretGenerator', 'Secret']] as const) {
    for (const g of asList(k[key]).filter(isObj)) {
      const made = generate(ctx, dir, kfile, g, kind, genOpts)
      if (!made) continue
      const { res: gen, behavior } = made
      const genNs = nsOf(gen)
      const at = res.findIndex((r) => kindOf(r) === kind && r.names.includes(nameOf(gen)) && (!genNs || (nsOf(r) ?? 'default') === genNs))
      if (behavior === 'merge' || behavior === 'replace') {
        if (at < 0) {
          err(key, `${kind} "${nameOf(gen)}" has behavior: ${behavior}, but no ${kind} with that name comes from the resources: created instead.`)
          res.push(gen)
          continue
        }
        const old = res[at]
        if (behavior === 'merge') {
          old.obj.data = { ...asObj(old.obj.data), ...asObj(gen.obj.data) }
          const md = asObj(gen.obj.metadata)
          if (isObj(md.labels)) meta(old.obj).labels = { ...asObj(meta(old.obj).labels), ...md.labels }
          if (isObj(md.annotations)) meta(old.obj).annotations = { ...asObj(meta(old.obj).annotations), ...md.annotations }
        } else {
          meta(gen.obj).name = nameOf(old)
          if (nsOf(old)) meta(gen.obj).namespace = nsOf(old)
          res[at] = { ...gen, names: old.names, hash: old.hash }
        }
        continue
      }
      if (at >= 0) err(key, `${kind} "${nameOf(gen)}" already exists (use behavior: merge or replace to change it): the generated one wins.`)
      if (at >= 0) res[at] = gen
      else res.push(gen)
    }
  }

  // ---- strategic merge patches (with their own kind/name) and `patches` (SMP or JSON 6902, with a target)
  const smpOne = (patch: unknown, file: string, target?: Obj) => {
    if (!isObj(patch)) {
      ctx.errors.push({ file, line: 1, message: 'A strategic merge patch must be a map: skipped.' })
      return
    }
    const pm = asObj(patch.metadata)
    const sel: Obj = target ?? { kind: patch.kind, name: pm.name, ...(pm.namespace ? { namespace: pm.namespace } : {}) }
    if (!target && (!str(sel.kind) || !str(sel.name))) {
      ctx.errors.push({ file, line: 1, message: 'A strategic merge patch needs kind and metadata.name (or a target): skipped.' })
      return
    }
    // plain names, not patterns, when the patch names its own target
    const matches = res.filter((r) => (target ? targetMatches(r, target) : kindOf(r) === sel.kind && r.names.includes(String(sel.name)) && (!sel.namespace || (nsOf(r) ?? 'default') === sel.namespace)))
    if (!matches.length) {
      ctx.errors.push({ file, line: 1, message: `Patch target ${str(sel.kind) ?? '*'} "${str(sel.name) ?? '*'}" was not found in the resources: patch skipped.` })
      return
    }
    for (const r of matches) {
      // a targeted patch keeps the target's own identity (kustomize copies name/kind from the target)
      const p = target ? { ...patch, kind: r.obj.kind, metadata: { ...pm, name: nameOf(r), ...(nsOf(r) ? { namespace: nsOf(r) } : {}) } } : patch
      const merged = strategicMerge(r.obj, p)
      if (merged === DELETED) res = res.filter((x) => x !== r)
      else r.obj = merged as Obj
    }
  }
  const json6902 = (ops: unknown, file: string, target: Obj) => {
    const matches = res.filter((r) => targetMatches(r, target))
    if (!matches.length) {
      ctx.errors.push({ file, line: 1, message: `JSON patch target ${str(target.kind) ?? '*'} "${str(target.name) ?? '*'}" was not found in the resources: patch skipped.` })
      return
    }
    for (const r of matches) {
      try {
        r.obj = asObj(jsonPatch(r.obj, ops))
      } catch (e) {
        ctx.errors.push({ file, line: 1, message: `JSON patch on ${kindOf(r)} "${nameOf(r)}": ${(e as Error).message}` })
      }
    }
  }
  const applyPatchText = (text: string, file: string, target: Obj | undefined, forceJson: boolean) => {
    // JSON 6902 patches may be written as JSON or YAML; both parse as YAML
    const { docs, error } = parseYamlDocs(text)
    if (error) {
      ctx.errors.push({ file, line: 1, message: `Patch could not be read: ${error}` })
      return
    }
    for (const d of docs) {
      if (Array.isArray(d) || forceJson) {
        if (!target) ctx.errors.push({ file, line: 1, message: 'A JSON patch needs a target (kind, name): skipped.' })
        else json6902(d, file, target)
      } else smpOne(d, file, target)
    }
  }

  for (const p of asList(k.patchesStrategicMerge)) {
    if (typeof p !== 'string') continue
    // an entry is a file path unless it is inline YAML
    if (/\n/.test(p) || /^\s*(apiVersion|kind|metadata)\s*:/.test(p)) applyPatchText(p, kfile, undefined, false)
    else {
      const t = patchText(ctx, dir, kfile, { path: p })
      if (t) applyPatchText(t.text, t.file, undefined, false)
    }
  }
  for (const p of asList(k.patches)) {
    if (!isObj(p)) continue
    const t = patchText(ctx, dir, kfile, p)
    if (t) applyPatchText(t.text, t.file, isObj(p.target) ? p.target : undefined, false)
  }

  // ---- namespace, prefix / suffix (with reference updates), labels, annotations
  const ns = str(k.namespace)
  if (ns) {
    const sas = new Set(res.filter((r) => kindOf(r) === 'ServiceAccount').map(nameOf))
    for (const r of res) {
      if (!CLUSTER_SCOPED.has(kindOf(r))) meta(r.obj).namespace = ns
      if (kindOf(r) === 'RoleBinding' || kindOf(r) === 'ClusterRoleBinding')
        for (const s of asList(r.obj.subjects).filter(isObj)) if (s.kind === 'ServiceAccount' && sas.has(String(s.name))) s.namespace = ns
    }
  }
  const prefix = str(k.namePrefix) ?? ''
  const suffix = str(k.nameSuffix) ?? ''
  if (prefix || suffix) {
    const renames = new Map<string, string>()
    for (const r of res) {
      // kustomize leaves Namespaces and CRDs alone (their names are API identities)
      if (kindOf(r) === 'Namespace' || kindOf(r) === 'CustomResourceDefinition') continue
      const old = nameOf(r)
      const next = `${prefix}${old}${suffix}`
      meta(r.obj).name = next
      r.names.push(next)
      renames.set(`${kindOf(r)}/${old}`, next)
    }
    renameRefs(res, renames)
  }
  if (isObj(k.commonLabels) && Object.keys(k.commonLabels).length) for (const r of res) addLabels(r, k.commonLabels, true, true)
  for (const l of asList(k.labels).filter(isObj)) {
    if (!isObj(l.pairs)) continue
    for (const r of res) addLabels(r, l.pairs, l.includeSelectors === true, l.includeTemplates === true)
  }
  if (isObj(k.commonAnnotations) && Object.keys(k.commonAnnotations).length) for (const r of res) addAnnotations(r, k.commonAnnotations)

  // ---- legacy JSON 6902 patches (after prefix, like kustomize; targets match any earlier name)
  for (const p of asList(k.patchesJson6902)) {
    if (!isObj(p)) continue
    if (!isObj(p.target)) {
      err('patchesJson6902', 'patchesJson6902 entry without a target: skipped.')
      continue
    }
    const t = patchText(ctx, dir, kfile, p)
    if (t) applyPatchText(t.text, t.file, p.target, true)
  }

  // ---- replicas, images
  for (const rep of asList(k.replicas).filter(isObj)) {
    const name = str(rep.name)
    const count = Number(rep.count)
    if (!name || !Number.isFinite(count)) continue
    const hits = res.filter((r) => ['Deployment', 'ReplicaSet', 'StatefulSet', 'ReplicationController'].includes(kindOf(r)) && r.names.includes(name))
    if (!hits.length) err('replicas', `replicas: no Deployment / StatefulSet named "${name}".`)
    for (const r of hits) (isObj(r.obj.spec) ? r.obj.spec : (r.obj.spec = {})).replicas = count
  }
  const images = asList(k.images).filter(isObj)
  if (images.length) for (const r of res) setImages(r, images)

  for (const unsupported of ['helmCharts', 'replacements', 'vars', 'crds', 'configurations', 'generators', 'transformers', 'validators', 'openapi'])
    if (k[unsupported] !== undefined) err(unsupported, `"${unsupported}" isn't supported in the browser yet: ignored.`)

  return { res }
}

// keys printed first, in this order (the rest keep their order), so transformed objects read naturally
const KEY_ORDER = ['apiVersion', 'kind', 'metadata', 'name', 'namespace', 'labels', 'annotations', 'type', 'replicas', 'serviceName', 'selector', 'template']
function tidy(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(tidy)
  if (!isObj(v)) return v
  const keys = Object.keys(v)
  const first = KEY_ORDER.filter((k) => keys.includes(k))
  // user data (ConfigMap / Secret values) keeps its own order
  return Object.fromEntries([...first, ...keys.filter((k) => !first.includes(k))].map((k) => [k, /^(data|stringData|binaryData)$/.test(k) ? v[k] : tidy(v[k])]))
}

/** finish a root build: hash suffixes on generated ConfigMaps / Secrets (references follow) */
function finish(res: Res[]): Res[] {
  const renames = new Map<string, string>()
  for (const r of res) {
    if (!r.hash) continue
    const old = nameOf(r)
    const next = `${old}-${nameHash(r.obj)}`
    meta(r.obj).name = next
    r.names.push(next)
    renames.set(`${kindOf(r)}/${old}`, next)
  }
  renameRefs(res, renames)
  return res
}

/** folders a kustomization points at (resources, bases, components) */
function children(ctx: Ctx, dir: string): string[] {
  const kfile = ctx.kusts.get(dir)!
  let k: Obj
  try {
    k = asObj(parseDocument(ctx.files.get(kfile) ?? '', { uniqueKeys: false }).toJS())
  } catch {
    return []
  }
  return [...asList(k.resources), ...asList(k.bases), ...asList(k.components)]
    .filter((e): e is string => typeof e === 'string' && !isRemote(e))
    .map((e) => joinPath(dir, e))
    .filter((p) => ctx.kusts.has(p) && p !== dir)
}

export interface KustomizeOutput extends RenderOutput {
  /** every kustomization folder that is a root (not used by another kustomization) */
  roots: string[]
}

/**
 * Render every root kustomization. When several roots share files (overlays of one
 * base), they are alternatives: only the chosen one (default: the first) is rendered
 * and the others become `rootCandidates`. Every file any kustomization reads is
 * `consumed`, so bases and patches don't also show up as manifests of their own.
 */
export function renderKustomize(files: SourceFile[], chosenRoot?: string, taken = new Set(files.map((f) => f.path))): KustomizeOutput {
  const fileMap = new Map(files.map((f) => [f.path.replace(/\\/g, '/'), f.content]))
  const kusts = new Map<string, string>()
  const errors: RenderError[] = []
  for (const p of [...fileMap.keys()].sort()) {
    if (!isKustomizationName(p)) continue
    const d = dirname(p)
    if (kusts.has(d)) errors.push({ file: p, line: 1, message: `Found more than one kustomization file in "${d || '.'}"; using ${basename(kusts.get(d)!)}.` })
    else kusts.set(d, p)
  }
  if (!kusts.size) return { files: [], consumed: new Set(), errors, roots: [] }

  const probe: Ctx = { files: fileMap, kusts, errors: [], read: new Set() }
  const used = new Set<string>()
  for (const d of kusts.keys()) for (const c of children(probe, d)) used.add(c)
  const roots = [...kusts.keys()].filter((d) => !used.has(d)).sort((a, b) => a.localeCompare(b))
  // components are never roots on their own
  const isComponent = (d: string) => /^\s*kind\s*:\s*Component\b/m.test(fileMap.get(kusts.get(d)!) ?? '')

  const consumed = new Set<string>()
  const builds = new Map<string, { res: Res[]; errors: RenderError[]; read: Set<string> }>()
  for (const d of [...kusts.keys()]) {
    if (!roots.includes(d) || isComponent(d)) continue
    const ctx: Ctx = { files: fileMap, kusts, errors: [], read: new Set() }
    let res: Res[] = []
    try {
      res = finish(build(ctx, d, []).res)
    } catch (e) {
      ctx.errors.push({ file: kusts.get(d)!, line: 1, message: `Could not build this kustomization: ${(e as Error).message}` })
    }
    builds.set(d, { res, errors: ctx.errors, read: ctx.read })
  }
  // a kustomization nobody builds (only a component, or unreachable through a cycle) is still an input
  for (const p of kusts.values()) consumed.add(p)
  for (const b of builds.values()) for (const p of b.read) consumed.add(p)

  // overlays of one base share files: they are alternatives, pick one
  const buildRoots = [...builds.keys()]
  // two roots that read a common file (usually the base) are overlays of the same app
  const overlaps = (a: string, b: string) => {
    const ra = builds.get(a)!.read
    for (const p of builds.get(b)!.read) if (ra.has(p)) return true
    return false
  }
  const alternatives = buildRoots.filter((a) => buildRoots.some((b) => b !== a && overlaps(a, b)))
  const groups: string[][] = []
  for (const a of alternatives) {
    const g = groups.find((x) => x.some((b) => overlaps(a, b)))
    if (g) g.push(a)
    else groups.push([a])
  }
  const chosen = new Set(buildRoots.filter((r) => !alternatives.includes(r)))
  let rootDir: string | undefined
  for (const g of groups) {
    const pick = chosenRoot !== undefined && g.includes(chosenRoot) ? chosenRoot : g[0]
    chosen.add(pick)
    if (rootDir === undefined || pick === chosenRoot) rootDir = pick
  }

  const out: RenderedFile[] = []
  for (const d of buildRoots) {
    if (!chosen.has(d)) continue
    const b = builds.get(d)!
    errors.push(...b.errors)
    if (!b.res.length) continue
    const text = b.res.map((r) => `# Source: ${r.origin}\n${stringify(tidy(r.obj), { lineWidth: 0 })}`).join('---\n')
    const kfile = kusts.get(d)!
    out.push({
      path: freePath(`${d ? `${d}/` : ''}rendered/kustomize-build.yaml`, taken),
      content: text,
      tool: 'kustomize',
      from: kfile,
      note: `Built by InfraLens from ${kfile} (like \`kustomize build ${d || '.'}\`). Each object is preceded by the file it came from.`,
    })
  }
  return {
    files: out,
    consumed,
    errors,
    roots,
    rootDir: alternatives.length ? rootDir : undefined,
    rootCandidates: alternatives.length ? [...alternatives].sort((a, b) => a.localeCompare(b)) : undefined,
  }
}
