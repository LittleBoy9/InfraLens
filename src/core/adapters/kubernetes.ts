/**
 * Kubernetes manifests adapter (any YAML with apiVersion + kind; multi-document
 * files and `kind: List` are supported).
 *
 * Ids: `k8s.<namespace>.<Kind>.<name>` for namespaced objects (namespace
 * defaults to `default`), `k8s.<Kind>.<name>` for cluster-scoped ones.
 *
 * Edges follow the core convention "source = dependency, target = dependent"
 * and are chosen so the longest-path waves give a sensible `kubectl apply` order:
 *
 *   Namespace → CRD → ServiceAccount / RBAC, ConfigMap, Secret, PVC
 *     → workloads (Deployment, StatefulSet, …) → Service → Ingress
 *                                              → HPA, NetworkPolicy, PDB
 *
 * A Service *depends on* the workloads it selects (their pods become its
 * endpoints), an Ingress on the Services it routes to, an HPA on its target.
 * Traffic flows against the arrows (Ingress → Service → pods), the same way a
 * Compose `proxy` that depends on `api` is drawn `api → proxy`.
 *
 * Secret values are never exposed: attributes are redacted and the source
 * lines holding them are listed in `maskLines`.
 */
import { isMap, isScalar, isSeq, LineCounter, parseAllDocuments, type Node as YNode, type Pair } from 'yaml'
import { looksSecret, type AdapterResult, type Dep, type InfraNode, type SourceFile } from '../model/build'
import { k8sKindInfo } from '../model/catalog'
import type { HclAttribute } from '../parser/hcl'
import { SERVICE_KINDS } from './compose'

type Obj = Record<string, unknown>
type Path = (string | number)[]

const asObj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {})
const asList = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object' && !Array.isArray(x)) : []) as Obj[]
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : undefined)
const get = (o: unknown, path: Path): unknown => path.reduce<unknown>((x, k) => (x && typeof x === 'object' ? (x as Record<string | number, unknown>)[k] : undefined), o)

/** kinds that are not inside a namespace */
const CLUSTER_SCOPED = new Set([
  'Namespace', 'Node', 'PersistentVolume', 'StorageClass', 'ClusterRole', 'ClusterRoleBinding', 'CustomResourceDefinition',
  'IngressClass', 'PriorityClass', 'RuntimeClass', 'CSIDriver', 'CSINode', 'VolumeSnapshotClass', 'APIService',
  'MutatingWebhookConfiguration', 'ValidatingWebhookConfiguration', 'ValidatingAdmissionPolicy', 'ClusterIssuer',
])

/** where the pod template lives for each workload kind */
const POD_TEMPLATE: Record<string, Path> = {
  Pod: [],
  CronJob: ['spec', 'jobTemplate', 'spec', 'template'],
}
const templatePath = (kind: string): Path => POD_TEMPLATE[kind] ?? ['spec', 'template']

interface K8sObject {
  file: string
  apiVersion: string
  kind: string
  name: string
  namespace?: string
  id: string
  obj: Obj
  ast: unknown
  line: number
  endLine: number
  lc: LineCounter
}

const MASK = '••••'

/** redact secret-looking values anywhere in a value (env entries, secret-ish keys) */
function redact(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redact)
  if (v && typeof v === 'object') {
    const o = v as Obj
    if (typeof o.name === 'string' && 'value' in o && looksSecret(o.name)) return { ...o, value: MASK }
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, (typeof x === 'string' || typeof x === 'number') && looksSecret(k) ? MASK : redact(x)]))
  }
  return v
}

function fmt(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'string') return JSON.stringify(v)
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  const s = JSON.stringify(redact(v))
  return s.length > 300 ? s.slice(0, 300) + '…' : s
}

/** label selector (plain map, or { matchLabels, matchExpressions }) vs a label set */
export function selectorMatches(sel: unknown, labels: Record<string, unknown>): boolean {
  const s = asObj(sel)
  const isStructured = 'matchLabels' in s || 'matchExpressions' in s
  const match = isStructured ? asObj(s.matchLabels) : s
  for (const [k, v] of Object.entries(match)) if (String(labels[k]) !== String(v) || !(k in labels)) return false
  if (isStructured)
    for (const e of asList(s.matchExpressions)) {
      const key = String(e.key)
      const vals = Array.isArray(e.values) ? e.values.map(String) : []
      const has = key in labels
      const val = has ? String(labels[key]) : undefined
      switch (e.operator) {
        case 'In': if (!has || !vals.includes(val!)) return false; break
        case 'NotIn': if (has && vals.includes(val!)) return false; break
        case 'Exists': if (!has) return false; break
        case 'DoesNotExist': if (has) return false; break
        default: return false
      }
    }
  return true
}

const selectorText = (sel: unknown) => {
  const s = asObj(sel)
  const m = 'matchLabels' in s || 'matchExpressions' in s ? asObj(s.matchLabels) : s
  const parts = Object.entries(m).map(([k, v]) => `${k}=${String(v)}`)
  if (asList(s.matchExpressions).length) parts.push('…')
  return parts.join(',')
}
const isEmptySelector = (sel: unknown) => {
  const s = asObj(sel)
  return !Object.keys(asObj('matchLabels' in s || 'matchExpressions' in s ? s.matchLabels : s)).length && !asList(s.matchExpressions).length
}

/** `rendered`: paths made by the Helm / Kustomize renderers (their `{{ }}` is literal output, not template code) */
export function kubernetesAdapter(files: SourceFile[], opts: { rendered?: Set<string> } = {}): AdapterResult {
  const errors: AdapterResult['errors'] = []
  const unresolved: AdapterResult['unresolved'] = []
  const objects: K8sObject[] = []
  const byId = new Map<string, K8sObject>()

  // ---------------------------------------------------------------- 1. read every document
  const pending: Omit<K8sObject, 'id' | 'namespace'>[] = []
  for (const f of files) {
    const helmAt = opts.rendered?.has(f.path) ? -1 : f.content.search(/\{\{[\s\S]*?\}\}/)
    if (helmAt >= 0) {
      const line = f.content.slice(0, helmAt).split('\n').length
      errors.push({
        file: f.path,
        line,
        message: 'Helm template outside a chart: this file has {{ }} expressions but no Chart.yaml came with it, so it was skipped. Upload the whole chart folder (Chart.yaml, values.yaml, templates/) to render it.',
      })
      continue
    }
    const lc = new LineCounter()
    const docs = parseAllDocuments(f.content, { lineCounter: lc, uniqueKeys: false })
    const lineOf = (offset: number) => lc.linePos(offset).line
    const endLineOf = (offset: number) => {
      const p = lc.linePos(offset)
      return p.col === 1 ? p.line - 1 : p.line
    }
    let docNo = 0
    for (const doc of docs) {
      docNo++
      for (const e of doc.errors) errors.push({ file: f.path, line: lineOf(e.pos[0]), message: e.message.split('\n')[0] })
      if (doc.errors.length) continue
      let js: unknown
      try {
        js = doc.toJS({ maxAliasCount: 1000 })
      } catch (e) {
        errors.push({ file: f.path, line: 1, message: `Document ${docNo}: ${(e as Error).message}` })
        continue
      }
      if (js === null || js === undefined) continue // empty document (`---` only, comments)
      const contents = doc.contents as YNode | null
      const range = (n: unknown) => (n as { range?: [number, number, number] } | undefined)?.range
      const at = range(contents)
      const docLine = at ? lineOf(at[0]) : 1
      if (typeof js !== 'object' || Array.isArray(js)) {
        errors.push({ file: f.path, line: docLine, message: `Document ${docNo} is not a Kubernetes object (expected a map with apiVersion and kind): skipped.` })
        continue
      }
      const collect = (o: Obj, ast: unknown, fallbackLine: number) => {
        const r = range(ast)
        const line = r ? lineOf(r[0]) : fallbackLine
        const endLine = r ? Math.max(line, endLineOf(r[1])) : line
        const kind = str(o.kind)
        const apiVersion = str(o.apiVersion)
        if (!kind || !apiVersion) {
          errors.push({ file: f.path, line, message: `Object without ${!kind ? 'kind' : 'apiVersion'}: skipped (every manifest needs apiVersion and kind).` })
          return
        }
        const meta = asObj(o.metadata)
        const name = str(meta.name) ?? (str(meta.generateName) ? `${str(meta.generateName)}…` : undefined)
        if (!name) {
          errors.push({ file: f.path, line, message: `${kind} without metadata.name: skipped (kubectl apply would reject it).` })
          return
        }
        pending.push({ file: f.path, apiVersion, kind, name, obj: o, ast, line, endLine, lc })
      }
      const o = js as Obj
      if (typeof o.kind === 'string' && /List$/.test(o.kind) && Array.isArray(o.items)) {
        const itemsAst = isMap(contents) ? (contents.items as Pair[]).find((p) => isScalar(p.key) && p.key.value === 'items')?.value : undefined
        o.items.forEach((item, i) => {
          const ast = isSeq(itemsAst) ? itemsAst.items[i] : undefined
          if (item && typeof item === 'object' && !Array.isArray(item)) collect(item as Obj, ast, docLine)
          else errors.push({ file: f.path, line: docLine, message: `${o.kind} item ${i + 1} is not a Kubernetes object: skipped.` })
        })
      } else collect(o, contents, docLine)
    }
  }

  // ---------------------------------------------------------------- 2. ids (CRDs decide the scope of their custom resources)
  const crds = new Map<string, { id?: string; scope: string }>() // `${group}/${kind}`
  for (const p of pending)
    if (p.kind === 'CustomResourceDefinition') {
      const spec = asObj(p.obj.spec)
      const kind = str(asObj(spec.names).kind)
      if (str(spec.group) && kind) crds.set(`${spec.group}/${kind}`, { id: `k8s.CustomResourceDefinition.${p.name}`, scope: str(spec.scope) ?? 'Namespaced' })
    }
  const groupOf = (apiVersion: string) => (apiVersion.includes('/') ? apiVersion.slice(0, apiVersion.lastIndexOf('/')) : '')
  const isClusterScoped = (kind: string, apiVersion: string) => {
    const crd = crds.get(`${groupOf(apiVersion)}/${kind}`)
    if (crd) return crd.scope === 'Cluster'
    return CLUSTER_SCOPED.has(kind)
  }
  for (const p of pending) {
    const metaNs = str(asObj(p.obj.metadata).namespace)
    const cluster = isClusterScoped(p.kind, p.apiVersion)
    const namespace = cluster ? undefined : (metaNs ?? 'default')
    const id = namespace ? `k8s.${namespace}.${p.kind}.${p.name}` : `k8s.${p.kind}.${p.name}`
    const prev = byId.get(id)
    if (prev) {
      errors.push({ file: p.file, line: p.line, message: `Duplicate ${p.kind} "${p.name}"${namespace ? ` in namespace ${namespace}` : ''} (also in ${prev.file}:${prev.line}): only the first one is shown.` })
      continue
    }
    const o: K8sObject = { ...p, id, namespace }
    byId.set(id, o)
    objects.push(o)
  }

  // ---------------------------------------------------------------- 3. nodes
  const nodes = new Map<string, InfraNode>()
  const objOf = new Map<string, K8sObject>()
  const addDep = (n: InfraNode, d: Dep) => {
    if (d.target === n.id || n.deps.some((x) => x.target === d.target && x.via === d.via)) return
    n.deps.push(d)
  }
  const idFor = (kind: string, name: string, ns: string | undefined) => (CLUSTER_SCOPED.has(kind) ? `k8s.${kind}.${name}` : `k8s.${ns ?? 'default'}.${kind}.${name}`)
  /** reference to another object: dep if present in the upload, otherwise an unresolved note */
  const ref = (n: InfraNode, kind: string, name: unknown, ns: string | undefined, via: string, opts: { optional?: boolean; quiet?: boolean } = {}) => {
    const nm = str(name)
    if (!nm) return
    const id = idFor(kind, nm, ns)
    if (byId.has(id)) addDep(n, { target: id, via, explicit: false })
    else if (!opts.optional && !opts.quiet) unresolved.push({ from: n.id, ref: `${kind} "${nm}" (not in the upload; it must already exist in the cluster)` })
  }

  for (const o of objects) {
    try {
      const info = k8sKindInfo(o.kind, o.apiVersion)
      nodes.set(o.id, {
        id: o.id,
        format: 'kubernetes',
        kind: 'resource',
        type: o.kind,
        name: o.name,
        modulePath: [],
        file: o.file,
        line: o.line,
        endLine: o.endLine,
        attributes: [],
        blocks: [],
        deps: [],
        category: info.cat,
        friendly: info.label,
        description: info.desc,
        icon: info.icon,
        provider: 'kubernetes',
        kindLabel: info.label,
        containerRank: o.kind === 'Namespace' ? 2 : undefined,
      })
      objOf.set(o.id, o)
    } catch (e) {
      errors.push({ file: o.file, line: o.line, message: `Could not read ${o.kind} "${o.name}": ${(e as Error).message}` })
    }
  }

  // namespaces used but not declared (other than `default`) still group their objects
  for (const o of objects) {
    if (!o.namespace || o.namespace === 'default') continue
    const nsId = `k8s.Namespace.${o.namespace}`
    if (nodes.has(nsId)) continue
    const info = k8sKindInfo('Namespace')
    nodes.set(nsId, {
      id: nsId,
      format: 'kubernetes',
      kind: 'resource',
      type: 'Namespace',
      name: o.namespace,
      modulePath: [],
      file: o.file,
      line: o.line,
      endLine: o.line,
      attributes: [],
      blocks: [],
      deps: [],
      category: info.cat,
      friendly: 'Namespace · not in the upload',
      description: `${info.desc} It is not defined in the uploaded files, so it must already exist: kubectl apply fails for objects in a missing namespace.`,
      icon: info.icon,
      provider: 'kubernetes',
      kindLabel: info.label,
      containerRank: 2,
      creatable: false,
    })
  }

  // workloads = anything with a pod template (incl. custom ones like Argo Rollouts)
  const workloads: { id: string; ns?: string; labels: Obj; o: K8sObject }[] = []
  for (const o of objects) {
    const tpl = asObj(get(o.obj, templatePath(o.kind)))
    if (Array.isArray(get(tpl, ['spec', 'containers'])) && nodes.has(o.id)) workloads.push({ id: o.id, ns: o.namespace, labels: asObj(get(tpl, ['metadata', 'labels'])), o })
  }
  const selectWorkloads = (ns: string | undefined, sel: unknown, structured: boolean) =>
    workloads.filter((w) => w.ns === ns && (structured ? selectorMatches(sel, w.labels) : selectorMatches(asObj(sel), w.labels)))
  // Services per namespace, to spot `http://api:8080` style env values
  const servicesIn = (ns: string | undefined) => objects.filter((o) => o.kind === 'Service' && o.namespace === ns)

  for (const o of objects) {
    const n = nodes.get(o.id)
    if (!n) continue
    try {
      describe(o, n)
    } catch (e) {
      errors.push({ file: o.file, line: o.line, message: `Could not fully read ${o.kind} "${o.name}": ${(e as Error).message}` })
    }
  }

  function describe(o: K8sObject, n: InfraNode) {
    const { obj, kind, namespace: ns, lc } = o
    const spec = asObj(obj.spec)
    const meta = asObj(obj.metadata)
    const notes: string[] = []
    const mask = new Set<number>()
    const lineOf = (offset: number) => lc.linePos(offset).line
    const endLineOf = (offset: number) => {
      const p = lc.linePos(offset)
      return p.col === 1 ? p.line - 1 : p.line
    }
    const astAt = (path: Path): unknown => {
      let cur: unknown = o.ast
      for (const seg of path) {
        if (isMap(cur)) cur = (cur.items as Pair[]).find((p) => isScalar(p.key) && String(p.key.value) === String(seg))?.value
        else if (isSeq(cur) && typeof seg === 'number') cur = cur.items[seg]
        else return undefined
      }
      return cur
    }
    const keyLine = (path: Path): number => {
      const parent = astAt(path.slice(0, -1))
      const last = path[path.length - 1]
      const p = isMap(parent) ? (parent.items as Pair[]).find((x) => isScalar(x.key) && String(x.key.value) === String(last)) : undefined
      const r = (p?.key as { range?: [number, number, number] } | undefined)?.range ?? (isSeq(parent) && typeof last === 'number' ? (parent.items[last] as { range?: [number, number, number] } | undefined)?.range : undefined)
      return r ? lineOf(r[0]) : o.line
    }
    /** hide the source lines of the value at path (the key line too, when the value sits on it) */
    const maskValue = (path: Path) => {
      const v = astAt(path) as { range?: [number, number, number] } | undefined
      if (!v?.range) {
        mask.add(keyLine(path))
        return
      }
      for (let l = lineOf(v.range[0]); l <= Math.max(lineOf(v.range[0]), endLineOf(v.range[1])); l++) mask.add(l)
    }
    const attr = (name: string, value: unknown, path: Path) => n.attributes.push({ name, expr: fmt(value), line: keyLine(path) } satisfies HclAttribute)

    // ---- namespace, owner, CRD
    if (ns) addDep(n, { target: `k8s.Namespace.${ns}`, via: 'namespace', explicit: false })
    for (const r of asList(meta.ownerReferences)) ref(n, String(r.kind), r.name, ns, 'owned by', { quiet: true })
    const crd = crds.get(`${groupOf(o.apiVersion)}/${kind}`)
    if (crd?.id) addDep(n, { target: crd.id, via: 'defined by CRD', explicit: false })
    // last-applied-configuration repeats the whole object, Secret data included
    const annotations = asObj(meta.annotations)
    if ('kubectl.kubernetes.io/last-applied-configuration' in annotations) maskValue(['metadata', 'annotations', 'kubectl.kubernetes.io/last-applied-configuration'])

    // ---- attributes: labels + top-level settings (spec one level deep)
    if (Object.keys(asObj(meta.labels)).length) attr('labels', meta.labels, ['metadata', 'labels'])
    const shownAnn = Object.fromEntries(Object.entries(annotations).filter(([k]) => k !== 'kubectl.kubernetes.io/last-applied-configuration'))
    if (Object.keys(shownAnn).length) attr('annotations', shownAnn, ['metadata', 'annotations'])
    for (const [k, v] of Object.entries(obj)) {
      if (['apiVersion', 'kind', 'metadata', 'status', 'spec', 'data', 'stringData', 'binaryData'].includes(k)) continue
      attr(k, v, [k])
    }
    const tplPath = templatePath(kind)
    for (const [k, v] of Object.entries(spec)) {
      if (k === 'template' || k === 'jobTemplate') continue
      attr(k, v, ['spec', k])
    }

    // ---- pod template: containers, config, secrets, volumes, service account
    const tpl = asObj(get(obj, tplPath))
    const pod = asObj(tpl.spec)
    const podPath = [...tplPath, 'spec']
    if (Array.isArray(pod.containers)) {
      if (kind !== 'Pod') for (const [k, v] of Object.entries(pod)) attr(k, v, [...podPath, k])
      const images: string[] = []
      const containerLists = [['initContainers', 'init container'], ['containers', 'container']] as const
      for (const [listKey] of containerLists)
        asList(pod[listKey]).forEach((c, ci) => {
          const cName = str(c.name) ?? `#${ci + 1}`
          if (listKey === 'containers' && str(c.image)) images.push(String(c.image))
          if (listKey === 'initContainers') notes.push(`Init container "${cName}" (${str(c.image) ?? 'no image'}) runs to completion before the main containers start.`)
          asList(c.env).forEach((e, ei) => {
            const eName = str(e.name) ?? '?'
            const vf = asObj(e.valueFrom)
            const cm = asObj(vf.configMapKeyRef)
            const sk = asObj(vf.secretKeyRef)
            if (str(cm.name)) ref(n, 'ConfigMap', cm.name, ns, `env ${eName}`, { optional: cm.optional === true })
            if (str(sk.name)) ref(n, 'Secret', sk.name, ns, `env ${eName}`, { optional: sk.optional === true })
            if ('value' in e && looksSecret(eName)) {
              maskValue([...podPath, listKey, ci, 'env', ei, 'value'])
              notes.push(`Env ${eName} holds a secret-looking literal value in the manifest; consider a Secret (secretKeyRef) instead.`)
            }
            // `http://api:8080`, `postgres`, `api.shop.svc.cluster.local:80` → talks to that Service
            const val = str(e.value)
            if (val) {
              const host = /^(?:[a-z][\w+.-]*:\/\/)?(?:[^@/\s]+@)?([a-z0-9][a-z0-9-]*)(?:\.([a-z0-9-]+)(?:\.svc(?:\.cluster\.local)?)?)?(?::\d+)?(?:\/\S*)?$/.exec(val)
              if (host) {
                const target = (host[2] ? objects.filter((x) => x.kind === 'Service' && x.namespace === host[2]) : servicesIn(ns)).find((s) => s.name === host[1])
                if (target) notes.push(`Talks to Service ${target.name} (env ${eName} = ${val}).`)
              }
            }
          })
          asList(c.envFrom).forEach((e) => {
            const cm = asObj(e.configMapRef)
            const sr = asObj(e.secretRef)
            if (str(cm.name)) ref(n, 'ConfigMap', cm.name, ns, 'envFrom', { optional: cm.optional === true })
            if (str(sr.name)) ref(n, 'Secret', sr.name, ns, 'envFrom', { optional: sr.optional === true })
          })
        })
      for (const v of asList(pod.volumes)) {
        const vName = str(v.name) ?? 'volume'
        const cm = asObj(v.configMap)
        const sec = asObj(v.secret)
        const pvc = asObj(v.persistentVolumeClaim)
        if (str(cm.name)) ref(n, 'ConfigMap', cm.name, ns, `volume ${vName}`, { optional: cm.optional === true })
        if (str(sec.secretName)) ref(n, 'Secret', sec.secretName, ns, `volume ${vName}`, { optional: sec.optional === true })
        if (str(pvc.claimName)) ref(n, 'PersistentVolumeClaim', pvc.claimName, ns, `volume ${vName}`)
        for (const s of asList(asObj(v.projected).sources)) {
          const pcm = asObj(s.configMap)
          const ps = asObj(s.secret)
          if (str(pcm.name)) ref(n, 'ConfigMap', pcm.name, ns, `volume ${vName}`, { optional: pcm.optional === true })
          if (str(ps.name)) ref(n, 'Secret', ps.name, ns, `volume ${vName}`, { optional: ps.optional === true })
        }
        if (v.hostPath) notes.push(`Mounts ${String(asObj(v.hostPath).path ?? 'a path')} from the node's own disk (hostPath).`)
        if (v.emptyDir) notes.push(`Volume "${vName}" is an emptyDir: scratch space that is lost when the pod goes away.`)
      }
      for (const s of asList(pod.imagePullSecrets)) ref(n, 'Secret', s.name, ns, 'imagePullSecrets')
      const sa = str(pod.serviceAccountName) ?? str(pod.serviceAccount)
      if (sa) ref(n, 'ServiceAccount', sa, ns, 'serviceAccountName', { quiet: sa === 'default' })
      if (pod.hostNetwork === true) notes.push('Uses the node\'s network directly (hostNetwork): no pod network isolation.')

      // presentation: image, replicas, database-ish icon
      const image = images[0]
      const probe = `${images.join(' ')} ${o.name}`.toLowerCase()
      const hit = SERVICE_KINDS.find(([re]) => re.test(probe))
      if (hit) {
        n.category = hit[1]
        n.icon = hit[2]
      }
      const label = k8sKindInfo(kind).label
      n.friendly = image ? `${label} · ${image}${images.length > 1 ? ` +${images.length - 1}` : ''}` : label
      if (typeof spec.replicas === 'number' && spec.replicas !== 1) n.count = String(spec.replicas)
      const what = hit ? hit[3].toLowerCase() : 'application'
      n.description = `${k8sKindInfo(kind, o.apiVersion).desc} Here it runs ${images.length ? images.join(', ') : 'containers'} (${what}).`
      if (kind === 'DaemonSet') notes.push('Runs one pod on every node, so the number of copies follows the cluster size.')
      if (kind === 'CronJob' && str(spec.schedule)) notes.push(`Runs on the schedule "${String(spec.schedule)}" (cron).`)
      if (kind === 'Job' && typeof spec.completions === 'number') notes.push(`Needs ${spec.completions} successful completions${typeof spec.parallelism === 'number' ? `, ${spec.parallelism} at a time` : ''}.`)
      if (kind === 'StatefulSet' && str(spec.serviceName)) notes.push(`Pods get stable DNS names through the headless Service "${String(spec.serviceName)}" (${o.name}-0.${String(spec.serviceName)}, …).`)
    }

    switch (kind) {
      case 'Namespace':
        n.description = `${n.description} Everything that names it in metadata.namespace is drawn inside it.`
        break
      case 'StatefulSet': {
        // volumeClaimTemplates: the StatefulSet creates one claim per replica
        asList(spec.volumeClaimTemplates).forEach((t, ti) => {
          const tName = str(asObj(t.metadata).name)
          if (!tName) return
          const id = `k8s.${ns ?? 'default'}.PersistentVolumeClaim.${tName}-${o.name}`
          if (nodes.has(id)) return
          const info = k8sKindInfo('PersistentVolumeClaim')
          const tPath = ['spec', 'volumeClaimTemplates', ti]
          const tAst = astAt(tPath) as { range?: [number, number, number] } | undefined
          const line = tAst?.range ? lineOf(tAst.range[0]) : o.line
          const size = str(get(t, ['spec', 'resources', 'requests', 'storage']))
          const replicas = typeof spec.replicas === 'number' ? spec.replicas : 1
          nodes.set(id, {
            id,
            format: 'kubernetes',
            kind: 'resource',
            type: 'PersistentVolumeClaim',
            name: `${tName}-${o.name}`,
            modulePath: [],
            file: o.file,
            line,
            endLine: tAst?.range ? Math.max(line, endLineOf(tAst.range[1])) : line,
            attributes: Object.entries(asObj(t.spec)).map(([k, v]) => ({ name: k, expr: fmt(v), line })),
            blocks: [],
            deps: [{ target: o.id, via: 'volumeClaimTemplates', explicit: false }, ...(ns ? [{ target: `k8s.Namespace.${ns}`, via: 'namespace', explicit: false }] : [])],
            category: info.cat,
            friendly: `Volume claim template${size ? ` · ${size}` : ''}`,
            description: `${info.desc} This one is a template: StatefulSet ${o.name} creates a claim per replica (${tName}-${o.name}-0${replicas > 1 ? `, ${tName}-${o.name}-1 …` : ''}) when its pods start, and keeps them when it is deleted.`,
            icon: info.icon,
            provider: 'kubernetes',
            kindLabel: info.label,
            count: replicas !== 1 ? String(replicas) : undefined,
            notes: [`Mounted by the pods as volume "${tName}".`],
          })
          const cls = str(get(t, ['spec', 'storageClassName']))
          if (cls) ref(nodes.get(id)!, 'StorageClass', cls, undefined, 'storageClassName', { quiet: true })
        })
        break
      }
      case 'Service': {
        const type = str(spec.type) ?? 'ClusterIP'
        const ports = asList(spec.ports).map((p) => `${String(p.port ?? '?')}${p.targetPort !== undefined && String(p.targetPort) !== String(p.port) ? `→${String(p.targetPort)}` : ''}`)
        const headless = spec.clusterIP === 'None'
        n.friendly = `Service · ${headless ? 'headless' : type}${ports.length ? ` :${ports.join(', ')}` : ''}`
        if (type === 'ExternalName') notes.push(`An alias (DNS CNAME) for ${String(spec.externalName ?? 'an external host')}; no pods behind it.`)
        else if (spec.selector && typeof spec.selector === 'object' && !isEmptySelector(spec.selector)) {
          const hits = selectWorkloads(ns, spec.selector, false)
          for (const w of hits) addDep(n, { target: w.id, via: `selector ${selectorText(spec.selector)}`, explicit: false })
          if (!hits.length) notes.push(`Its selector (${selectorText(spec.selector)}) matches no pod template in the upload.`)
        } else notes.push('No selector: its endpoints are managed by hand (or by an operator).')
        if (headless) notes.push('Headless (clusterIP: None): DNS returns the pod IPs directly instead of a single virtual IP.')
        if (type === 'LoadBalancer') notes.push('Type LoadBalancer: the cloud provider creates an external load balancer, so it is reachable from outside the cluster.')
        if (type === 'NodePort') notes.push(`Type NodePort: reachable on every node's IP at a high port${asList(spec.ports).some((p) => p.nodePort) ? ` (${asList(spec.ports).map((p) => p.nodePort).filter(Boolean).join(', ')})` : ''}.`)
        if (type === 'ClusterIP' && !headless) notes.push(`Only reachable inside the cluster, as ${o.name}${ns && ns !== 'default' ? `.${ns}` : ''}${ports.length ? `:${String(asList(spec.ports)[0].port)}` : ''}.`)
        break
      }
      case 'Ingress': {
        const backendSvc = (b: Obj) => str(asObj(b.service).name) ?? str(b.serviceName)
        const hosts: string[] = []
        const route = (b: unknown, label: string) => {
          const bo = asObj(b)
          const svc = backendSvc(bo)
          if (svc) ref(n, 'Service', svc, ns, label)
          const res = asObj(bo.resource)
          if (str(res.kind) && str(res.name)) ref(n, String(res.kind), res.name, ns, label)
        }
        route(spec.defaultBackend ?? spec.backend, 'default backend')
        for (const r of asList(spec.rules)) {
          const host = str(r.host)
          if (host) hosts.push(host)
          for (const p of asList(asObj(r.http).paths)) route(p.backend, `${host ?? '*'}${str(p.path) ?? '/'}`)
        }
        for (const t of asList(spec.tls)) {
          const th = Array.isArray(t.hosts) ? t.hosts.map(String) : []
          if (str(t.secretName)) ref(n, 'Secret', t.secretName, ns, `tls${th.length ? ` ${th.join(', ')}` : ''}`)
          if (th.length) notes.push(`Serves HTTPS for ${th.join(', ')} with the certificate in Secret ${String(t.secretName ?? '?')}.`)
        }
        const cls = str(spec.ingressClassName) ?? str(annotations['kubernetes.io/ingress.class'])
        if (cls) {
          ref(n, 'IngressClass', cls, undefined, 'ingressClassName', { quiet: true })
          notes.push(`Handled by the "${cls}" ingress controller.`)
        }
        n.friendly = `Ingress${hosts.length ? ` · ${[...new Set(hosts)].join(', ')}` : ''}`
        break
      }
      case 'HorizontalPodAutoscaler': {
        const t = asObj(spec.scaleTargetRef)
        if (str(t.kind) && str(t.name)) ref(n, String(t.kind), t.name, ns, 'scaleTargetRef')
        const min = typeof spec.minReplicas === 'number' ? spec.minReplicas : 1
        const max = spec.maxReplicas
        n.friendly = `Autoscaler · ${min}–${String(max ?? '?')} replicas`
        const cpu = spec.targetCPUUtilizationPercentage ?? asList(spec.metrics).map((m) => get(m, ['resource', 'target', 'averageUtilization']) ?? get(m, ['resource', 'targetAverageUtilization'])).find((x) => x !== undefined)
        notes.push(`Keeps ${String(t.kind ?? 'the target')} ${String(t.name ?? '')} between ${min} and ${String(max ?? '?')} replicas${cpu !== undefined ? `, aiming for ${String(cpu)}% average CPU` : ''}.`)
        const target = nodes.get(idFor(String(t.kind), String(t.name), ns))
        if (target) target.notes = [...(target.notes ?? []), `Scaled automatically by autoscaler ${o.name} (${min}–${String(max ?? '?')} replicas); its replicas setting is only the starting point.`]
        break
      }
      case 'NetworkPolicy': {
        const sel = spec.podSelector
        const targets = isEmptySelector(sel) ? workloads.filter((w) => w.ns === ns) : selectWorkloads(ns, sel, true)
        for (const w of targets) addDep(n, { target: w.id, via: isEmptySelector(sel) ? 'podSelector (all pods)' : `podSelector ${selectorText(sel)}`, explicit: false })
        const peers = (rules: unknown, key: 'from' | 'to', label: string) => {
          for (const r of asList(rules))
            for (const peer of asList(r[key])) {
              if (peer.podSelector !== undefined && peer.namespaceSelector === undefined)
                for (const w of isEmptySelector(peer.podSelector) ? workloads.filter((x) => x.ns === ns) : selectWorkloads(ns, peer.podSelector, true)) addDep(n, { target: w.id, via: label, explicit: false })
              if (peer.namespaceSelector !== undefined) notes.push(`${label === 'allows from' ? 'Allows traffic from' : 'Allows traffic to'} pods in namespaces matching ${selectorText(peer.namespaceSelector) || 'any namespace'}.`)
              if (peer.ipBlock) notes.push(`${label === 'allows from' ? 'Allows traffic from' : 'Allows traffic to'} ${String(asObj(peer.ipBlock).cidr ?? 'an IP range')}.`)
            }
        }
        peers(spec.ingress, 'from', 'allows from')
        peers(spec.egress, 'to', 'allows to')
        const types = Array.isArray(spec.policyTypes) ? spec.policyTypes.map(String) : ['Ingress']
        notes.unshift(`Applies to ${isEmptySelector(sel) ? 'every pod in the namespace' : `pods matching ${selectorText(sel)}`} (${types.join(' + ').toLowerCase()} traffic).`)
        if (types.includes('Ingress') && !asList(spec.ingress).length) notes.push('No ingress rules: all incoming traffic to these pods is blocked.')
        break
      }
      case 'PodDisruptionBudget': {
        for (const w of selectWorkloads(ns, spec.selector, true)) addDep(n, { target: w.id, via: `selector ${selectorText(spec.selector)}`, explicit: false })
        break
      }
      case 'ConfigMap': {
        const data = { ...asObj(obj.data), ...asObj(obj.binaryData) }
        const keys = Object.keys(data)
        n.friendly = `ConfigMap · ${keys.length} ${keys.length === 1 ? 'key' : 'keys'}`
        if (keys.length) attr('data', Object.fromEntries(keys.map((k) => [k, looksSecret(k) ? MASK : data[k]])), ['data'])
        for (const k of keys) if (looksSecret(k)) maskValue([k in asObj(obj.data) ? 'data' : 'binaryData', k])
        if (keys.some(looksSecret)) notes.push('Some keys look secret (password, token …): ConfigMaps are not meant for secrets, use a Secret.')
        break
      }
      case 'Secret': {
        const type = str(obj.type) ?? 'Opaque'
        const keys = [...new Set([...Object.keys(asObj(obj.data)), ...Object.keys(asObj(obj.stringData))])]
        n.friendly = `Secret · ${type === 'kubernetes.io/tls' ? 'TLS certificate' : type === 'kubernetes.io/dockerconfigjson' ? 'registry login' : `${keys.length} ${keys.length === 1 ? 'key' : 'keys'}`}`
        n.secret = true
        if (keys.length) n.attributes.push({ name: 'keys', expr: fmt(Object.fromEntries(keys.map((k) => [k, MASK]))), line: keyLine([obj.data ? 'data' : 'stringData']) })
        for (const section of ['data', 'stringData'] as const) {
          const m = astAt([section])
          if (isMap(m)) {
            for (const p of m.items as Pair[]) if (isScalar(p.key)) maskValue([section, String(p.key.value)])
          } else if (obj[section] !== undefined) maskValue([section])
        }
        notes.push('Values are hidden here. Base64 is an encoding, not encryption: keep real secrets out of git (Sealed Secrets, External Secrets, SOPS …).')
        break
      }
      case 'PersistentVolumeClaim': {
        const size = str(get(spec, ['resources', 'requests', 'storage']))
        n.friendly = `Volume claim${size ? ` · ${size}` : ''}`
        if (str(spec.storageClassName)) ref(n, 'StorageClass', spec.storageClassName, undefined, 'storageClassName', { quiet: true })
        if (str(spec.volumeName)) ref(n, 'PersistentVolume', spec.volumeName, undefined, 'volumeName', { quiet: true })
        break
      }
      case 'RoleBinding':
      case 'ClusterRoleBinding': {
        const r = asObj(spec.roleRef ?? obj.roleRef)
        if (str(r.kind) && str(r.name)) ref(n, String(r.kind), r.name, ns, 'roleRef')
        for (const s of asList(obj.subjects))
          if (s.kind === 'ServiceAccount') ref(n, 'ServiceAccount', s.name, str(s.namespace) ?? ns, 'subject', { quiet: s.name === 'default' })
          else if (str(s.name)) notes.push(`Grants the role to ${String(s.kind ?? 'subject').toLowerCase()} "${String(s.name)}".`)
        break
      }
      case 'CustomResourceDefinition': {
        const names = asObj(spec.names)
        n.friendly = `CRD · ${String(names.kind ?? o.name)}`
        notes.push(`Adds the ${String(names.kind ?? '?')} kind (${String(spec.group ?? '?')}), ${spec.scope === 'Cluster' ? 'cluster-wide' : 'namespaced'}.`)
        break
      }
    }

    if (mask.size) n.maskLines = [...mask].sort((a, b) => a - b)
    if (notes.length) n.notes = [...new Set([...(n.notes ?? []), ...notes])]
  }

  return { nodes: [...nodes.values()], errors, unresolved }
}
