import { describe, expect, it } from 'vitest'
import { buildProject, nodeLabel, type SourceFile } from '../model/build'
import { maskLine, maskSnippet } from '../model/mask'
import { detectFormat } from './detect'
import { selectorMatches } from './kubernetes'

const k8s = (content: string, path = 'app.yaml', extra: SourceFile[] = []) => buildProject([{ path, content }, ...extra])
const deps = (p: ReturnType<typeof buildProject>, id: string) => p.nodes.get(id)?.deps.map((d) => d.target) ?? []
const deploy = (name: string, labels = `app: ${name}`, podSpec = '') => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
spec:
  selector:
    matchLabels: { ${labels} }
  template:
    metadata:
      labels: { ${labels} }
    spec:
      containers:
        - name: main
          image: nginx:1.27
${podSpec}`

describe('detectFormat: Kubernetes', () => {
  const d = (path: string, content: string) => detectFormat({ path, content })
  it('claims manifests, including multi-document files and Lists', () => {
    expect(d('deploy.yaml', deploy('web'))).toBe('kubernetes')
    expect(d('all.yml', `---\n# comment\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: a\n---\napiVersion: v1\nkind: Secret\n`)).toBe('kubernetes')
    expect(d('list.yaml', 'apiVersion: v1\nkind: List\nitems: []\n')).toBe('kubernetes')
    expect(d('chart/templates/deploy.yaml', 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ .Release.Name }}\n')).toBe('kubernetes')
    // Helm charts and Kustomize files are claimed for the renderers
    expect(d('chart/Chart.yaml', 'apiVersion: v2\nname: shop\nversion: 0.1.0\n')).toBe('kubernetes')
    expect(d('chart/templates/_helpers.tpl', '{{ define "x" }}x{{ end }}')).toBe('kubernetes')
    expect(d('chart/templates/cm.yaml', '{{- if .Values.on }}\n{{ include "cm" . }}\n{{- end }}\n')).toBe('kubernetes')
    expect(d('kustomization.yaml', 'apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources: [a.yaml]\n')).toBe('kubernetes')
    expect(d('overlays/prod/Kustomization', 'resources: [../../base]\n')).toBe('kubernetes')
  })
  it('leaves other YAML alone', () => {
    expect(d('compose.yaml', 'services:\n  a:\n    image: nginx\n')).toBe('compose')
    expect(d('stack.yaml', 'services:\n  a:\n    image: nginx\n')).toBe('compose')
    expect(d('.github/workflows/ci.yml', 'name: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n')).toBe('github-actions')
    expect(d('.gitlab-ci.yml', 'stages: [test]\ntest:\n  script: npm test\n')).toBeUndefined()
    expect(d('chart/values.yaml', 'replicaCount: 2\nimage:\n  repository: nginx\n')).toBeUndefined()
    // values files are never Compose, even with a top-level services: key
    expect(d('chart/values-prod.yaml', 'services:\n  api:\n    port: 80\n')).toBeUndefined()
    expect(d('kubeconfig.yaml', 'apiVersion: v1\nkind: Config\nclusters: []\nusers: []\n')).toBeUndefined()
    expect(d('skaffold.yaml', 'apiVersion: skaffold/v4beta6\nkind: Config\n')).toBeUndefined()
    expect(d('openapi.yaml', 'openapi: 3.0.0\ninfo:\n  title: x\n')).toBeUndefined()
  })
})

describe('Kubernetes adapter: odd input never crashes', () => {
  it.each([
    ['empty file', ''],
    ['`---` only', '---\n---\n'],
    ['comments only', '# nothing here\n---\n# still nothing\n'],
  ])('%s → no nodes, no errors', (_, y) => {
    const p = k8s(`apiVersion: v1\nkind: Namespace\nmetadata:\n  name: x\n`, 'ns.yaml', [{ path: 'b.yaml', content: `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\n---\n${y}` }])
    expect(p.errors).toEqual([])
    expect(p.nodes.size).toBe(2)
  })

  it('reports a missing metadata.name and keeps the rest', () => {
    const p = k8s(`apiVersion: v1\nkind: ConfigMap\ndata: {}\n---\n${deploy('web')}`)
    expect(p.errors).toEqual([{ file: 'app.yaml', line: 1, message: 'ConfigMap without metadata.name: skipped (kubectl apply would reject it).' }])
    expect(p.nodes.has('k8s.default.Deployment.web')).toBe(true)
  })

  it('reports malformed YAML as an error, not a crash', () => {
    const p = k8s(`apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: a\n  labels: [unclosed\n---\napiVersion: v1\nkind: Secret\nmetadata:\n  name: ok\n`)
    expect(p.errors.length).toBeGreaterThan(0)
    expect(p.nodes.has('k8s.default.Secret.ok')).toBe(true)
  })

  it('reports documents that are not objects or lack kind', () => {
    const p = k8s(`apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: a\n---\n- just\n- a list\n---\napiVersion: v1\nmetadata:\n  name: b\n`)
    expect(p.nodes.size).toBe(1)
    expect(p.errors.map((e) => e.line)).toEqual([6, 9])
  })

  it('reads `kind: List` items with their own line numbers', () => {
    const p = k8s(`apiVersion: v1\nkind: List\nitems:\n  - apiVersion: v1\n    kind: ConfigMap\n    metadata:\n      name: a\n  - apiVersion: v1\n    kind: ConfigMap\n    metadata:\n      name: b\n  - 42\n`)
    expect([...p.nodes.keys()].sort()).toEqual(['k8s.default.ConfigMap.a', 'k8s.default.ConfigMap.b'])
    expect(p.nodes.get('k8s.default.ConfigMap.b')?.line).toBe(8)
    expect(p.errors).toHaveLength(1)
  })

  it('reports Helm templates instead of misreading them', () => {
    const p = k8s('apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ include "shop.fullname" . }}\n', 'chart/templates/deploy.yaml')
    expect(p.nodes.size).toBe(0)
    expect(p.errors[0]).toMatchObject({ line: 4 })
    expect(p.errors[0].message).toMatch(/Helm template outside a chart/)
  })

  it('flags duplicates and odd shapes in specs', () => {
    const p = k8s(`${deploy('web')}---\n${deploy('web')}---\napiVersion: v1\nkind: Service\nmetadata:\n  name: s\nspec:\n  selector: app\n  ports: 80\n`)
    expect(p.errors.some((e) => /Duplicate Deployment "web"/.test(e.message))).toBe(true)
    expect(p.nodes.has('k8s.default.Service.s')).toBe(true)
  })
})

describe('Kubernetes adapter: references', () => {
  it('matches Service selectors against pod template labels, per namespace', () => {
    const p = k8s(`${deploy('web', 'app: web, tier: fe')}---\n${deploy('other', 'app: other')}---\napiVersion: v1\nkind: Service\nmetadata:\n  name: web\nspec:\n  selector: { app: web }\n`)
    expect(deps(p, 'k8s.default.Service.web')).toEqual(['k8s.default.Deployment.web'])
    expect(nodeLabel(p, 'k8s.default.Service.web')).toBe('Service web')
  })

  it('follows env, envFrom, volumes, imagePullSecrets, serviceAccountName and PVCs', () => {
    const pod = `      serviceAccountName: runner
      imagePullSecrets: [{ name: regcred }]
      volumes:
        - name: cfg
          configMap: { name: files }
        - name: data
          persistentVolumeClaim: { claimName: uploads }
        - name: proj
          projected:
            sources: [{ secret: { name: proj-secret } }]
`
    const y = deploy('app', 'app: app', pod).replace('          image: nginx:1.27\n', '          image: nginx:1.27\n          env:\n            - name: TOKEN\n              valueFrom: { secretKeyRef: { name: tok, key: t } }\n          envFrom: [{ configMapRef: { name: env } }]\n')
    const p = k8s(y)
    expect(p.unresolved.map((u) => u.ref.split(' (')[0]).sort()).toEqual(['ConfigMap "env"', 'ConfigMap "files"', 'PersistentVolumeClaim "uploads"', 'Secret "proj-secret"', 'Secret "regcred"', 'Secret "tok"', 'ServiceAccount "runner"'])
    const defs = ['ConfigMap', 'env', 'ConfigMap', 'files', 'PersistentVolumeClaim', 'uploads', 'Secret', 'proj-secret', 'Secret', 'regcred', 'Secret', 'tok', 'ServiceAccount', 'runner']
    let extra = ''
    for (let i = 0; i < defs.length; i += 2) extra += `---\napiVersion: v1\nkind: ${defs[i]}\nmetadata:\n  name: ${defs[i + 1]}\n`
    const q = k8s(y + extra)
    expect(q.unresolved).toEqual([])
    expect(deps(q, 'k8s.default.Deployment.app').length).toBe(7)
    expect(q.nodes.get('k8s.default.Deployment.app')?.wave).toBe(1)
  })

  it('nests objects in a namespace that is not in the upload', () => {
    const p = k8s(deploy('web').replace('  name: web\n', '  name: web\n  namespace: shop\n'))
    expect(p.nodes.get('k8s.Namespace.shop')?.creatable).toBe(false)
    expect(deps(p, 'k8s.shop.Deployment.web')).toContain('k8s.Namespace.shop')
  })

  it('links custom resources to their CRD, RBAC bindings to roles and accounts', () => {
    const p = k8s(`apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: widgets.example.com
spec:
  group: example.com
  scope: Namespaced
  names: { kind: Widget, plural: widgets }
---
apiVersion: example.com/v1
kind: Widget
metadata:
  name: w
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: bot
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: reader
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: bot-reads
roleRef: { kind: ClusterRole, name: reader, apiGroup: rbac.authorization.k8s.io }
subjects: [{ kind: ServiceAccount, name: bot }]
`)
    expect(p.errors).toEqual([])
    expect(deps(p, 'k8s.default.Widget.w')).toContain('k8s.CustomResourceDefinition.widgets.example.com')
    expect(p.nodes.get('k8s.default.Widget.w')?.icon).toBe('Braces')
    expect(deps(p, 'k8s.default.RoleBinding.bot-reads')).toEqual(expect.arrayContaining(['k8s.ClusterRole.reader', 'k8s.default.ServiceAccount.bot']))
  })

  it('selector expressions', () => {
    expect(selectorMatches({ matchLabels: { app: 'a' }, matchExpressions: [{ key: 'tier', operator: 'In', values: ['fe', 'be'] }] }, { app: 'a', tier: 'fe' })).toBe(true)
    expect(selectorMatches({ matchExpressions: [{ key: 'tier', operator: 'DoesNotExist' }] }, { tier: 'fe' })).toBe(false)
    expect(selectorMatches({ app: 'a' }, { app: 'b' })).toBe(false)
  })
})

describe('Kubernetes adapter: secrets stay hidden', () => {
  const y = `apiVersion: v1
kind: Secret
metadata:
  name: s
  annotations:
    kubectl.kubernetes.io/last-applied-configuration: '{"data":{"password":"aHVudGVyMg=="}}'
data:
  password: aHVudGVyMg==
  cert: |
    line-one
    line-two
---
${deploy('app').replace('          image: nginx:1.27\n', '          image: nginx:1.27\n          env:\n            - name: DB_PASSWORD\n              value: hunter2\n            - name: LOG_LEVEL\n              value: debug\n')}`
  const p = k8s(y)
  const secret = p.nodes.get('k8s.default.Secret.s')!
  const app = p.nodes.get('k8s.default.Deployment.app')!

  it('masks values in attributes', () => {
    const all = [...secret.attributes, ...app.attributes].map((a) => a.expr).join(' ')
    expect(all).not.toMatch(/hunter2|aHVudGVyMg|line-one/)
    expect(all).toContain('debug')
  })

  it('masks the source lines holding them', () => {
    expect(secret.maskLines).toEqual([6, 8, 9, 10, 11])
    const src = y.split('\n')
    const shown = maskSnippet(src.slice(secret.line - 1, secret.endLine).join('\n'), secret.line, secret.maskLines)
    expect(shown).not.toMatch(/hunter2|aHVudGVyMg|line-one|line-two/)
    expect(shown).toContain('password: ••••')
    const appShown = maskSnippet(src.slice(app.line - 1, app.endLine).join('\n'), app.line, app.maskLines)
    expect(appShown).not.toContain('hunter2')
    expect(appShown).toContain('value: debug')
  })

  it('maskLine keeps keys and block-scalar headers', () => {
    expect(maskLine('  tls.key: abc')).toBe('  tls.key: ••••')
    expect(maskLine('    - value: x')).toBe('    - value: ••••')
    expect(maskLine('  cert: |')).toBe('  cert: |')
    expect(maskLine('    raw-continuation')).toBe('    ••••')
  })
})
