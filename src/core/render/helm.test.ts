import { describe, expect, it } from 'vitest'
import { parseAllDocuments } from 'yaml'
import { renderHelm } from './helm'
import { buildProject, type SourceFile } from '../model/build'
import { runChecks } from '../checks'
import { helmSample } from '../../samples/helm'

const files = (o: Record<string, string>): SourceFile[] => Object.entries(o).map(([path, content]) => ({ path, content }))
const objs = (r: ReturnType<typeof renderHelm>) => r.files.flatMap((f) => parseAllDocuments(f.content).map((d) => d.toJS() as Record<string, any>)) // eslint-disable-line @typescript-eslint/no-explicit-any
const chart = (name = 'app') => `apiVersion: v2\nname: ${name}\nversion: 1.2.3\nappVersion: "9.9"\n`
const cm = (body: string) => `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Release.Name }}-cfg\ndata:\n${body}`

describe('Helm: the sample chart', () => {
  const p = buildProject(helmSample)

  it('renders every enabled template into a manifest the Kubernetes adapter reads', () => {
    expect(p.errors).toEqual([])
    expect(p.unresolved).toEqual([])
    expect(p.formats).toEqual(['kubernetes'])
    expect([...p.rendered.keys()].sort()).toEqual([
      'shop/rendered/templates/configmap.yaml',
      'shop/rendered/templates/deployment.yaml',
      'shop/rendered/templates/ingress.yaml',
      'shop/rendered/templates/redis.yaml',
      'shop/rendered/templates/service.yaml',
      'shop/rendered/templates/serviceaccount.yaml',
    ])
    expect([...p.nodes.keys()].sort()).toEqual([
      'k8s.default.ConfigMap.release-shop-config',
      'k8s.default.Deployment.release-shop',
      'k8s.default.Ingress.release-shop',
      'k8s.default.Service.release-shop',
      'k8s.default.Service.release-shop-redis',
      'k8s.default.ServiceAccount.release-shop',
      'k8s.default.StatefulSet.release-shop-redis',
    ])
  })

  it('links objects like plain manifests (selectors, refs) and orders the apply', () => {
    const deps = (id: string) => p.nodes.get(id)!.deps.map((d) => d.target)
    expect(deps('k8s.default.Deployment.release-shop')).toEqual(expect.arrayContaining(['k8s.default.ConfigMap.release-shop-config', 'k8s.default.ServiceAccount.release-shop']))
    expect(deps('k8s.default.Service.release-shop')).toContain('k8s.default.Deployment.release-shop')
    expect(deps('k8s.default.Ingress.release-shop')).toContain('k8s.default.Service.release-shop')
    expect(deps('k8s.default.Service.release-shop-redis')).toContain('k8s.default.StatefulSet.release-shop-redis')
    expect(p.waves.length).toBe(4)
  })

  it('nodes point into the rendered file, which the code view can show', () => {
    const d = p.nodes.get('k8s.default.Deployment.release-shop')!
    expect(d.file).toBe('shop/rendered/templates/deployment.yaml')
    const text = p.files.find((f) => f.path === d.file)!.content
    expect(text.split('\n')[d.line - 1]).toBe('apiVersion: apps/v1')
    expect(text).toMatch(/^# Source: shop\/templates\/deployment\.yaml\n/)
    expect(text).toMatch(/image: "ghcr\.io\/example\/shop-api:2\.4\.1"/)
    expect(text).toMatch(/checksum\/config: [0-9a-f]{64}/)
    expect(p.rendered.get(d.file)).toMatchObject({ tool: 'helm', from: 'shop/templates/deployment.yaml' })
    expect(p.rendered.get(d.file)!.note).toMatch(/values\.yaml/)
  })

  it('chart files are inputs, never manifests of their own; NOTES.txt and tests/ are not rendered', () => {
    for (const f of ['shop/Chart.yaml', 'shop/values.yaml', 'shop/values-prod.yaml', 'shop/templates/_helpers.tpl', 'shop/templates/deployment.yaml', 'shop/templates/tests/test-connection.yaml', 'shop/templates/NOTES.txt'])
      expect(p.renderInputs.get(f)).toBe('helm')
    expect([...p.nodes.keys()].some((id) => /test-connection/.test(id))).toBe(false)
  })

  it('values files are root candidates; picking one layers it over values.yaml', () => {
    expect(p.rootKind).toBe('values')
    expect(p.rootCandidates).toEqual(['shop/values.yaml', 'shop/values-prod.yaml'])
    expect(p.rootDir).toBe('shop/values.yaml')
    const prod = buildProject(helmSample, 'shop/values-prod.yaml')
    expect(prod.rootDir).toBe('shop/values-prod.yaml')
    expect(prod.errors).toEqual([])
    // autoscaling on: an HPA appears and the Deployment no longer sets replicas
    expect(prod.nodes.has('k8s.default.HorizontalPodAutoscaler.release-shop')).toBe(true)
    const dep = prod.files.find((f) => f.path === 'shop/rendered/templates/deployment.yaml')!.content
    expect(dep).not.toMatch(/^ {2}replicas:/m)
    const cfg = prod.files.find((f) => f.path === 'shop/rendered/templates/configmap.yaml')!.content
    // overridden key wins, untouched defaults stay
    expect(cfg).toMatch(/LOG_LEVEL: "warn"/)
    expect(cfg).toMatch(/CACHE_TTL: "300"/)
    expect(prod.rendered.get('shop/rendered/templates/ingress.yaml')!.note).toMatch(/values\.yaml \+ values-prod\.yaml/)
  })

  it('security checks run on the rendered manifests', () => {
    const findings = runChecks(p)
    expect(findings.length).toBeGreaterThan(0)
    expect(findings.every((f) => f.file.startsWith('shop/rendered/templates/'))).toBe(true)
  })
})

describe('Helm: rendering details', () => {
  it('.Release, .Chart, .Capabilities, .Template and .Files', () => {
    const r = renderHelm(
      files({
        'c/Chart.yaml': chart(),
        'c/config/app.conf': 'listen 80\n',
        'c/config/b.conf': 'b\n',
        'c/templates/cm.yaml': cm(`  release: {{ .Release.Name }}/{{ .Release.Namespace }}/{{ .Release.Service }}/{{ .Release.IsInstall }}
  chart: {{ .Chart.Name }}-{{ .Chart.Version }}-{{ .Chart.AppVersion }}
  kube: {{ .Capabilities.KubeVersion.Major }}.{{ .Capabilities.KubeVersion.Minor }}
  has: {{ .Capabilities.APIVersions.Has "apps/v1" | quote }}
  tmpl: {{ .Template.Name }} {{ .Template.BasePath }}
  conf: {{ .Files.Get "config/app.conf" | quote }}
  glob: {{ range $path, $_ := .Files.Glob "config/*.conf" }}{{ $path }} {{ end }}
{{ (.Files.Glob "config/b.conf").AsConfig | indent 2 }}
`),
      }),
    )
    expect(r.errors).toEqual([])
    expect(objs(r)[0].data).toEqual({
      release: 'release/default/Helm/true',
      chart: 'app-1.2.3-9.9',
      kube: 1.31,
      has: 'true',
      tmpl: 'app/templates/cm.yaml app/templates',
      conf: 'listen 80\n',
      glob: 'config/app.conf config/b.conf',
      'b.conf': 'b\n',
    })
    expect(r.consumed.has('c/config/app.conf')).toBe(true)
  })

  it('a template switched off by its values renders nothing', () => {
    const r = renderHelm(files({ 'Chart.yaml': chart(), 'values.yaml': 'on: false\n', 'templates/x.yaml': '{{- if .Values.on }}\n' + cm('  a: b\n') + '{{- end }}\n' }))
    expect(r.files).toEqual([])
    expect(r.errors).toEqual([])
  })

  it('an unknown function skips that template only, with a clear error', () => {
    const r = renderHelm(files({ 'Chart.yaml': chart(), 'templates/a.yaml': cm('  a: {{ .Values.x | frobnicate }}\n'), 'templates/b.yaml': cm('  b: ok\n').replace('-cfg', '-b') }))
    expect(r.files.map((f) => f.path)).toEqual(['rendered/templates/b.yaml'])
    expect(r.errors).toEqual([
      { file: 'templates/a.yaml', line: 6, message: 'Helm: function "frobnicate" not defined (not supported by InfraLens\' Helm renderer). This template was skipped.' },
    ])
  })

  it('errors inside a helper name the helper file and the template being rendered', () => {
    const r = renderHelm(files({ 'Chart.yaml': chart(), 'templates/_helpers.tpl': '{{ define "x" }}\n{{ required "x.name is required" .Values.name }}\n{{ end }}', 'templates/a.yaml': cm('  a: {{ include "x" . }}\n') }))
    expect(r.errors).toEqual([{ file: 'templates/_helpers.tpl', line: 2, message: 'Helm: x.name is required (while rendering templates/a.yaml). This template was skipped.' }])
  })

  it('parse errors are reported and never crash', () => {
    const r = renderHelm(files({ 'Chart.yaml': chart(), 'templates/a.yaml': 'x: 1\n{{ if .Values.on }}\n', 'values.yaml': 'a: [\n' }))
    expect(r.errors.map((e) => [e.file, e.line])).toEqual(
      expect.arrayContaining([
        ['templates/a.yaml', 2],
        ['values.yaml', expect.any(Number)],
      ]),
    )
    expect(r.errors.find((e) => e.file === 'templates/a.yaml')!.message).toMatch(/could not be parsed: .*has no \{\{end\}\}/)
  })

  it('library charts only contribute defines', () => {
    const r = renderHelm(files({ 'Chart.yaml': 'apiVersion: v2\nname: lib\ntype: library\nversion: 1.0.0\n', 'templates/_x.tpl': '{{ define "lib.x" }}x{{ end }}', 'templates/cm.yaml': cm('  a: b\n') }))
    expect(r.files).toEqual([])
  })

  it('subcharts: values from the parent (by name / alias), globals, conditions', () => {
    const r = renderHelm(
      files({
        'app/Chart.yaml': `${chart()}dependencies:\n  - name: redis\n    version: 1.0.0\n    condition: redis.enabled\n  - name: db\n    alias: database\n    version: 1.0.0\n  - name: off\n    version: 1.0.0\n    condition: off.enabled\n  - name: missing\n    version: 2.0.0\n`,
        'app/values.yaml': 'global:\n  env: prod\nredis:\n  enabled: true\n  port: 6380\ndatabase:\n  size: big\noff:\n  enabled: false\n',
        'app/templates/_helpers.tpl': '{{ define "shared" }}parent{{ end }}',
        'app/templates/cm.yaml': cm('  who: {{ include "shared" . }}\n'),
        'app/charts/redis/Chart.yaml': chart('redis'),
        'app/charts/redis/values.yaml': 'port: 6379\nimage: redis:7\n',
        'app/charts/redis/templates/_helpers.tpl': '{{ define "shared" }}child{{ end }}',
        'app/charts/redis/templates/cm.yaml': cm('  port: {{ .Values.port | quote }}\n  image: {{ .Values.image }}\n  env: {{ .Values.global.env }}\n  chart: {{ .Chart.Name }}\n').replace('-cfg', '-redis'),
        'app/charts/db/Chart.yaml': chart('db'),
        'app/charts/db/templates/cm.yaml': cm('  size: {{ .Values.size }}\n').replace('-cfg', '-db'),
        'app/charts/off/Chart.yaml': chart('off'),
        'app/charts/off/templates/cm.yaml': cm('  a: b\n').replace('-cfg', '-off'),
      }),
    )
    const byName = Object.fromEntries(objs(r).map((o) => [o.metadata.name, o.data]))
    expect(byName['release-cfg']).toEqual({ who: 'parent' })
    expect(byName['release-redis']).toEqual({ port: '6380', image: 'redis:7', env: 'prod', chart: 'redis' })
    expect(byName['release-db']).toEqual({ size: 'big' })
    expect(byName['release-off']).toBeUndefined()
    expect(r.files.map((f) => f.path)).toContain('app/charts/redis/rendered/templates/cm.yaml')
    expect(r.errors.map((e) => e.message)).toEqual([expect.stringMatching(/Dependency "missing" isn't unpacked in charts\//)])
    expect(r.charts).toEqual(['app'])
  })

  it('rendered output with literal {{ }} still reaches the adapter', () => {
    const p = buildProject(files({ 'Chart.yaml': chart(), 'templates/cm.yaml': cm('  rule: {{ "{{ $value }}" | quote }}\n') }))
    expect(p.errors).toEqual([])
    expect(p.nodes.has('k8s.default.ConfigMap.release-cfg')).toBe(true)
    expect(p.files.find((f) => f.path === 'rendered/templates/cm.yaml')!.content).toMatch(/rule: "\{\{ \$value \}\}"/)
  })

  it('a template outside any chart is still reported, not rendered', () => {
    const p = buildProject(files({ 'k8s/templates/deploy.yaml': 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ .Release.Name }}\n' }))
    expect(p.errors[0].message).toMatch(/Helm template outside a chart/)
    expect(p.nodes.size).toBe(0)
  })

  it('Helm and Kustomize in one upload: the overlay choice wins the root selector', () => {
    const p = buildProject([
      ...helmSample,
      ...files({ 'k/base/kustomization.yaml': 'resources: [cm.yaml]\n', 'k/base/cm.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: k\n', 'k/a/kustomization.yaml': 'resources: [../base]\nnamePrefix: a-\n', 'k/b/kustomization.yaml': 'resources: [../base]\nnamePrefix: b-\n' }),
    ])
    expect(p.rootKind).toBe('overlay')
    expect(p.rootCandidates).toEqual(['k/a', 'k/b'])
    expect(p.nodes.has('k8s.default.ConfigMap.a-k')).toBe(true)
    expect(p.nodes.has('k8s.default.Deployment.release-shop')).toBe(true)
  })
})
