import { describe, expect, it } from 'vitest'
import { parseAllDocuments } from 'yaml'
import { renderKustomize } from './kustomize'
import { buildProject, type SourceFile } from '../model/build'
import { runChecks } from '../checks'
import { kustomizeSample } from '../../samples/kustomize'

type Obj = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const files = (o: Record<string, string>): SourceFile[] => Object.entries(o).map(([path, content]) => ({ path, content }))
/** render and return the objects of the (single) output, keyed `Kind/name` */
function build(o: Record<string, string>, root?: string) {
  const r = renderKustomize(files(o), root)
  const objs: Obj[] = r.files.flatMap((f) => parseAllDocuments(f.content).map((d) => d.toJS() as Obj))
  const by = (kind: string, name?: string) => objs.find((x) => x.kind === kind && (name === undefined || x.metadata.name === name))
  return { r, objs, by, names: objs.map((x) => `${x.kind}/${x.metadata.name}`) }
}

const deploy = (name: string, extra = '') => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
spec:
  selector:
    matchLabels: { app: ${name} }
  template:
    metadata:
      labels: { app: ${name} }
    spec:
      containers:
        - name: ${name}
          image: nginx:1.27
${extra}`
const cm = (name: string) => `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: ${name}\ndata:\n  a: "1"\n`
const svc = (name: string) => `apiVersion: v1\nkind: Service\nmetadata:\n  name: ${name}\nspec:\n  selector: { app: ${name} }\n  ports: [{ port: 80 }]\n`

describe('Kustomize: resources', () => {
  it('reads files and nested kustomization folders, recursively', () => {
    const { names, r } = build({
      'app/kustomization.yaml': 'resources:\n  - deploy.yaml\n  - ../shared\n',
      'app/deploy.yaml': deploy('web'),
      'shared/kustomization.yaml': 'resources: [cm.yaml, ../more]\n',
      'shared/cm.yaml': cm('settings'),
      'more/kustomization.yml': 'resources: [svc.yaml]\n',
      'more/svc.yaml': svc('web'),
    })
    expect(r.errors).toEqual([])
    expect(names).toEqual(['Deployment/web', 'ConfigMap/settings', 'Service/web'])
    expect(r.roots).toEqual(['app'])
    expect(r.files[0].path).toBe('app/rendered/kustomize-build.yaml')
    expect(r.files[0].content).toMatch(/^# Source: app\/deploy\.yaml\n/)
  })

  it('supports legacy bases, an extension-less Kustomization and kind: List', () => {
    const { names } = build({
      'o/Kustomization': 'bases: [../b]\n',
      'b/kustomization.yaml': 'resources: [list.yaml]\n',
      'b/list.yaml': `apiVersion: v1\nkind: List\nitems:\n  - ${JSON.stringify({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'x' } })}\n`,
    })
    expect(names).toEqual(['ConfigMap/x'])
  })

  it('reports cycles, missing files, folders without a kustomization and remote resources', () => {
    const { r } = build({
      'a/kustomization.yaml': 'resources:\n  - ../b\n  - nope.yaml\n  - ../plain\n  - github.com/org/repo//deploy?ref=v1\n',
      'b/kustomization.yaml': 'resources: [../c]\n',
      'c/kustomization.yaml': 'resources: [../b]\n',
      'plain/x.yaml': cm('x'),
    })
    const msgs = r.errors.map((e) => e.message)
    expect(msgs.some((m) => /cycle: a → b → c → b/.test(m))).toBe(true)
    expect(msgs).toContain('"nope.yaml" was not found in the upload: skipped.')
    expect(msgs).toContain('"../plain" is a folder without a kustomization.yaml: skipped.')
    expect(msgs.some((m) => /Remote resource .* isn't fetched/.test(m))).toBe(true)
    expect(r.errors.find((e) => /nope/.test(e.message))).toMatchObject({ file: 'a/kustomization.yaml', line: 1 })
  })

  it('reports broken YAML and unsupported fields without crashing', () => {
    const { r } = build({ 'kustomization.yaml': 'resources: [a.yaml]\nhelmCharts:\n  - name: x\n', 'a.yaml': 'kind: [\n' })
    expect(r.errors.some((e) => e.file === 'a.yaml')).toBe(true)
    expect(r.errors.some((e) => /"helmCharts" isn't supported/.test(e.message) && e.line === 2)).toBe(true)
    expect(renderKustomize(files({ 'kustomization.yaml': 'resources: [\n' })).errors[0].file).toBe('kustomization.yaml')
  })
})

describe('Kustomize: transformers', () => {
  const base = {
    'kustomization.yaml': '',
    'deploy.yaml': deploy(
      'api',
      `          envFrom:
            - configMapRef: { name: cfg }
            - secretRef: { name: creds }
          env:
            - name: A
              valueFrom: { configMapKeyRef: { name: cfg, key: a } }
            - name: B
              valueFrom: { secretKeyRef: { name: creds, key: b } }
      volumes:
        - name: v1
          configMap: { name: cfg }
        - name: v2
          secret: { secretName: creds }
        - name: v3
          persistentVolumeClaim: { claimName: data }
        - name: v4
          projected:
            sources:
              - configMap: { name: cfg }
              - secret: { name: creds }
      imagePullSecrets: [{ name: creds }]
      serviceAccountName: runner
`,
    ),
    'more.yaml': [
      cm('cfg'),
      'apiVersion: v1\nkind: Secret\nmetadata:\n  name: creds\n',
      'apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata:\n  name: data\n',
      'apiVersion: v1\nkind: ServiceAccount\nmetadata:\n  name: runner\n',
      svc('api'),
      `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata: { name: web }
spec:
  tls: [{ secretName: creds }]
  defaultBackend: { service: { name: api, port: { number: 80 } } }
  rules:
    - http:
        paths:
          - path: /
            backend: { service: { name: api, port: { number: 80 } } }
`,
      'apiVersion: autoscaling/v2\nkind: HorizontalPodAutoscaler\nmetadata:\n  name: api\nspec:\n  scaleTargetRef: { apiVersion: apps/v1, kind: Deployment, name: api }\n',
      'apiVersion: rbac.authorization.k8s.io/v1\nkind: RoleBinding\nmetadata:\n  name: rb\nroleRef: { kind: Role, name: reader }\nsubjects:\n  - kind: ServiceAccount\n    name: runner\n',
      'apiVersion: rbac.authorization.k8s.io/v1\nkind: Role\nmetadata:\n  name: reader\n',
      'apiVersion: apps/v1\nkind: StatefulSet\nmetadata:\n  name: db\nspec:\n  serviceName: api\n  template:\n    spec:\n      containers: [{ name: db, image: postgres:16 }]\n',
      'apiVersion: v1\nkind: Namespace\nmetadata:\n  name: team\n',
      'apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata:\n  name: viewer\n',
    ].join('---\n'),
  }
  const k = (body: string) => ({ ...base, 'kustomization.yaml': `resources: [deploy.yaml, more.yaml]\n${body}` })

  it('namePrefix / nameSuffix rename objects and every documented reference', () => {
    const { by, r } = build(k('namePrefix: p-\nnameSuffix: -s\n'))
    expect(r.errors).toEqual([])
    const d = by('Deployment')!
    expect(d.metadata.name).toBe('p-api-s')
    const c = d.spec.template.spec
    expect(c.containers[0].envFrom).toEqual([{ configMapRef: { name: 'p-cfg-s' } }, { secretRef: { name: 'p-creds-s' } }])
    expect(c.containers[0].env.map((e: Obj) => (e.valueFrom.configMapKeyRef ?? e.valueFrom.secretKeyRef).name)).toEqual(['p-cfg-s', 'p-creds-s'])
    expect(c.volumes.map((v: Obj) => v.configMap?.name ?? v.secret?.secretName ?? v.persistentVolumeClaim?.claimName ?? v.projected.sources.map((s: Obj) => (s.configMap ?? s.secret).name).join())).toEqual([
      'p-cfg-s', 'p-creds-s', 'p-data-s', 'p-cfg-s,p-creds-s',
    ])
    expect(c.imagePullSecrets).toEqual([{ name: 'p-creds-s' }])
    expect(c.serviceAccountName).toBe('p-runner-s')
    const ing = by('Ingress')!
    expect(ing.spec.tls[0].secretName).toBe('p-creds-s')
    expect(ing.spec.defaultBackend.service.name).toBe('p-api-s')
    expect(ing.spec.rules[0].http.paths[0].backend.service.name).toBe('p-api-s')
    expect(by('HorizontalPodAutoscaler')!.spec.scaleTargetRef.name).toBe('p-api-s')
    expect(by('RoleBinding')!.roleRef.name).toBe('p-reader-s')
    expect(by('RoleBinding')!.subjects[0].name).toBe('p-runner-s')
    expect(by('StatefulSet')!.spec.serviceName).toBe('p-api-s')
    // namespaces keep their names
    expect(by('Namespace')!.metadata.name).toBe('team')
  })

  it('namespace goes on namespaced objects only, and on ServiceAccount subjects', () => {
    const { by } = build(k('namespace: shop\n'))
    expect(by('Deployment')!.metadata.namespace).toBe('shop')
    expect(by('Namespace')!.metadata.namespace).toBeUndefined()
    expect(by('ClusterRole')!.metadata.namespace).toBeUndefined()
    expect(by('RoleBinding')!.subjects[0].namespace).toBe('shop')
  })

  it('commonLabels reach metadata, pod templates and selectors; labels only where asked', () => {
    const { by } = build(k('commonLabels:\n  team: x\nlabels:\n  - pairs: { tier: web }\n  - pairs: { t2: y }\n    includeTemplates: true\n'))
    const d = by('Deployment')!
    expect(d.metadata.labels).toEqual({ team: 'x', tier: 'web', t2: 'y' })
    expect(d.spec.selector.matchLabels).toEqual({ app: 'api', team: 'x' })
    expect(d.spec.template.metadata.labels).toEqual({ app: 'api', team: 'x', t2: 'y' })
    expect(by('Service')!.spec.selector).toEqual({ app: 'api', team: 'x' })
    expect(by('StatefulSet')!.spec.selector.matchLabels).toEqual({ team: 'x' })
  })

  it('commonAnnotations reach metadata and pod templates', () => {
    const { by } = build(k('commonAnnotations:\n  owner: me\n'))
    expect(by('Deployment')!.metadata.annotations).toEqual({ owner: 'me' })
    expect(by('Deployment')!.spec.template.metadata.annotations).toEqual({ owner: 'me' })
    expect(by('ConfigMap')!.metadata.annotations).toEqual({ owner: 'me' })
  })

  it('images: newName, newTag and digest', () => {
    expect(build(k('images:\n  - name: nginx\n    newTag: "1.28"\n')).by('Deployment')!.spec.template.spec.containers[0].image).toBe('nginx:1.28')
    expect(build(k('images:\n  - name: nginx\n    newName: reg.io/nginx\n')).by('Deployment')!.spec.template.spec.containers[0].image).toBe('reg.io/nginx:1.27')
    expect(build(k('images:\n  - name: nginx\n    digest: sha256:abc\n')).by('Deployment')!.spec.template.spec.containers[0].image).toBe('nginx@sha256:abc')
    // other images are untouched
    expect(build(k('images:\n  - name: nginx\n    newTag: x\n')).by('StatefulSet')!.spec.template.spec.containers[0].image).toBe('postgres:16')
  })

  it('replicas set spec.replicas by name (also after a prefix), and report unknown names', () => {
    const { by, r } = build(k('namePrefix: p-\nreplicas:\n  - name: api\n    count: 5\n  - name: ghost\n    count: 1\n'))
    expect(by('Deployment')!.spec.replicas).toBe(5)
    expect(r.errors.map((e) => e.message)).toEqual(['replicas: no Deployment / StatefulSet named "ghost".'])
  })
})

describe('Kustomize: generators', () => {
  it('configMapGenerator: literals, envs and files, with a hash suffix that references follow', () => {
    const { by, r } = build({
      'kustomization.yaml': `resources: [d.yaml]
configMapGenerator:
  - name: cfg
    literals: [A=1, 'B="two words"']
    envs: [app.env]
    files: [nginx.conf, custom=other.properties, missing.txt]
`,
      'd.yaml': deploy('web', '          envFrom: [{ configMapRef: { name: cfg } }]\n'),
      'app.env': '# comment\nC=3\n\nD=4\n',
      'nginx.conf': 'server {}\n',
      'other.properties': 'x=y\n',
    })
    const c = by('ConfigMap')!
    expect(c.metadata.name).toMatch(/^cfg-[a-z0-9]{10}$/)
    expect(c.data).toEqual({ A: '1', B: 'two words', C: '3', D: '4', 'nginx.conf': 'server {}\n', custom: 'x=y\n', 'missing.txt': '' })
    expect(by('Deployment')!.spec.template.spec.containers[0].envFrom[0].configMapRef.name).toBe(c.metadata.name)
    expect(r.errors.map((e) => e.message)).toEqual(['ConfigMap generator "cfg": file "missing.txt" was not found in the upload; the key "missing.txt" is empty here.'])
    // the files a generator reads are inputs, not manifests
    expect([...r.consumed].sort()).toEqual(['app.env', 'd.yaml', 'kustomization.yaml', 'nginx.conf', 'other.properties'])
  })

  it('the hash follows kustomize: same content → same suffix, different content → different', () => {
    const one = (lit: string) => build({ 'kustomization.yaml': `configMapGenerator:\n  - name: c\n    literals: [${lit}]\n` }).by('ConfigMap')!.metadata.name
    expect(one('a=1')).toBe(one('a=1'))
    expect(one('a=1')).not.toBe(one('a=2'))
    // kustomize's encoding swaps 0/1/3/a/e for g/h/k/m/t
    expect(one('a=1')).not.toMatch(/-[^-]*[013ae][^-]*$/)
  })

  it('secretGenerator base64-encodes; options disable the hash and add labels; immutable', () => {
    const { by } = build({
      'kustomization.yaml': `generatorOptions:
  disableNameSuffixHash: true
  labels: { gen: "yes" }
secretGenerator:
  - name: s
    type: kubernetes.io/basic-auth
    literals: [username=admin, password=héllo]
    options: { immutable: true }
`,
    })
    const s = by('Secret')!
    expect(s.metadata).toEqual({ name: 's', labels: { gen: 'yes' } })
    expect(s.type).toBe('kubernetes.io/basic-auth')
    expect(s.immutable).toBe(true)
    expect(s.data).toEqual({ username: 'YWRtaW4=', password: 'aMOpbGxv' })
  })

  it('behavior merge / replace change the base generator; create conflicts are reported', () => {
    const baseK = 'configMapGenerator:\n  - name: cfg\n    literals: [A=1, B=2]\n'
    const merged = build({
      'base/kustomization.yaml': baseK,
      'o/kustomization.yaml': 'namePrefix: o-\nresources: [../base]\nconfigMapGenerator:\n  - name: cfg\n    behavior: merge\n    literals: [B=3, C=4]\n',
    }).by('ConfigMap')!
    expect(merged.data).toEqual({ A: '1', B: '3', C: '4' })
    expect(merged.metadata.name).toMatch(/^o-cfg-[a-z0-9]{10}$/)
    const replaced = build({
      'base/kustomization.yaml': baseK,
      'o/kustomization.yaml': 'resources: [../base]\nconfigMapGenerator:\n  - name: cfg\n    behavior: replace\n    literals: [Z=9]\n',
    }).by('ConfigMap')!
    expect(replaced.data).toEqual({ Z: '9' })
    const dup = build({ 'base/kustomization.yaml': baseK, 'o/kustomization.yaml': 'resources: [../base]\nconfigMapGenerator:\n  - name: cfg\n    literals: [Z=9]\n' })
    expect(dup.objs.length).toBe(1)
    expect(dup.r.errors[0].message).toMatch(/already exists/)
    const orphan = build({ 'kustomization.yaml': 'configMapGenerator:\n  - name: x\n    behavior: merge\n    literals: [A=1]\n' })
    expect(orphan.r.errors[0].message).toMatch(/behavior: merge, but no ConfigMap/)
  })
})

describe('Kustomize: patches', () => {
  const base = { 'base/kustomization.yaml': 'resources: [d.yaml, cm.yaml]\n', 'base/d.yaml': deploy('web', '          env: [{ name: A, value: "1" }]\n'), 'base/cm.yaml': cm('cfg') }

  it('patchesStrategicMerge (file and inline) merges containers and env by name', () => {
    const { by, r } = build({
      ...base,
      'o/kustomization.yaml': `resources: [../base]
patchesStrategicMerge:
  - p.yaml
  - |-
    apiVersion: v1
    kind: ConfigMap
    metadata:
      name: cfg
    data:
      a: null
      b: "2"
`,
      'o/p.yaml': `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  replicas: 3
  template:
    spec:
      containers:
        - name: web
          env: [{ name: B, value: "2" }]
        - name: sidecar
          image: envoy:1
`,
    })
    expect(r.errors).toEqual([])
    const d = by('Deployment')!
    expect(d.spec.replicas).toBe(3)
    expect(d.spec.template.spec.containers).toEqual([
      { name: 'web', image: 'nginx:1.27', env: [{ name: 'A', value: '1' }, { name: 'B', value: '2' }] },
      { name: 'sidecar', image: 'envoy:1' },
    ])
    expect(by('ConfigMap')!.data).toEqual({ b: '2' })
    expect(r.consumed.has('o/p.yaml')).toBe(true)
  })

  it('$patch: delete removes a whole object', () => {
    const { names } = build({ ...base, 'o/kustomization.yaml': 'resources: [../base]\npatches:\n  - patch: |-\n      apiVersion: v1\n      kind: ConfigMap\n      metadata: { name: cfg }\n      $patch: delete\n' })
    expect(names).toEqual(['Deployment/web'])
  })

  it('patches with a target: strategic merge or JSON 6902 (inline or file), on every match', () => {
    const { by, r } = build({
      'kustomization.yaml': `resources: [a.yaml]
patches:
  - target: { kind: Deployment, name: "web-.*" }
    patch: |-
      - op: replace
        path: /spec/template/spec/containers/0/image
        value: nginx:1.28
      - op: add
        path: /metadata/labels
        value: { patched: "yes" }
  - target: { kind: Deployment, labelSelector: "patched=yes" }
    path: smp.yaml
  - target: { kind: Deployment, name: web-a }
    path: ops.json
`,
      'a.yaml': `${deploy('web-a')}---\n${deploy('web-b')}---\n${deploy('other')}`,
      'smp.yaml': 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: anything\nspec:\n  replicas: 2\n',
      'ops.json': '[{ "op": "test", "path": "/spec/replicas", "value": 2 }, { "op": "remove", "path": "/spec/replicas" }]',
    })
    expect(r.errors).toEqual([])
    expect(by('Deployment', 'web-a')!.spec.replicas).toBeUndefined()
    expect(by('Deployment', 'web-b')!.spec.replicas).toBe(2)
    expect(by('Deployment', 'web-b')!.spec.template.spec.containers[0].image).toBe('nginx:1.28')
    expect(by('Deployment', 'other')!.spec.replicas).toBeUndefined()
    expect(by('Deployment', 'other')!.spec.template.spec.containers[0].image).toBe('nginx:1.27')
  })

  it('patchesJson6902 runs after the prefix but still finds the target by its old name', () => {
    const { by, r } = build({
      ...base,
      'o/kustomization.yaml': `namePrefix: x-
resources: [../base]
patchesJson6902:
  - target: { group: apps, version: v1, kind: Deployment, name: web }
    patch: |-
      - op: copy
        from: /spec/template/spec/containers/0/image
        path: /metadata/annotations
  - target: { kind: Deployment, name: web }
    patch: '[{"op": "move", "from": "/spec/selector", "path": "/spec/oldSelector"}]'
`,
    })
    expect(r.errors).toEqual([])
    expect(by('Deployment')!.metadata.annotations).toBe('nginx:1.27')
    expect(by('Deployment')!.spec.oldSelector).toEqual({ matchLabels: { app: 'web' } })
  })

  it('reports failed tests, missing targets and missing patch files', () => {
    const { r, by } = build({
      ...base,
      'o/kustomization.yaml': `resources: [../base]
patches:
  - target: { kind: Deployment, name: web }
    patch: '[{"op": "test", "path": "/kind", "value": "Pod"}]'
  - path: gone.yaml
  - patch: |-
      apiVersion: apps/v1
      kind: Deployment
      metadata: { name: nobody }
      spec: { replicas: 1 }
  - patch: '[{"op": "remove", "path": "/x"}]'
`,
    })
    const msgs = r.errors.map((e) => e.message)
    expect(msgs).toEqual([
      'JSON patch on Deployment "web": operation 1 (test /kind): test failed: "/kind" is not "Pod"',
      'Patch file "gone.yaml" was not found in the upload: skipped.',
      'Patch target Deployment "nobody" was not found in the resources: patch skipped.',
      'A JSON patch needs a target (kind, name): skipped.',
    ])
    expect(by('Deployment')).toBeDefined()
  })
})

describe('Kustomize: components', () => {
  it('a component adds resources and patches what came before', () => {
    const { by, names } = build({
      'app/kustomization.yaml': 'resources: [d.yaml]\ncomponents: [../monitoring]\n',
      'app/d.yaml': deploy('web'),
      'monitoring/kustomization.yaml': `apiVersion: kustomize.config.k8s.io/v1alpha1
kind: Component
resources: [sm.yaml]
patches:
  - target: { kind: Deployment }
    patch: |-
      - op: add
        path: /metadata/annotations
        value: { prometheus.io/scrape: "true" }
`,
      'monitoring/sm.yaml': cm('scrape-config'),
    })
    expect(names).toEqual(['Deployment/web', 'ConfigMap/scrape-config'])
    expect(by('Deployment')!.metadata.annotations).toEqual({ 'prometheus.io/scrape': 'true' })
  })
})

describe('Kustomize: overlays in buildProject', () => {
  it('overlays of one base are root candidates; the first one is built by default', () => {
    const p = buildProject(kustomizeSample)
    expect(p.errors).toEqual([])
    expect(p.formats).toEqual(['kubernetes'])
    expect(p.rootKind).toBe('overlay')
    expect(p.rootCandidates).toEqual(['overlays/prod', 'overlays/staging'])
    expect(p.rootDir).toBe('overlays/prod')
    expect([...p.rendered.keys()]).toEqual(['overlays/prod/rendered/kustomize-build.yaml'])
    const ids = [...p.nodes.keys()]
    expect(ids).toEqual(
      expect.arrayContaining(['k8s.Namespace.prod', 'k8s.prod.Deployment.prod-api', 'k8s.prod.Service.prod-api', 'k8s.prod.Ingress.prod-api']),
    )
    expect(p.nodes.size).toBe(6)
    // nothing from the base or the other overlay shows up on its own
    expect(ids.every((id) => id.startsWith('k8s.prod.') || id === 'k8s.Namespace.prod')).toBe(true)
    expect(p.renderInputs.has('base/deployment.yaml')).toBe(true)
    expect(p.renderInputs.has('overlays/staging/debug.yaml')).toBe(true)
    // the rendered stream is part of the project files (code view) and nodes point into it
    const d = p.nodes.get('k8s.prod.Deployment.prod-api')!
    expect(d.file).toBe('overlays/prod/rendered/kustomize-build.yaml')
    expect(p.files.some((f) => f.path === d.file)).toBe(true)
    // the deployment waits for its generated, hash-suffixed ConfigMap and Secret
    expect(d.deps.map((x) => x.target)).toEqual(expect.arrayContaining([expect.stringMatching(/^k8s\.prod\.ConfigMap\.prod-api-config-/), expect.stringMatching(/^k8s\.prod\.Secret\.prod-api-secrets-/)]))
    expect(p.nodes.get('k8s.prod.Ingress.prod-api')!.deps.map((x) => x.target)).toContain('k8s.prod.Service.prod-api')
    expect(p.nodes.get('k8s.prod.Service.prod-api')!.deps.map((x) => x.target)).toContain('k8s.prod.Deployment.prod-api')
    expect(p.unresolved).toEqual([])
  })

  it('switching the root builds the other overlay', () => {
    const p = buildProject(kustomizeSample, 'overlays/staging')
    expect(p.rootDir).toBe('overlays/staging')
    expect(p.nodes.has('k8s.staging.Deployment.api-staging')).toBe(true)
    expect(p.nodes.has('k8s.prod.Deployment.prod-api')).toBe(false)
    const d = p.files.find((f) => f.path === 'overlays/staging/rendered/kustomize-build.yaml')!.content
    expect(d).toMatch(/image: ghcr\.io\/example\/shop-api:1\.1\.0-rc\.1/)
    expect(d).toMatch(/name: DEBUG/)
  })

  it('security checks run on the rendered manifests (not on the base files)', () => {
    const findings = runChecks(buildProject(kustomizeSample))
    expect(findings.length).toBeGreaterThan(0)
    expect(findings.every((f) => f.file === 'overlays/prod/rendered/kustomize-build.yaml')).toBe(true)
    expect(findings.every((f) => f.nodeId.startsWith('k8s.prod.'))).toBe(true)
  })

  it('independent apps are all built; a lone base needs no choice', () => {
    const p = buildProject(files({ 'a/kustomization.yaml': 'resources: [cm.yaml]\n', 'a/cm.yaml': cm('a'), 'b/kustomization.yaml': 'resources: [cm.yaml]\n', 'b/cm.yaml': cm('b') }))
    expect(p.rootCandidates).toEqual([])
    expect(p.nodes.has('k8s.default.ConfigMap.a') && p.nodes.has('k8s.default.ConfigMap.b')).toBe(true)
  })

  it('plain manifests next to a kustomization that does not use them still load', () => {
    const p = buildProject(files({ 'k/kustomization.yaml': 'resources: [cm.yaml]\n', 'k/cm.yaml': cm('a'), 'extra.yaml': cm('b') }))
    expect([...p.nodes.keys()].sort()).toEqual(['k8s.default.ConfigMap.a', 'k8s.default.ConfigMap.b'])
  })

  it('rendered output that contains {{ }} is not mistaken for a Helm template', () => {
    const p = buildProject(files({ 'kustomization.yaml': 'configMapGenerator:\n  - name: alerts\n    options: { disableNameSuffixHash: true }\n    literals: ["rule=value is {{ $value }}"]\n' }))
    expect(p.errors).toEqual([])
    expect(p.nodes.has('k8s.default.ConfigMap.alerts')).toBe(true)
  })
})
