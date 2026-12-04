import { describe, expect, it } from 'vitest'
import { buildProject } from '../model/build'
import { runChecks } from './index'
import { k8sObjects, selectorMatches } from './kubernetes'
import { kubernetesSample } from '../../samples/kubernetes'

const run = (yaml: string, ruleId: string) => runChecks(buildProject([{ path: 'k8s/app.yaml', content: yaml }])).filter((f) => f.ruleId === ruleId)

/** a Deployment whose single container (and optionally pod spec) gets the extra YAML */
const deploy = (container = '', pod = '') => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: app
spec:
  selector:
    matchLabels: { app: app }
  template:
    metadata:
      labels: { app: app }
    spec:
${pod.replace(/^/gm, '      ')}
      containers:
        - name: app
          image: ghcr.io/acme/app:1.0.0
          resources:
            limits: { memory: 256Mi }
${container.replace(/^/gm, '          ')}
`
const secure = 'securityContext:\n  runAsNonRoot: true'

describe('k8s-no-probes', () => {
  it.each(['Deployment', 'StatefulSet', 'DaemonSet'])('flags a %s container without readiness on its own line', (kind) => {
    const yaml = deploy().replace('kind: Deployment', `kind: ${kind}`)
    expect(run(yaml, 'k8s-no-probes')).toMatchObject([
      { nodeId: `k8s.default.${kind}.app`, file: 'k8s/app.yaml', line: 14, severity: 'low', title: 'No readiness probe' },
    ])
  })

  it.each(['httpGet: { path: /ready, port: 8080 }', 'tcpSocket: { port: 5432 }', 'exec: { command: [cat, /tmp/ready] }'])('accepts a readiness probe using %s', (probe) => {
    expect(run(deploy(`readinessProbe:\n  ${probe}`), 'k8s-no-probes')).toEqual([])
  })

  it('does not treat a liveness or startup probe as a readiness check', () => {
    const yaml = deploy('livenessProbe: { tcpSocket: { port: 8080 } }\nstartupProbe: { tcpSocket: { port: 8080 } }')
    expect(run(yaml, 'k8s-no-probes')).toHaveLength(1)
  })

  it('treats an empty YAML readiness value as absent', () => {
    expect(run(deploy('readinessProbe:'), 'k8s-no-probes')).toHaveLength(1)
  })

  it('skips Jobs and CronJobs', () => {
    const job = deploy().replace('apps/v1', 'batch/v1').replace('kind: Deployment', 'kind: Job')
    const cron = 'apiVersion: batch/v1\nkind: CronJob\nmetadata: { name: nightly }\nspec:\n  schedule: "0 0 * * *"\n  jobTemplate:\n    spec:\n      template:\n        spec:\n          containers:\n            - name: task\n              image: busybox:1\n'
    expect(run(job, 'k8s-no-probes')).toEqual([])
    expect(run(cron, 'k8s-no-probes')).toEqual([])
  })

  it('ignores init containers and points to the unready regular container in a mixed pod', () => {
    const ready = deploy('readinessProbe: { httpGet: { path: /ready, port: 8080 } }', 'initContainers:\n  - name: setup\n    image: busybox:1')
    expect(run(ready, 'k8s-no-probes')).toEqual([])
    const yaml = `${ready}        - name: worker\n          image: ghcr.io/acme/worker:1.0.0\n`
    expect(run(yaml, 'k8s-no-probes')).toMatchObject([
      { nodeId: 'k8s.default.Deployment.app', title: 'No readiness probe (container worker)', line: yaml.split('\n').findIndex((line) => line.includes('name: worker')) + 1 },
    ])
  })
})

describe('Kubernetes sample (each hit is justified in the PR)', () => {
  it('committed Secret values, no non-root requirement, Postgres without a memory limit, web/api without a NetworkPolicy, web/Postgres without readiness probes', () => {
    expect(runChecks(buildProject(kubernetesSample)).map((f) => `${f.ruleId} ${f.nodeId}`)).toEqual([
      'k8s-secret-in-manifest k8s.shop.Secret.postgres-credentials',
      'k8s-secret-in-manifest k8s.shop.Secret.shop-tls',
      'k8s-no-network-policy k8s.shop.Deployment.api',
      'k8s-root-user k8s.shop.Deployment.api',
      'k8s-root-user k8s.shop.StatefulSet.postgres',
      'k8s-no-memory-limit k8s.shop.StatefulSet.postgres',
      'k8s-no-probes k8s.shop.StatefulSet.postgres',
      'k8s-no-network-policy k8s.shop.Deployment.web',
      'k8s-root-user k8s.shop.Deployment.web',
      'k8s-no-probes k8s.shop.Deployment.web',
    ])
  })
})

describe('object mapping', () => {
  it('maps ids like the adapter: default namespace, cluster-scoped kinds, List items, line numbers', () => {
    const p = buildProject([
      {
        path: 'all.yaml',
        content:
          'apiVersion: v1\nkind: List\nitems:\n  - apiVersion: v1\n    kind: ConfigMap\n    metadata: { name: a }\n    data: { X: "1" }\n---\napiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata: { name: r }\nrules: []\n',
      },
    ])
    expect(k8sObjects(p).map((o) => [o.nodeId, o.line('data', 'X')])).toEqual([
      ['k8s.default.ConfigMap.a', 7],
      ['k8s.ClusterRole.r', 9], // no data.X: falls back to the object's first line
    ])
  })
  it('skips Helm templates and broken YAML without throwing', () => {
    expect(runChecks(buildProject([{ path: 't.yaml', content: 'apiVersion: v1\nkind: Pod\nmetadata: { name: {{ .Values.name }} }\n' }]))).toEqual([])
    expect(() => runChecks(buildProject([{ path: 'b.yaml', content: 'apiVersion: v1\nkind: Pod\nmetadata: [\n' }]))).not.toThrow()
  })
})

describe('workload rules', () => {
  it('k8s-privileged', () => {
    expect(run(deploy(`${secure}\n  privileged: true`), 'k8s-privileged')).toMatchObject([{ severity: 'high', nodeId: 'k8s.default.Deployment.app', line: 20 }])
    expect(run(deploy(`${secure}\n  privileged: false`), 'k8s-privileged')).toEqual([])
  })
  it('k8s-host-namespace', () => {
    expect(run(deploy(secure, 'hostNetwork: true\nhostPID: true'), 'k8s-host-namespace').map((f) => f.title)).toEqual([
      "Uses the node's network namespace (hostNetwork: true)",
      "Uses the node's PID namespace (hostPID: true)",
    ])
    expect(run(deploy(secure, 'hostNetwork: false'), 'k8s-host-namespace')).toEqual([])
  })
  it('k8s-host-path: runtime socket is high, other paths medium, no hostPath no hit', () => {
    const vol = (path: string) => deploy(secure, `volumes:\n  - name: v\n    hostPath: { path: ${path} }`)
    expect(run(vol('/var/run/docker.sock'), 'k8s-host-path')).toMatchObject([{ severity: 'high', title: 'Mounts /var/run/docker.sock from the node' }])
    expect(run(vol('/'), 'k8s-host-path')).toMatchObject([{ severity: 'high' }])
    expect(run(vol('/var/log/app'), 'k8s-host-path')).toMatchObject([{ severity: 'medium' }])
    expect(run(deploy(secure, 'volumes:\n  - name: v\n    emptyDir: {}'), 'k8s-host-path')).toEqual([])
  })
  it('k8s-dangerous-capability', () => {
    expect(run(deploy(`${secure}\n  capabilities: { add: [CAP_SYS_ADMIN] }`), 'k8s-dangerous-capability')).toMatchObject([{ title: 'Dangerous capability added (SYS_ADMIN)' }])
    expect(run(deploy(`${secure}\n  capabilities: { drop: [ALL], add: [NET_BIND_SERVICE] }`), 'k8s-dangerous-capability')).toEqual([])
  })
  it('k8s-privilege-escalation (only when set to true)', () => {
    expect(run(deploy(`${secure}\n  allowPrivilegeEscalation: true`), 'k8s-privilege-escalation')).toHaveLength(1)
    expect(run(deploy(`${secure}\n  allowPrivilegeEscalation: false`), 'k8s-privilege-escalation')).toEqual([])
    expect(run(deploy(secure), 'k8s-privilege-escalation')).toEqual([])
  })
  it('k8s-root-user: runAsUser 0 is medium, nothing set is low, non-root at pod or container level is fine', () => {
    expect(run(deploy('securityContext:\n  runAsUser: 0'), 'k8s-root-user')).toMatchObject([{ severity: 'medium', title: 'Runs as root (runAsUser: 0)' }])
    expect(run(deploy(), 'k8s-root-user')).toMatchObject([{ severity: 'low' }])
    expect(run(deploy('', 'securityContext:\n  runAsNonRoot: true'), 'k8s-root-user')).toEqual([])
    expect(run(deploy('securityContext:\n  runAsUser: 1000'), 'k8s-root-user')).toEqual([])
    // the container's own setting wins over the pod's
    expect(run(deploy('securityContext:\n  runAsUser: 0', 'securityContext:\n  runAsNonRoot: true'), 'k8s-root-user')).toMatchObject([{ severity: 'medium' }])
  })
  it('k8s-no-memory-limit', () => {
    const noLimit = deploy(secure).replace('          resources:\n            limits: { memory: 256Mi }\n', '')
    expect(run(noLimit, 'k8s-no-memory-limit')).toHaveLength(1)
    expect(run(deploy(secure), 'k8s-no-memory-limit')).toEqual([])
  })
  it('k8s-image-tag', () => {
    const img = (i: string) => deploy(secure).replace('ghcr.io/acme/app:1.0.0', i)
    expect(run(img('nginx'), 'k8s-image-tag')).toMatchObject([{ title: 'Image has no tag (means :latest)' }])
    expect(run(img('nginx:latest'), 'k8s-image-tag')).toMatchObject([{ title: 'Image uses :latest' }])
    for (const ok of ['nginx:1.27', 'nginx@sha256:abc', 'localhost:5000/app:2']) expect(run(img(ok), 'k8s-image-tag'), ok).toEqual([])
  })
  it('k8s-plaintext-secret-env: literals flag, valueFrom and references do not', () => {
    const env = (e: string) => deploy(`${secure}\nenv:\n${e.replace(/^/gm, '  ')}`)
    expect(run(env('- name: DB_PASSWORD\n  value: hunter2'), 'k8s-plaintext-secret-env')).toMatchObject([{ title: 'Plain-text secret in DB_PASSWORD' }])
    expect(run(env('- name: DATABASE_URL\n  value: postgres://u:hunter2@db/x'), 'k8s-plaintext-secret-env')).toMatchObject([{ title: 'Password inside DATABASE_URL URL' }])
    expect(run(env('- name: DB_PASSWORD\n  valueFrom: { secretKeyRef: { name: db, key: pw } }'), 'k8s-plaintext-secret-env')).toEqual([])
    expect(run(env('- name: DB_PASSWORD\n  value: $(FROM_OTHER_VAR)\n- name: LOG_LEVEL\n  value: info'), 'k8s-plaintext-secret-env')).toEqual([])
  })
  it('covers CronJob, Pod and init containers', () => {
    const cron = 'apiVersion: batch/v1\nkind: CronJob\nmetadata: { name: c }\nspec:\n  schedule: "* * * * *"\n  jobTemplate:\n    spec:\n      template:\n        spec:\n          containers:\n            - name: c\n              image: busybox:1\n              securityContext: { privileged: true }\n'
    expect(run(cron, 'k8s-privileged')).toMatchObject([{ nodeId: 'k8s.default.CronJob.c' }])
    const pod = 'apiVersion: v1\nkind: Pod\nmetadata: { name: p }\nspec:\n  initContainers:\n    - name: init\n      image: busybox:1\n      securityContext: { privileged: true }\n  containers:\n    - name: main\n      image: busybox:1\n'
    expect(run(pod, 'k8s-privileged')).toMatchObject([{ nodeId: 'k8s.default.Pod.p', title: 'Privileged container (container init)' }])
  })
})

describe('object rules', () => {
  it('k8s-secret-in-manifest', () => {
    expect(run('apiVersion: v1\nkind: Secret\nmetadata: { name: s }\nstringData:\n  password: hunter2\n', 'k8s-secret-in-manifest')).toMatchObject([{ line: 5, title: 'Secret values committed in the manifest (password)' }])
    expect(run('apiVersion: v1\nkind: Secret\nmetadata: { name: s }\ntype: kubernetes.io/service-account-token\n', 'k8s-secret-in-manifest')).toEqual([])
  })
  it('k8s-secret-in-configmap', () => {
    expect(run('apiVersion: v1\nkind: ConfigMap\nmetadata: { name: c }\ndata:\n  API_TOKEN: abc123\n  LOG_LEVEL: info\n', 'k8s-secret-in-configmap')).toMatchObject([{ title: 'Secret stored in a ConfigMap (API_TOKEN)' }])
    expect(run('apiVersion: v1\nkind: ConfigMap\nmetadata: { name: c }\ndata:\n  TOKEN_TTL: "3600"\n  LOG_LEVEL: info\n', 'k8s-secret-in-configmap')).toEqual([])
  })
  it('k8s-db-exposed: database ports on NodePort / LoadBalancer only', () => {
    const svc = (type: string, port: number) => `apiVersion: v1\nkind: Service\nmetadata: { name: db }\nspec:\n  type: ${type}\n  selector: { app: db }\n  ports:\n    - port: ${port}\n`
    expect(run(svc('LoadBalancer', 5432), 'k8s-db-exposed')).toMatchObject([{ title: 'Database port 5432 exposed outside the cluster (LoadBalancer)' }])
    expect(run(svc('NodePort', 6379), 'k8s-db-exposed')).toHaveLength(1)
    expect(run(svc('ClusterIP', 5432), 'k8s-db-exposed')).toEqual([])
    expect(run(svc('LoadBalancer', 443), 'k8s-db-exposed')).toEqual([])
  })
  it('k8s-ingress-no-tls', () => {
    const ing = (tls: string) => `apiVersion: networking.k8s.io/v1\nkind: Ingress\nmetadata: { name: i }\nspec:\n${tls}  rules:\n    - host: a.example.com\n`
    expect(run(ing(''), 'k8s-ingress-no-tls')).toHaveLength(1)
    expect(run(ing('  tls:\n    - hosts: [a.example.com]\n      secretName: a-tls\n'), 'k8s-ingress-no-tls')).toEqual([])
  })
  it('k8s-rbac-wildcard', () => {
    const role = (verbs: string, res: string) => `apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata: { name: r }\nrules:\n  - apiGroups: ["*"]\n    resources: ${res}\n    verbs: ${verbs}\n`
    expect(run(role('["*"]', '["*"]'), 'k8s-rbac-wildcard')).toMatchObject([{ nodeId: 'k8s.ClusterRole.r', severity: 'high' }])
    expect(run(role('[get, list]', '["*"]'), 'k8s-rbac-wildcard')).toEqual([])
    expect(run(role('["*"]', '[configmaps]'), 'k8s-rbac-wildcard')).toEqual([])
  })
  it('k8s-cluster-admin-binding', () => {
    const b = (role: string) =>
      `apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRoleBinding\nmetadata: { name: b }\nroleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: ${role} }\nsubjects:\n  - kind: ServiceAccount\n    name: ci\n    namespace: tools\n`
    expect(run(b('cluster-admin'), 'k8s-cluster-admin-binding')).toMatchObject([{ nodeId: 'k8s.ClusterRoleBinding.b', severity: 'high' }])
    expect(run(b('view'), 'k8s-cluster-admin-binding')).toEqual([])
  })
})

describe('k8s-no-network-policy', () => {
  const np = (sel: string, extra = '', ns = '') =>
    `---\napiVersion: networking.k8s.io/v1\nkind: NetworkPolicy\nmetadata: { name: np${ns ? `, namespace: ${ns}` : ''} }\nspec:\n  podSelector: ${sel}\n${extra}`
  const withPolicy = (policy: string) => run(deploy(secure) + policy, 'k8s-no-network-policy')
  it('flags a workload no policy selects, on its pod labels line', () => {
    expect(run(deploy(secure), 'k8s-no-network-policy')).toMatchObject([{ nodeId: 'k8s.default.Deployment.app', severity: 'low', line: 10 }])
  })
  it('a matching policy, or an empty podSelector (whole namespace), covers it', () => {
    expect(withPolicy(np('{ matchLabels: { app: app } }'))).toEqual([])
    expect(withPolicy(np('{}'))).toEqual([])
    expect(withPolicy(np('{ matchExpressions: [{ key: app, operator: In, values: [app, other] }] }'))).toEqual([])
  })
  it('does not count policies for other pods, other namespaces, or egress-only policies', () => {
    expect(withPolicy(np('{ matchLabels: { app: db } }'))).toHaveLength(1)
    expect(withPolicy(np('{}', '', 'other'))).toHaveLength(1)
    expect(withPolicy(np('{}', '  policyTypes: [Egress]\n'))).toHaveLength(1)
  })
  it('skips Jobs and CronJobs (they serve no traffic)', () => {
    const job = 'apiVersion: batch/v1\nkind: Job\nmetadata: { name: j }\nspec:\n  template:\n    spec:\n      containers:\n        - name: j\n          image: busybox:1\n'
    expect(run(job, 'k8s-no-network-policy')).toEqual([])
  })
})

describe('selectorMatches', () => {
  const labels = { app: 'web', tier: 'front' }
  it('matchLabels and every matchExpressions operator', () => {
    expect(selectorMatches({}, labels)).toBe(true)
    expect(selectorMatches({ matchLabels: { app: 'web' } }, labels)).toBe(true)
    expect(selectorMatches({ matchLabels: { app: 'api' } }, labels)).toBe(false)
    expect(selectorMatches({ matchExpressions: [{ key: 'tier', operator: 'NotIn', values: ['back'] }] }, labels)).toBe(true)
    expect(selectorMatches({ matchExpressions: [{ key: 'tier', operator: 'Exists' }] }, labels)).toBe(true)
    expect(selectorMatches({ matchExpressions: [{ key: 'tier', operator: 'DoesNotExist' }] }, labels)).toBe(false)
    expect(selectorMatches({ matchExpressions: [{ key: 'tier', operator: 'Weird' }] }, labels)).toBe(false)
    // both parts must hold
    expect(selectorMatches({ matchLabels: { app: 'web' }, matchExpressions: [{ key: 'tier', operator: 'In', values: ['back'] }] }, labels)).toBe(false)
  })
})
