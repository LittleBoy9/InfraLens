/**
 * Kubernetes checks. Manifests are re-read here (the adapter redacts Secret
 * values in node attributes) with line numbers, document by document, and each
 * object is mapped to the adapter's node id. Helm templates (`{{ }}`) are
 * skipped like the adapter skips them; only literal values fire.
 */
import { LineCounter, parseAllDocuments } from 'yaml'
import type { Project } from '../model/build'
import { detectFormat } from '../adapters/detect'
import type { Hit, Rule } from './types'
import { isSecretLiteral, isSecretName, urlWithPassword } from './secrets'

type Obj = Record<string, unknown>
type Path = (string | number)[]

export interface K8sObject {
  nodeId: string
  file: string
  kind: string
  name: string
  obj: Obj
  /** line of the value at a path inside this object (falls back to the nearest parent) */
  line: (...path: Path) => number | undefined
}

const asObj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {})
const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : undefined)
const isTrue = (v: unknown) => v === true || v === 'true'
const get = (o: unknown, path: Path): unknown => path.reduce<unknown>((x, k) => (x && typeof x === 'object' ? (x as Record<string | number, unknown>)[k] : undefined), o)

/** the cluster-scoped kinds these rules look at (everything else is namespaced, default `default`) */
const CLUSTER_SCOPED = new Set(['ClusterRole', 'ClusterRoleBinding'])

/** every object in every manifest, mapped to its graph node (same id rules as the adapter) */
export function k8sObjects(p: Project): K8sObject[] {
  const out: K8sObject[] = []
  for (const f of p.files) {
    // renderer inputs (chart templates, Kustomize bases and patches) are checked through their rendered output
    if (p.renderInputs.has(f.path) || detectFormat(f) !== 'kubernetes') continue
    if (!p.rendered.has(f.path) && /\{\{[\s\S]*?\}\}/.test(f.content)) continue
    const lc = new LineCounter()
    let docs
    try {
      docs = parseAllDocuments(f.content, { lineCounter: lc, uniqueKeys: false })
    } catch {
      continue
    }
    if (!Array.isArray(docs)) continue
    for (const doc of docs) {
      if (doc.errors.length) continue
      let js: unknown
      try {
        js = doc.toJS({ maxAliasCount: 1000 })
      } catch {
        continue
      }
      const root = asObj(js)
      // `kind: List` wraps its objects in `items`
      const entries: [Obj, Path][] = root.kind === 'List' ? asList(root.items).map((it, i) => [asObj(it), ['items', i]]) : [[root, []]]
      for (const [obj, base] of entries) {
        const kind = str(obj.kind)
        const meta = asObj(obj.metadata)
        const name = str(meta.name)
        if (!kind || !name) continue
        const nodeId = CLUSTER_SCOPED.has(kind) ? `k8s.${kind}.${name}` : `k8s.${str(meta.namespace) ?? 'default'}.${kind}.${name}`
        if (!p.nodes.has(nodeId)) continue
        const line = (...path: Path) => {
          const full = [...base, ...path]
          for (let i = full.length; i >= 0; i--) {
            const n = doc.getIn(full.slice(0, i), true) as { range?: [number, number, number] } | undefined
            if (n?.range) return lc.linePos(n.range[0]).line
          }
          return undefined
        }
        out.push({ nodeId, file: f.path, kind, name, obj, line })
      }
    }
  }
  return out
}

// ------------------------------------------------------------ workloads

/** where the pod spec lives for each workload kind */
const POD_SPEC: Record<string, Path> = {
  Pod: ['spec'],
  Deployment: ['spec', 'template', 'spec'],
  StatefulSet: ['spec', 'template', 'spec'],
  DaemonSet: ['spec', 'template', 'spec'],
  ReplicaSet: ['spec', 'template', 'spec'],
  ReplicationController: ['spec', 'template', 'spec'],
  Job: ['spec', 'template', 'spec'],
  CronJob: ['spec', 'jobTemplate', 'spec', 'template', 'spec'],
}

interface Container {
  name: string
  c: Obj
  /** path of this container inside the object, e.g. ['spec','template','spec','containers',0] */
  at: Path
}

interface Workload extends K8sObject {
  pod: Obj
  podAt: Path
  containers: Container[]
}

function workloads(p: Project): Workload[] {
  return k8sObjects(p).flatMap((o) => {
    const podAt = POD_SPEC[o.kind]
    if (!podAt) return []
    const pod = asObj(get(o.obj, podAt))
    const containers = (['initContainers', 'containers', 'ephemeralContainers'] as const).flatMap((key) =>
      asList(pod[key]).flatMap((c, i) => {
        const co = asObj(c)
        return Object.keys(co).length ? [{ name: str(co.name) ?? `${key}[${i}]`, c: co, at: [...podAt, key, i] }] : []
      }),
    )
    return [{ ...o, pod, podAt, containers }]
  })
}

type WorkloadCheck = (w: Workload) => Hit[]
const perWorkload = (check: WorkloadCheck) => (p: Project) => workloads(p).flatMap((w) => check(w).map((h) => ({ file: w.file, ...h })))
const perObject = (kinds: string[], check: (o: K8sObject) => Hit[]) => (p: Project) =>
  k8sObjects(p)
    .filter((o) => kinds.includes(o.kind))
    .flatMap((o) => check(o).map((h) => ({ file: o.file, ...h })))

/** container label used in titles when a pod has more than one container */
const inC = (w: Workload, c: Container) => (w.containers.length > 1 ? ` (container ${c.name})` : '')

/** an effective security-context field: the container's setting wins over the pod's */
const effective = (w: Workload, c: Container, key: string): unknown => {
  const own = asObj(c.c.securityContext)[key]
  return own !== undefined ? own : asObj(w.pod.securityContext)[key]
}

const BAD_CAPS = new Set(['ALL', 'SYS_ADMIN'])
/** host paths that hand over the node: container runtime sockets and system roots */
const CRITICAL_HOST_PATH = /^\/(var\/)?run\/(docker|containerd\/containerd|crio\/crio|cri-dockerd)\.sock$|^\/(etc|proc|sys|root|boot|var\/lib\/kubelet)?\/?$/
const DB_PORTS = new Set([1433, 1521, 3306, 5432, 5984, 6379, 9042, 9200, 11211, 27017])
/** `$(OTHER_VAR)`: Kubernetes' own env reference syntax, never a literal secret */
const ENV_REF = /\$\([A-Za-z_][A-Za-z0-9_]*\)/

/** namespace an object lives in (as the adapter assigns it) */
const nsOf = (o: K8sObject) => str(asObj(o.obj.metadata).namespace) ?? 'default'

/** labels on a workload's pods (the pod template's, or a bare Pod's own) */
function podLabels(w: Workload): Record<string, string> {
  const meta = w.kind === 'Pod' ? asObj(w.obj.metadata) : asObj(get(w.obj, [...w.podAt.slice(0, -1), 'metadata']))
  return Object.fromEntries(Object.entries(asObj(meta.labels)).flatMap(([k, v]) => (str(v) !== undefined ? [[k, str(v)!]] : [])))
}

/** Kubernetes label selector semantics: matchLabels AND every matchExpression; `{}` selects everything */
export function selectorMatches(selector: unknown, labels: Record<string, string>): boolean {
  const sel = asObj(selector)
  for (const [k, v] of Object.entries(asObj(sel.matchLabels))) if (labels[k] !== str(v)) return false
  for (const e of asList(sel.matchExpressions)) {
    const ex = asObj(e)
    const key = str(ex.key)
    if (!key) return false
    const values = asList(ex.values).map((v) => str(v))
    const has = Object.hasOwn(labels, key)
    switch (str(ex.operator)) {
      case 'In':
        if (!has || !values.includes(labels[key])) return false
        break
      case 'NotIn':
        if (has && values.includes(labels[key])) return false
        break
      case 'Exists':
        if (!has) return false
        break
      case 'DoesNotExist':
        if (has) return false
        break
      default:
        return false // unknown operator: treat as not matching (never invents coverage)
    }
  }
  return true
}

/** does this NetworkPolicy restrict incoming traffic? (policyTypes defaults to Ingress, plus Egress if egress rules exist) */
const governsIngress = (np: Obj) => {
  const spec = asObj(np.spec)
  const types = asList(spec.policyTypes).map((t) => str(t))
  return types.length ? types.includes('Ingress') : true
}

export const KUBERNETES_RULES: Rule[] = [
  {
    id: 'k8s-privileged', format: 'kubernetes', severity: 'high', title: 'Privileged container',
    why: 'privileged: true gives the container every Linux capability and all host devices. Anyone who gets code running in it controls the node, and with it every other pod scheduled there.',
    fix: 'Remove privileged: true and add only the capability the process needs:\nsecurityContext:\n  capabilities:\n    drop: [ALL]\n    add: [NET_BIND_SERVICE]',
    check: perWorkload((w) =>
      w.containers.filter((c) => isTrue(asObj(c.c.securityContext).privileged)).map((c) => ({ nodeId: w.nodeId, line: w.line(...c.at, 'securityContext', 'privileged'), title: `Privileged container${inC(w, c)}` })),
    ),
  },
  {
    id: 'k8s-host-namespace', format: 'kubernetes', severity: 'high', title: 'Shares a host namespace',
    why: 'hostNetwork / hostPID / hostIPC put the pod in the node\'s own namespace: it can see and talk to every process or network service on the node, which removes most of the isolation a container gives.',
    fix: 'Remove hostNetwork / hostPID / hostIPC. To expose a port, use a Service (or a hostPort only if nothing else works).',
    check: perWorkload((w) =>
      (['hostNetwork', 'hostPID', 'hostIPC'] as const).filter((k) => isTrue(w.pod[k])).map((k) => ({ nodeId: w.nodeId, line: w.line(...w.podAt, k), title: `Uses the node's ${k.slice(4) === 'Network' ? 'network' : k.slice(4)} namespace (${k}: true)` })),
    ),
  },
  {
    id: 'k8s-host-path', format: 'kubernetes', severity: 'medium', title: 'Mounts a directory from the node',
    why: 'A hostPath volume gives the pod files on the node itself. It ties the pod to one node, and a writable mount of a sensitive path (a container runtime socket, /etc, /var/lib/kubelet) is a straight path to root on the node.',
    fix: 'Use a PersistentVolumeClaim, a ConfigMap/Secret or an emptyDir instead. If a node agent really needs it, mount the narrowest path with readOnly: true.',
    check: perWorkload((w) =>
      asList(w.pod.volumes).flatMap((v, i) => {
        const path = str(asObj(asObj(v).hostPath).path)
        if (!path) return []
        const critical = CRITICAL_HOST_PATH.test(path.replace(/\/+$/, '') || '/')
        return [{ nodeId: w.nodeId, line: w.line(...w.podAt, 'volumes', i, 'hostPath', 'path'), severity: critical ? 'high' : 'medium', title: `Mounts ${path} from the node` }] as Hit[]
      }),
    ),
  },
  {
    id: 'k8s-dangerous-capability', format: 'kubernetes', severity: 'high', title: 'Dangerous capability added',
    why: 'capabilities.add: ALL or SYS_ADMIN gives the container near-root powers over the node\'s kernel (mounting filesystems, changing namespaces), which makes escaping the container easy.',
    fix: 'Drop everything and add back only what the process needs:\ncapabilities:\n  drop: [ALL]\n  add: [NET_BIND_SERVICE]',
    check: perWorkload((w) =>
      w.containers.flatMap((c) =>
        asList(asObj(asObj(c.c.securityContext).capabilities).add).flatMap((cap, i) => {
          const name = String(cap).toUpperCase().replace(/^CAP_/, '')
          return BAD_CAPS.has(name) ? [{ nodeId: w.nodeId, line: w.line(...c.at, 'securityContext', 'capabilities', 'add', i), title: `Dangerous capability added (${name})${inC(w, c)}` }] : []
        }),
      ),
    ),
  },
  {
    id: 'k8s-privilege-escalation', format: 'kubernetes', severity: 'medium', title: 'Privilege escalation allowed',
    why: 'allowPrivilegeEscalation: true lets a process gain more privileges than its parent (setuid binaries, file capabilities), so a foothold in the container can be turned into root inside it.',
    fix: 'securityContext:\n  allowPrivilegeEscalation: false',
    check: perWorkload((w) =>
      w.containers
        .filter((c) => isTrue(asObj(c.c.securityContext).allowPrivilegeEscalation))
        .map((c) => ({ nodeId: w.nodeId, line: w.line(...c.at, 'securityContext', 'allowPrivilegeEscalation'), title: `Privilege escalation allowed${inC(w, c)}` })),
    ),
  },
  {
    id: 'k8s-root-user', format: 'kubernetes', severity: 'low', title: 'Not required to run as non-root',
    why: 'Nothing in the pod stops the container from running as root (UID 0): no runAsNonRoot: true and no non-zero runAsUser. If the image\'s default user is root, a compromise gets root inside the container, one step closer to the node. The "restricted" Pod Security Standard rejects such pods.',
    fix: 'securityContext:\n  runAsNonRoot: true\n  runAsUser: 10001   # any non-zero UID the image supports',
    check: perWorkload((w) =>
      w.containers.flatMap((c) => {
        const uid = effective(w, c, 'runAsUser')
        const nonRoot = effective(w, c, 'runAsNonRoot')
        const where = asObj(c.c.securityContext).runAsUser !== undefined ? [...c.at, 'securityContext', 'runAsUser'] : [...w.podAt, 'securityContext', 'runAsUser']
        if (uid === 0 || uid === '0')
          return [{ nodeId: w.nodeId, line: w.line(...where), severity: 'medium', title: `Runs as root (runAsUser: 0)${inC(w, c)}`, why: 'runAsUser: 0 runs the container as root. A compromise gets root inside the container, one step closer to the node, and the "restricted" Pod Security Standard rejects the pod.' }] as Hit[]
        if (isTrue(nonRoot) || (typeof uid === 'number' && uid > 0) || (typeof uid === 'string' && /^[1-9]\d*$/.test(uid))) return []
        return [{ nodeId: w.nodeId, line: w.line(...c.at), title: `Not required to run as non-root${inC(w, c)}` }]
      }),
    ),
  },
  {
    id: 'k8s-no-memory-limit', format: 'kubernetes', severity: 'low', title: 'No memory limit',
    why: 'Without resources.limits.memory the container can use all the memory on its node. A leak or a load spike then gets other pods on the node evicted or OOM-killed, not just this one.',
    fix: 'resources:\n  requests: { cpu: 100m, memory: 256Mi }\n  limits: { memory: 512Mi }',
    check: perWorkload((w) =>
      w.containers
        .filter((c) => !c.at.includes('ephemeralContainers') && asObj(asObj(c.c.resources).limits).memory === undefined)
        .map((c) => ({ nodeId: w.nodeId, line: w.line(...c.at, 'resources'), title: `No memory limit${inC(w, c)}` })),
    ),
  },
  {
    id: 'k8s-no-probes', format: 'kubernetes', severity: 'low', title: 'No readiness probe',
    why: 'Without a readinessProbe, Kubernetes Services can send traffic to this container before the application is ready or while it cannot serve requests. A liveness or startup probe does not replace this ongoing readiness check.',
    fix: 'Add a readiness check that reflects whether this application can serve traffic. For an HTTP app with a /ready endpoint on port 8080:\nreadinessProbe:\n  httpGet:\n    path: /ready\n    port: 8080\n  periodSeconds: 5\nUse the endpoint and port your app actually exposes, or choose an appropriate tcpSocket, exec or grpc probe.',
    check: perWorkload((w) => {
      if (!['Deployment', 'StatefulSet', 'DaemonSet'].includes(w.kind)) return []
      return w.containers
        .filter((c) => c.at.includes('containers') && c.c.readinessProbe == null)
        .map((c) => ({ nodeId: w.nodeId, line: w.line(...c.at), title: `No readiness probe${inC(w, c)}` }))
    }),
  },
  {
    id: 'k8s-image-tag', format: 'kubernetes', severity: 'low', title: 'Image not pinned to a version',
    why: 'Without a tag (or with :latest) each pod start can pull a different version, so replicas of the same Deployment may run different code and a rollback does not roll anything back.',
    fix: 'Pin a version, e.g. image: ghcr.io/acme/api:2.4.1 (or a digest, …@sha256:…).',
    check: perWorkload((w) =>
      w.containers.flatMap((c) => {
        const img = str(c.c.image)
        if (!img || img.includes('@') || img.includes('$')) return []
        const last = img.split('/').pop() ?? ''
        const tag = last.includes(':') ? last.slice(last.lastIndexOf(':') + 1) : undefined
        if (tag !== undefined && tag !== 'latest') return []
        return [{ nodeId: w.nodeId, line: w.line(...c.at, 'image'), title: `${tag ? 'Image uses :latest' : 'Image has no tag (means :latest)'}${inC(w, c)}` }]
      }),
    ),
  },
  {
    id: 'k8s-plaintext-secret-env', format: 'kubernetes', severity: 'medium', title: 'Plain-text secret in env',
    why: 'The secret is written in the manifest, so it ends up in version control and is readable by anyone who can read the Deployment (kubectl get -o yaml), which is a much larger group than who can read Secrets.',
    fix: 'Put it in a Secret and reference it:\nenv:\n  - name: DB_PASSWORD\n    valueFrom:\n      secretKeyRef: { name: db-credentials, key: password }',
    check: perWorkload((w) =>
      w.containers.flatMap((c) =>
        asList(c.c.env).flatMap((e, i) => {
          const eo = asObj(e)
          const k = str(eo.name)
          const v = str(eo.value)
          if (!k || v === undefined || ENV_REF.test(v)) return []
          const line = w.line(...c.at, 'env', i, 'value')
          if (isSecretName(k) && isSecretLiteral(v)) return [{ nodeId: w.nodeId, line, title: `Plain-text secret in ${k}` }]
          if (urlWithPassword(v)) return [{ nodeId: w.nodeId, line, title: `Password inside ${k} URL` }]
          return []
        }),
      ),
    ),
  },
  {
    id: 'k8s-secret-in-manifest', format: 'kubernetes', severity: 'medium', title: 'Secret values committed in the manifest',
    why: 'A Secret manifest with data / stringData puts the real values in the repository. Base64 in data: is an encoding, not encryption: anyone with read access to the repo (and its history) has the secret.',
    fix: 'Keep values out of git: create the Secret from CI (kubectl create secret … --from-literal), or commit an encrypted form (Sealed Secrets, SOPS) or a reference (External Secrets Operator).',
    check: perObject(['Secret'], (o) => {
      for (const key of ['stringData', 'data'] as const) {
        const entries = Object.entries(asObj(o.obj[key])).filter(([, v]) => str(v) !== undefined)
        if (entries.length) return [{ nodeId: o.nodeId, line: o.line(key, entries[0][0]), title: `Secret values committed in the manifest (${entries.map(([k]) => k).join(', ')})` }]
      }
      return []
    }),
  },
  {
    id: 'k8s-secret-in-configmap', format: 'kubernetes', severity: 'medium', title: 'Secret stored in a ConfigMap',
    why: 'ConfigMaps are meant for non-sensitive settings: they are shown in plain text by kubectl and dashboards and are usually readable by far more people and service accounts than Secrets.',
    fix: 'Move the value to a Secret and load it with envFrom.secretRef or env.valueFrom.secretKeyRef.',
    check: perObject(['ConfigMap'], (o) =>
      Object.entries(asObj(o.obj.data)).flatMap(([k, raw]) => {
        const v = str(raw)
        if (v === undefined) return []
        if (isSecretName(k) && isSecretLiteral(v)) return [{ nodeId: o.nodeId, line: o.line('data', k), title: `Secret stored in a ConfigMap (${k})` }]
        if (urlWithPassword(v)) return [{ nodeId: o.nodeId, line: o.line('data', k), title: `Password inside ${k} URL in a ConfigMap` }]
        return []
      }),
    ),
  },
  {
    id: 'k8s-db-exposed', format: 'kubernetes', severity: 'medium', title: 'Database port exposed outside the cluster',
    why: 'A NodePort or LoadBalancer Service makes the port reachable from outside the cluster (every node\'s IP, or a public load balancer). Databases and caches should only be reachable by the pods that use them.',
    fix: 'Use type: ClusterIP (the default) and, ideally, a NetworkPolicy that only lets the app pods in. Use kubectl port-forward for admin access.',
    check: perObject(['Service'], (o) => {
      const spec = asObj(o.obj.spec)
      const type = str(spec.type)
      if (type !== 'NodePort' && type !== 'LoadBalancer') return []
      return asList(spec.ports).flatMap((port, i) => {
        const n = Number(asObj(port).port)
        return DB_PORTS.has(n) ? [{ nodeId: o.nodeId, line: o.line('spec', 'ports', i, 'port'), title: `Database port ${n} exposed outside the cluster (${type})` }] : []
      })
    }),
  },
  {
    id: 'k8s-ingress-no-tls', format: 'kubernetes', severity: 'low', title: 'Ingress serves plain HTTP',
    why: 'Without a tls: section the Ingress only serves HTTP, so traffic (sessions, passwords, API tokens) crosses the network unencrypted between users and the cluster.',
    fix: 'spec:\n  tls:\n    - hosts: [shop.example.com]\n      secretName: shop-tls   # e.g. issued by cert-manager',
    check: perObject(['Ingress'], (o) => (asList(asObj(o.obj.spec).tls).length ? [] : [{ nodeId: o.nodeId, line: o.line('spec') }])),
  },
  {
    id: 'k8s-rbac-wildcard', format: 'kubernetes', severity: 'high', title: 'Role grants every action on every resource',
    why: 'A rule with verbs: ["*"] on resources: ["*"] is the same as cluster-admin within its scope: whoever is bound to it can read every Secret and change anything, including their own permissions.',
    fix: 'List only the resources and verbs the workload uses, e.g.\nrules:\n  - apiGroups: [""]\n    resources: [configmaps]\n    verbs: [get, list, watch]',
    check: perObject(['Role', 'ClusterRole'], (o) =>
      asList(o.obj.rules).flatMap((r, i) => {
        const ro = asObj(r)
        const all = (k: string) => asList(ro[k]).some((x) => x === '*')
        return all('verbs') && all('resources') ? [{ nodeId: o.nodeId, line: o.line('rules', i) }] : []
      }),
    ),
  },
  {
    id: 'k8s-cluster-admin-binding', format: 'kubernetes', severity: 'high', title: 'Bound to cluster-admin',
    why: 'cluster-admin can do anything in the whole cluster. Binding it to a service account means any pod running as that account (or anyone who steals its token) owns the cluster.',
    fix: 'Bind a Role (or ClusterRole) that lists only the permissions needed, and prefer a RoleBinding scoped to one namespace.',
    check: perObject(['RoleBinding', 'ClusterRoleBinding'], (o) =>
      str(asObj(o.obj.roleRef).name) === 'cluster-admin' ? [{ nodeId: o.nodeId, line: o.line('roleRef', 'name') }] : [],
    ),
  },
  {
    id: 'k8s-no-network-policy', format: 'kubernetes', severity: 'low', title: 'No NetworkPolicy covers these pods',
    why: 'Kubernetes allows all pod-to-pod traffic by default. No NetworkPolicy in the upload selects these pods for incoming traffic, so any pod in the cluster (including a compromised one in another namespace) can connect to them.',
    fix: 'Add a default-deny policy for the namespace and allow only the callers that need these pods, e.g.\napiVersion: networking.k8s.io/v1\nkind: NetworkPolicy\nmetadata: { name: web-allow-ingress }\nspec:\n  podSelector: { matchLabels: { app: web } }\n  policyTypes: [Ingress]\n  ingress:\n    - from:\n        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: ingress-nginx } }',
    check: (p) => {
      const policies = k8sObjects(p).filter((o) => o.kind === 'NetworkPolicy' && governsIngress(o.obj))
      return workloads(p).flatMap((w) => {
        // Jobs and CronJobs don't serve traffic; nothing to protect inbound
        if (w.kind === 'Job' || w.kind === 'CronJob') return []
        const labels = podLabels(w)
        const covered = policies.some((np) => nsOf(np) === nsOf(w) && selectorMatches(asObj(np.obj.spec).podSelector, labels))
        // point at the pod labels: they are what a policy's podSelector has to match
        const labelsAt = w.kind === 'Pod' ? ['metadata', 'labels'] : [...w.podAt.slice(0, -1), 'metadata', 'labels']
        return covered ? [] : [{ nodeId: w.nodeId, file: w.file, line: w.line(...labelsAt) }]
      })
    },
  },
]
