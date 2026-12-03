/**
 * Helm, in the browser: a best-effort `helm template` for charts in the upload
 * (Chart.yaml + values.yaml + templates/*.yaml + templates/_helpers.tpl, and
 * unpacked subcharts in charts/). Templates go through `gotemplate.ts`; each
 * rendered template becomes `<chart>/rendered/templates/<file>` for the
 * Kubernetes adapter.
 *
 * Release: name `release`, namespace `default`, service `Helm`, first install.
 * Capabilities: Kubernetes v1.31 with the built-in API versions. `lookup` is
 * always empty. NOTES.txt and templates/tests/ are not rendered. Packaged
 * subcharts (.tgz) and dependencies that were never vendored are reported and
 * skipped. Library charts only contribute their `define`s.
 */
import { parse as parseYaml } from 'yaml'
import type { SourceFile } from '../model/build'
import { asList, asObj, b64encode, basename, dirname, freePath, isObj, joinPath, str, type Obj, type RenderError, type RenderOutput, type RenderedFile } from './common'
import { Engine, parseTemplate, TemplateError, type Define, type Parsed } from './gotemplate'

export const isChartYaml = (p: string) => basename(p.replace(/\\/g, '/')) === 'Chart.yaml'
const VALUES = /^values([.-][\w.-]+)?\.ya?ml$/i

const KUBE = { Version: 'v1.31.0', GitVersion: 'v1.31.0', Major: '1', Minor: '31' }
const API_VERSIONS = [
  'v1', 'apps/v1', 'batch/v1', 'autoscaling/v1', 'autoscaling/v2', 'policy/v1', 'networking.k8s.io/v1', 'rbac.authorization.k8s.io/v1',
  'storage.k8s.io/v1', 'scheduling.k8s.io/v1', 'coordination.k8s.io/v1', 'discovery.k8s.io/v1', 'node.k8s.io/v1', 'certificates.k8s.io/v1',
  'admissionregistration.k8s.io/v1', 'apiextensions.k8s.io/v1', 'apiregistration.k8s.io/v1', 'events.k8s.io/v1', 'flowcontrol.apiserver.k8s.io/v1',
]

/** attach a method that templates can call (`.Files.Get "x"`) without it showing up in `range` / toYaml */
const method = <T extends object>(o: T, name: string, fn: (...a: unknown[]) => unknown): T => {
  Object.defineProperty(o, name, { value: fn, enumerable: false })
  return o
}

/** Helm values merge: maps merge deeply, everything else is replaced; `null` deletes a default */
function coalesce(base: Obj, over: Obj): Obj {
  const out: Obj = { ...base }
  for (const [k, v] of Object.entries(over)) {
    if (v === null) delete out[k]
    else if (isObj(v) && isObj(out[k])) out[k] = coalesce(out[k] as Obj, v)
    else out[k] = v
  }
  return out
}

interface Chart {
  dir: string
  meta: Obj
  name: string
  /** subchart folders in charts/ */
  subs: Chart[]
}

interface Ctx {
  files: Map<string, string>
  errors: RenderError[]
  consumed: Set<string>
  out: RenderedFile[]
  taken: Set<string>
}

function readYamlObj(ctx: Ctx, path: string): Obj {
  const text = ctx.files.get(path)
  if (text === undefined) return {}
  ctx.consumed.add(path)
  try {
    const v = parseYaml(text, { uniqueKeys: false }) as unknown
    if (v === null || v === undefined) return {}
    if (!isObj(v)) {
      ctx.errors.push({ file: path, line: 1, message: 'Expected a map of values here: ignored.' })
      return {}
    }
    return v
  } catch (e) {
    const line = (e as { linePos?: { line: number }[] }).linePos?.[0]?.line ?? 1
    ctx.errors.push({ file: path, line, message: `Could not read this YAML: ${(e as Error).message.split('\n')[0]}` })
    return {}
  }
}

const valuesFileIn = (files: Map<string, string>, dir: string) => [`${dir ? `${dir}/` : ''}values.yaml`, `${dir ? `${dir}/` : ''}values.yml`].find((p) => files.has(p))

/** `.Chart`: Chart.yaml keys with Helm's capitalised field names */
function chartObject(meta: Obj): Obj {
  const out: Obj = {}
  for (const [k, v] of Object.entries(meta)) out[k === 'apiVersion' ? 'APIVersion' : k[0].toUpperCase() + k.slice(1)] = v
  out.Name ??= ''
  out.Version ??= ''
  out.AppVersion ??= ''
  return out
}

function filesObject(ctx: Ctx, chartDir: string): Obj {
  const rel = (p: string) => (chartDir ? p.slice(chartDir.length + 1) : p)
  const inChart = [...ctx.files.keys()].filter((p) => (chartDir ? p.startsWith(`${chartDir}/`) : true) && !/(^|\/)(templates|charts)\//.test(rel(p)))
  const get = (name: unknown) => {
    const p = joinPath(chartDir, String(name ?? ''))
    if (!ctx.files.has(p)) return ''
    ctx.consumed.add(p)
    return ctx.files.get(p)!
  }
  const globRe = (pattern: string) =>
    new RegExp(
      `^${pattern
        .split('**')
        .map((part) => part.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]'))
        .join('.*')}$`,
    )
  const files: Obj = {}
  method(files, 'Get', get)
  method(files, 'GetBytes', get)
  method(files, 'Lines', (name) => get(name).split('\n'))
  method(files, 'Glob', (pattern) => {
    const re = globRe(String(pattern ?? ''))
    const hit: Obj = {}
    for (const p of inChart) if (re.test(rel(p))) hit[rel(p)] = get(rel(p))
    const asMap = (b64: boolean) => {
      return Object.entries(hit)
        .map(([k, v]) => `${basename(k)}: ${JSON.stringify(b64 ? b64encode(String(v)) : String(v))}`)
        .join('\n')
    }
    method(hit, 'AsConfig', () => asMap(false))
    method(hit, 'AsSecrets', () => asMap(true))
    return hit
  })
  return files
}

/** read a chart folder and its unpacked subcharts */
function loadChart(ctx: Ctx, dir: string, chartFiles: Set<string>): Chart {
  const chartYaml = `${dir ? `${dir}/` : ''}Chart.yaml`
  const meta = readYamlObj(ctx, chartYaml)
  const name = str(meta.name) ?? (basename(dir) || 'chart')
  if (!str(meta.name)) ctx.errors.push({ file: chartYaml, line: 1, message: `Chart.yaml has no name: using "${name}".` })
  const subs: Chart[] = []
  for (const p of chartFiles) {
    const d = dirname(p)
    if (dirname(d) === joinPath(dir, 'charts')) subs.push(loadChart(ctx, d, chartFiles))
  }
  return { dir, meta, name, subs }
}

/** values for each chart: defaults, the chosen override file, then what the parent passes down */
function chartValues(ctx: Ctx, chart: Chart, parentGiven: Obj, override?: string): Obj {
  const defaultsPath = valuesFileIn(ctx.files, chart.dir)
  let values = defaultsPath ? readYamlObj(ctx, defaultsPath) : {}
  if (override) values = coalesce(values, readYamlObj(ctx, override))
  return coalesce(values, parentGiven)
}

/** parse every template of a chart (and its enabled subcharts) into one define namespace */
function collect(ctx: Ctx, chart: Chart, values: Obj, plan: { chart: Chart; values: Obj; parsed: Parsed[] }[], defines: Map<string, Define>) {
  const prefix = chart.dir ? `${chart.dir}/` : ''
  const deps = asList(chart.meta.dependencies).filter(isObj)
  // subcharts first: the parent's defines win when names clash
  for (const sub of chart.subs) {
    const dep = deps.find((d) => d.name === sub.name)
    const key = str(dep?.alias) ?? sub.name
    const cond = str(dep?.condition)
    if (cond) {
      const on = cond
        .split(',')
        .map((c) => c.trim().split('.').reduce<unknown>((o, k) => (isObj(o) ? o[k] : undefined), values))
        .find((v) => typeof v === 'boolean')
      if (on === false) continue
    }
    const given = asObj(values[key])
    const global = asObj(values.global)
    const subValues = chartValues(ctx, sub, coalesce(given, Object.keys(global).length ? { global: coalesce(asObj(given.global), global) } : {}))
    collect(ctx, sub, subValues, plan, defines)
  }
  for (const dep of deps) {
    const name = str(dep.name)
    if (name && !chart.subs.some((s) => s.name === name))
      ctx.errors.push({
        file: `${prefix}Chart.yaml`,
        line: 1,
        message: `Dependency "${name}" isn't unpacked in charts/ (run \`helm dependency build\` and upload the extracted folder): not rendered.`,
      })
  }
  const parsed: Parsed[] = []
  const tdir = `${prefix}templates/`
  const subDirs = chart.subs.map((s) => `${s.dir}/`)
  for (const [p, text] of [...ctx.files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!p.startsWith(tdir) || subDirs.some((d) => p.startsWith(d))) continue
    ctx.consumed.add(p)
    const rel = p.slice(tdir.length)
    if (/^tests\//.test(rel) || /(^|\/)NOTES\.txt$/.test(rel) || !/\.(ya?ml|tpl|txt|json)$/i.test(rel)) continue
    try {
      const t = parseTemplate(text, p)
      for (const [k, v] of t.defines) defines.set(k, v)
      // every template file is also a named template (`include (print $.Template.BasePath "/configmap.yaml") .`)
      defines.set(`${chart.name}/templates/${rel}`, { nodes: t.nodes, file: p })
      if (!basename(rel).startsWith('_') && /\.(ya?ml|json)$/i.test(rel)) parsed.push(t)
    } catch (e) {
      const te = e as TemplateError
      ctx.errors.push({ file: p, line: te.line ?? 1, message: `Helm template could not be parsed: ${te.message}. Skipped.` })
    }
  }
  if (str(chart.meta.type) === 'library') return
  plan.push({ chart, values, parsed })
}

export interface HelmOutput extends RenderOutput {
  charts: string[]
}

/**
 * Render every chart in the upload. When a chart has several values files
 * (values.yaml, values-prod.yaml …) they become root candidates; the choice is
 * layered over values.yaml like `helm template -f values-prod.yaml`.
 */
export function renderHelm(files: SourceFile[], chosenRoot?: string, taken = new Set(files.map((f) => f.path))): HelmOutput {
  const fileMap = new Map(files.map((f) => [f.path.replace(/\\/g, '/'), f.content]))
  const chartFiles = new Set([...fileMap.keys()].filter(isChartYaml))
  const ctx: Ctx = { files: fileMap, errors: [], consumed: new Set(), out: [], taken }
  if (!chartFiles.size) return { files: [], consumed: new Set(), errors: [], charts: [] }

  // top-level charts: not inside another chart's charts/ folder
  const tops = [...chartFiles].map(dirname).filter((d) => !/(^|\/)charts\/[^/]+$/.test(d) || !chartFiles.has(joinPath(d, '../../Chart.yaml')))
  const candidates: string[] = []
  let rootDir: string | undefined

  for (const dir of tops.sort()) {
    const chart = loadChart(ctx, dir, chartFiles)
    const prefix = dir ? `${dir}/` : ''
    for (const p of fileMap.keys()) if (p.startsWith(`${prefix}charts/`) || p === `${prefix}Chart.lock`) ctx.consumed.add(p)
    // values files of this chart: values.yaml is the default, the others are overrides to pick from
    const isDefault = (p: string) => /^values\.ya?ml$/.test(basename(p))
    const valueFiles = [...fileMap.keys()]
      .filter((p) => dirname(p) === dir && VALUES.test(basename(p)))
      .sort((a, b) => Number(isDefault(b)) - Number(isDefault(a)) || a.localeCompare(b))
    for (const v of valueFiles) ctx.consumed.add(v)
    const defaults = valuesFileIn(fileMap, dir)
    let override: string | undefined
    if (valueFiles.length > 1) {
      candidates.push(...valueFiles)
      override = chosenRoot && valueFiles.includes(chosenRoot) && chosenRoot !== defaults ? chosenRoot : undefined
      if (rootDir === undefined || override) rootDir = override ?? defaults ?? valueFiles[0]
    }
    const values = chartValues(ctx, chart, {}, override)
    const defines = new Map<string, Define>()
    const plan: { chart: Chart; values: Obj; parsed: Parsed[] }[] = []
    collect(ctx, chart, values, plan, defines)
    const valuesNote = [defaults, override].filter(Boolean).map((p) => basename(p!)).join(' + ') || 'no values file'

    for (const { chart: c, values: v, parsed } of plan) {
      const top = c === chart
      const root = {
        Values: v,
        Release: { Name: 'release', Namespace: 'default', Service: 'Helm', IsInstall: true, IsUpgrade: false, Revision: 1 },
        Chart: chartObject(c.meta),
        Capabilities: {
          KubeVersion: KUBE,
          APIVersions: method({}, 'Has', (x) => API_VERSIONS.includes(String(x))),
          HelmVersion: { Version: 'v3.16.0' },
        },
        Files: filesObject(ctx, c.dir),
        Template: { Name: '', BasePath: `${c.name}/templates` },
      }
      for (const t of parsed) {
        const rel = t.file.slice((c.dir ? `${c.dir}/` : '').length)
        root.Template = { Name: `${c.name}/${rel}`, BasePath: `${c.name}/templates` }
        const engine = new Engine({ defines })
        let text: string
        try {
          text = engine.render(t, root)
        } catch (e) {
          if (!(e instanceof TemplateError)) throw e
          const while_ = e.file === t.file ? '' : ` (while rendering ${t.file})`
          ctx.errors.push({ file: e.file, line: Math.max(1, e.line), message: `Helm: ${e.message}${while_}. This template was skipped.` })
          continue
        }
        // nothing but whitespace / comments / `---`: the template is switched off by its values
        if (!text.replace(/^\s*(#.*)?$/gm, '').replace(/^---\s*$/gm, '').trim()) continue
        const sub = top ? '' : ` (subchart of ${chart.name})`
        ctx.out.push({
          path: freePath(`${c.dir ? `${c.dir}/` : ''}rendered/${rel}`, taken),
          content: `# Source: ${c.name}/${rel}\n${text.replace(/^\n+/, '')}`,
          tool: 'helm',
          from: t.file,
          note: `Rendered by InfraLens from ${t.file}${sub} with ${valuesNote} (release "release" in namespace "default"). Best effort: it may differ from \`helm template\`.`,
        })
      }
    }
  }
  return {
    files: ctx.out,
    consumed: ctx.consumed,
    errors: ctx.errors,
    charts: tops,
    rootDir: candidates.length ? rootDir : undefined,
    rootCandidates: candidates.length ? candidates : undefined,
  }
}
