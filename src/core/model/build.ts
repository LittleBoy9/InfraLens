/**
 * Format-neutral core. Each adapter (Terraform, Docker Compose, Dockerfile, …)
 * turns its files into InfraNodes with dependencies; this module merges them,
 * links formats together and computes the step-by-step build order.
 */
import type { HclAttribute, HclBlock } from '../parser/hcl'
import type { Category } from './catalog'
import type { PlannedChange } from './change'
import { detectFormat, isYamlName } from '../adapters/detect'
import { terraformAdapter } from '../adapters/terraform'
import { composeAdapter } from '../adapters/compose'
import { dockerfileAdapter } from '../adapters/dockerfile'
import { kubernetesAdapter } from '../adapters/kubernetes'
import { tfplanAdapter } from '../adapters/tfplan'
import { cloudformationAdapter } from '../adapters/cloudformation'
import { githubActionsAdapter } from '../adapters/githubActions'
import { renderSources } from '../render'
import type { RemoteInclude } from '../adapters/composeRemote'

export interface SourceFile {
  path: string
  content: string
}

export type Format = 'terraform' | 'compose' | 'dockerfile' | 'kubernetes' | 'tfplan' | 'cloudformation' | 'github-actions'

/**
 * Caption word for a module box: a Terraform / OpenTofu module or a CloudFormation nested stack.
 * Other formats reuse kind `module` for their own boxes (e.g. a GitHub Actions workflow) and get none.
 */
export const moduleWord = (n: InfraNode): string | undefined =>
  n.kind !== 'module' ? undefined : n.format === 'cloudformation' ? 'nested stack' : isTerraformFamily(n.format) ? 'module' : undefined

/** Terraform-shaped nodes (HCL or plan JSON): addresses as ids, "read" data sources */
export const isTerraformFamily = (f: Format) => f === 'terraform' || f === 'tfplan'

export type NodeKind = 'resource' | 'data' | 'module' | 'variable' | 'local' | 'output' | 'provider'

export interface Dep {
  target: string
  /** attribute / setting in the referencing block that holds the reference (e.g. vpc_id) */
  via: string
  /** attribute read from the target (e.g. id) */
  attr?: string
  explicit: boolean
}

export interface InfraNode {
  id: string
  format: Format
  kind: NodeKind
  /** resource / data type, or a short type description */
  type: string
  name: string
  /** module call ids from root down, e.g. ['module.network'] */
  modulePath: string[]
  /** id of the enclosing (expanded) module / group node */
  moduleId?: string
  file: string
  line: number
  endLine: number
  attributes: HclAttribute[]
  blocks: HclBlock[]
  count?: string
  forEach?: string
  deps: Dep[]
  category: Category
  friendly: string
  description: string
  icon: string
  provider: string
  /** module only */
  source?: string
  version?: string
  expanded?: boolean
  /** step (0-based) in the build order, for creatable nodes */
  wave?: number
  /** variable value and where it came from */
  value?: string
  valueFrom?: string
  /** value looks like a secret: mask it in the UI */
  secret?: boolean

  // ---- Terraform expression evaluation (HCL only)
  /** one instance of a count / for_each block: the block's address (`aws_subnet.public`) */
  instanceOf?: string
  /** that instance's key in address syntax: `[0]` / `["a"]` */
  instanceKey?: string
  /** known number of instances of a block that is drawn once (too many to draw, or none) */
  instances?: number
  /** evaluated value per attribute name, shown next to the expression ("(known after apply)" etc.) */
  evaluated?: Record<string, string>
  /** a variable's evaluated value when `value` is an expression (module argument) */
  resolved?: string

  // ---- presentation overrides (all optional)
  /** e.g. "Service", "Build stage", "Base image" (defaults per kind) */
  kindLabel?: string
  /** short tag on pill-shaped nodes, e.g. "env", "arg", "image" */
  pillLabel?: string
  /** force visibility in the Easy view */
  easy?: boolean
  /** override whether this is a step in the build order */
  creatable?: boolean
  /** nesting rank when used as a container in the Easy view (lower = outer) */
  containerRank?: number
  /** only connects two other resources: hidden in the Easy view and drawn as an edge (default: Terraform GLUE_PATTERN) */
  glue?: boolean
  /** shown when a required input has no value */
  requiredHint?: string
  /** extra explanatory notes shown in the details panel */
  notes?: string[]
  /** planned change (Terraform plan JSON only) */
  change?: PlannedChange
  /** build-order dependencies when they differ from `deps` (a planned delete waits for its former users) */
  applyAfter?: string[]
  /** source lines (1-based, in `file`) whose values must never be shown, e.g. Kubernetes Secret data */
  maskLines?: number[]
  /**
   * Not written out in the source: `line` only points at where it is implied or first
   * referenced (Compose env vars, default network, host; Dockerfile base images). The
   * code view doesn't map those lines to this node.
   */
  implicit?: boolean
}


export interface AdapterResult {
  nodes: InfraNode[]
  errors: { file: string; line: number; message: string }[]
  unresolved: { from: string; ref: string }[]
  providers?: string[]
  rootDir?: string
  rootCandidates?: string[]
  /** wording override for this format (e.g. plan vs state JSON) */
  verbs?: Verbs
  /** Compose include: / extends.file entries that point at git, OCI or URLs (never downloaded) */
  remoteIncludes?: RemoteInclude[]
}

export interface Verbs {
  /** CLI command shown in the simulation, e.g. "tofu apply" */
  upCmd: string
  downCmd: string
  /** button labels (empty downLabel = no reverse run, e.g. a saved plan) */
  upLabel: string
  downLabel: string
  /** "Creating" / "Starting" / "Building" */
  doing: string
  undoing: string
  /** what is created during the run, for the captions */
  noun: string
}

export const VERBS: Record<Format, Verbs> = {
  terraform: { upCmd: 'tofu apply', downCmd: 'tofu destroy', upLabel: 'Simulate apply', downLabel: 'Destroy', doing: 'Creating', undoing: 'Destroying', noun: 'resources' },
  compose: { upCmd: 'docker compose up', downCmd: 'docker compose down', upLabel: 'Simulate up', downLabel: 'Down', doing: 'Starting', undoing: 'Removing', noun: 'containers, networks & volumes' },
  tfplan: { upCmd: 'tofu apply plan.out', downCmd: '', upLabel: 'Simulate apply', downLabel: '', doing: 'Applying', undoing: 'Undoing', noun: 'planned changes' },
  dockerfile: { upCmd: 'docker build', downCmd: 'docker image rm', upLabel: 'Simulate build', downLabel: 'Remove', doing: 'Building', undoing: 'Removing', noun: 'build stages' },
  kubernetes: { upCmd: 'kubectl apply -f .', downCmd: 'kubectl delete -f .', upLabel: 'Simulate apply', downLabel: 'Delete', doing: 'Applying', undoing: 'Deleting', noun: 'objects' },
  cloudformation: { upCmd: 'aws cloudformation deploy', downCmd: 'aws cloudformation delete-stack', upLabel: 'Simulate deploy', downLabel: 'Delete stack', doing: 'Creating', undoing: 'Deleting', noun: 'resources' },
  // a pipeline run has no reverse: empty downLabel hides it
  'github-actions': { upCmd: 'gh workflow run', downCmd: '', upLabel: 'Run workflow', downLabel: '', doing: 'Running', undoing: 'Cancelling', noun: 'jobs' },
}

export const FORMAT_LABEL: Record<Format, string> = {
  terraform: 'Terraform / OpenTofu',
  compose: 'Docker Compose',
  dockerfile: 'Dockerfile',
  kubernetes: 'Kubernetes',
  tfplan: 'Terraform / OpenTofu plan JSON',
  cloudformation: 'AWS CloudFormation',
  'github-actions': 'GitHub Actions',
}

export interface Project {
  nodes: Map<string, InfraNode>
  files: SourceFile[]
  formats: Format[]
  /** format with the most buildable objects; drives wording */
  primary: Format
  verbs: Verbs
  /** root selection: Terraform root module, Kustomize overlay or Helm values file */
  rootDir: string
  rootCandidates: string[]
  /** what `rootDir` picks (drives the wording of the root selector) */
  rootKind: 'module' | 'overlay' | 'values'
  /**
   * manifests made in the browser from Helm charts / Kustomize (they are in `files` too):
   * path → which tool, the uploaded file it came from and a note for the code view
   */
  rendered: Map<string, { tool: 'helm' | 'kustomize'; from: string; note: string }>
  /** uploaded files only read by a renderer (chart templates, values, bases, patches) → which one; not manifests on their own */
  renderInputs: Map<string, 'helm' | 'kustomize'>
  /** creatable nodes ordered in steps */
  waves: string[][]
  /** creatable deps per creatable node (collapsed through vars/locals/outputs) */
  applyDeps: Map<string, Set<string>>
  errors: { file: string; line: number; message: string }[]
  unresolved: { from: string; ref: string }[]
  /** remote Compose sources (git / OCI / URL) and the file each resolved to, if any; never downloaded */
  remoteIncludes: RemoteInclude[]
  providers: string[]
  /** language of each file, for syntax highlighting */
  langOf: (path: string) => 'hcl' | 'yaml' | 'dockerfile' | 'text'
}

/** wording of the root selector per `rootKind` */
export const ROOT_KIND_TEXT: Record<Project['rootKind'], { label: string; prefix: string; title: string }> = {
  module: { label: 'Root module', prefix: 'root', title: 'Which folder is the root module' },
  overlay: { label: 'Kustomize overlay', prefix: 'overlay', title: 'Which Kustomize overlay to build' },
  values: { label: 'Helm values', prefix: 'values', title: 'Which values file to render the Helm chart with' },
}

export const isCreatable = (n: InfraNode) =>
  n.creatable ?? (n.kind === 'resource' || n.kind === 'data' || (n.kind === 'module' && !n.expanded))

/** remove a UTF-8 byte-order mark (Windows editors add one) so the first line parses */
export const stripBom = (s: string) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s)

export function buildProject(input: SourceFile[], chosenRoot?: string): Project {
  const uploaded = input.map((f) => (f.content.charCodeAt(0) === 0xfeff ? { path: f.path, content: stripBom(f.content) } : f))
  // Helm charts and Kustomize overlays → plain manifests (synthetic files) before the adapters run
  const render = renderSources(uploaded, chosenRoot)
  const rendered: Project['rendered'] = new Map(render.files.map((f) => [f.path, { tool: f.tool, from: f.from, note: f.note }]))
  const files: SourceFile[] = [...uploaded, ...render.files.map((f) => ({ path: f.path, content: f.content }))]
  const byFormat: Record<Format, SourceFile[]> = { terraform: [], compose: [], dockerfile: [], kubernetes: [], tfplan: [], cloudformation: [], 'github-actions': [] }
  const extras: SourceFile[] = [] // .tfvars, .env …
  const langs = new Map<string, ReturnType<Project['langOf']>>()
  for (const f of files) {
    const fmt = detectFormat(f)
    if (render.consumed.has(f.path)) {
      // an input of a renderer: shown in the code view, never applied on its own
      langs.set(f.path, isYamlName(f.path) || /\.tpl$|(^|\/)Kustomization$/.test(f.path) ? 'yaml' : 'text')
      continue
    }
    if (fmt) {
      byFormat[fmt].push(f)
      langs.set(f.path, fmt === 'terraform' ? 'hcl' : fmt === 'dockerfile' ? 'dockerfile' : fmt === 'tfplan' ? 'text' : 'yaml')
    } else {
      extras.push(f)
      langs.set(f.path, /\.tfvars$/.test(f.path) ? 'hcl' : isYamlName(f.path) ? 'yaml' : 'text')
    }
  }

  const nodes = new Map<string, InfraNode>()
  const errors: Project['errors'] = [...render.errors]
  const unresolved: Project['unresolved'] = []
  const remoteIncludes: RemoteInclude[] = []
  let providers: string[] = []
  let rootDir = ''
  let rootCandidates: string[] = []
  const formats: Format[] = []
  const verbsFor: Partial<Record<Format, Verbs>> = {}

  const merge = (fmt: Format, run: () => AdapterResult, inputs: SourceFile[]) => {
    let r: AdapterResult
    try {
      r = run()
    } catch (e) {
      // one malformed file must never take the whole viewer down
      for (const f of inputs) errors.push({ file: f.path, line: 1, message: `Could not read this ${FORMAT_LABEL[fmt]} file: ${(e as Error)?.message ?? String(e)}` })
      return
    }
    if (!r.nodes.length && !r.errors.length) return
    if (!formats.includes(fmt)) formats.push(fmt)
    if (r.verbs) verbsFor[fmt] = r.verbs
    for (const n of r.nodes) nodes.set(n.id, n)
    errors.push(...r.errors)
    unresolved.push(...r.unresolved)
    if (r.remoteIncludes) remoteIncludes.push(...r.remoteIncludes)
  }

  // each adapter runs per file where possible, so a crash only loses that file
  const runEach = (fmt: Format, list: SourceFile[], adapter: (fs: SourceFile[]) => AdapterResult) => {
    for (const f of list) merge(fmt, () => adapter([f]), [f])
  }

  if (byFormat.terraform.length) {
    // Terraform needs all files together (modules, cross-file refs)
    merge(
      'terraform',
      () => {
        const r = terraformAdapter([...byFormat.terraform, ...extras.filter((f) => /\.tfvars$/.test(f.path))], chosenRoot)
        providers = r.providers ?? []
        rootDir = r.rootDir ?? ''
        rootCandidates = r.rootCandidates ?? []
        return r
      },
      byFormat.terraform,
    )
  }
  if (byFormat.tfplan.length) merge('tfplan', () => tfplanAdapter(byFormat.tfplan), byFormat.tfplan)
  if (byFormat.dockerfile.length) runEach('dockerfile', byFormat.dockerfile, dockerfileAdapter)
  // CloudFormation: all templates together (nested stacks, Fn::ImportValue across stacks)
  if (byFormat.cloudformation.length) merge('cloudformation', () => cloudformationAdapter(byFormat.cloudformation), byFormat.cloudformation)
  if (byFormat.compose.length) {
    merge(
      'compose',
      () =>
        composeAdapter(byFormat.compose, {
          envFiles: extras.filter((f) => /(^|\/)\.env$/.test(f.path)),
          // lets services that `build:` a folder link to the Dockerfile in it
          dockerfiles: byFormat.dockerfile.map((f) => f.path),
          // files an include: / extends.file / env_file may point at
          extraFiles: extras,
        }),
      byFormat.compose,
    )
  }

  // Kubernetes: all manifests together (a Service in one file selects a Deployment in another)
  if (byFormat.kubernetes.length)
    merge('kubernetes', () => kubernetesAdapter(byFormat.kubernetes, { rendered: new Set(rendered.keys()) }), byFormat.kubernetes)
  // GitHub Actions: all workflows together (reusable workflows, workflow_run and local actions cross files)
  if (byFormat['github-actions'].length) merge('github-actions', () => githubActionsAdapter(byFormat['github-actions']), byFormat['github-actions'])
  // nothing produced but a renderer complained: still a Kubernetes project (so the errors are shown)
  if (render.errors.length && !formats.includes('kubernetes') && (render.consumed.size || render.files.length)) formats.push('kubernetes')

  // the root choice: Terraform's root module wins; otherwise a Kustomize overlay / Helm values file
  let rootKind: Project['rootKind'] = 'module'
  if (rootCandidates.length < 2 && render.rootCandidates && render.rootCandidates.length > 1) {
    rootCandidates = render.rootCandidates
    rootDir = render.rootDir ?? render.rootCandidates[0]
    rootKind = render.rootKind ?? 'overlay'
  }

  // drop deps to nodes that do not exist (e.g. a Dockerfile that wasn't uploaded)
  for (const n of nodes.values()) {
    n.deps = n.deps.filter((d) => nodes.has(d.target))
    if (n.applyAfter) n.applyAfter = n.applyAfter.filter((t) => nodes.has(t))
  }

  // ---------- build order: collapse deps through non-creatable nodes
  const applyDeps = new Map<string, Set<string>>()
  // creatable nodes inside each expanded module (incl. nested modules), for depends_on = [module.x]
  const moduleContents = new Map<string, string[]>()
  for (const n of nodes.values())
    if (isCreatable(n)) for (const mid of n.modulePath) (moduleContents.get(mid) ?? moduleContents.set(mid, []).get(mid)!).push(n.id)
  const collapse = (id: string, seen: Set<string>): Set<string> => {
    const out = new Set<string>()
    const n = nodes.get(id)
    if (!n) return out
    for (const target of n.applyAfter ?? n.deps.map((d) => d.target)) {
      if (seen.has(target)) continue
      seen.add(target)
      const t = nodes.get(target)
      if (!t) continue
      if (isCreatable(t)) out.add(t.id)
      else {
        // a reference to an expanded module waits for everything inside it
        if (t.kind === 'module' && t.expanded) for (const x of moduleContents.get(t.id) ?? []) out.add(x)
        for (const x of collapse(t.id, seen)) out.add(x)
      }
    }
    return out
  }
  for (const n of nodes.values()) {
    if (!isCreatable(n)) continue
    const s = collapse(n.id, new Set([n.id]))
    // depends_on / count on an expanded module applies to everything inside it
    for (const mid of n.modulePath) for (const x of collapse(mid, new Set([mid]))) s.add(x)
    s.delete(n.id)
    applyDeps.set(n.id, s)
  }

  // steps = longest path from a node without dependencies (cycle safe)
  const level = new Map<string, number>()
  const visiting = new Set<string>()
  const lv = (id: string): number => {
    if (level.has(id)) return level.get(id)!
    if (visiting.has(id)) return 0
    visiting.add(id)
    let l = 0
    for (const d of applyDeps.get(id) ?? []) l = Math.max(l, lv(d) + 1)
    visiting.delete(id)
    level.set(id, l)
    return l
  }
  const waves: string[][] = []
  for (const id of applyDeps.keys()) {
    const l = lv(id)
    ;(waves[l] ??= []).push(id)
    nodes.get(id)!.wave = l
  }
  for (const w of waves) w?.sort()

  // primary format = the one with most buildable objects
  const weight = new Map<Format, number>()
  for (const id of applyDeps.keys()) {
    const f = nodes.get(id)!.format
    weight.set(f, (weight.get(f) ?? 0) + 1)
  }
  const primary = [...weight.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? formats[0] ?? 'terraform'

  return {
    nodes,
    files,
    formats,
    primary,
    verbs: verbsFor[primary] ?? VERBS[primary],
    rootDir,
    rootCandidates,
    rootKind,
    rendered,
    renderInputs: render.consumed,
    waves: waves.filter(Boolean),
    applyDeps,
    errors,
    unresolved,
    remoteIncludes,
    providers,
    langOf: (p) => langs.get(p) ?? 'text',
  }
}

/** human readable address for chips and lists */
export function displayAddr(id: string): string {
  return id.replace(/^(module\.[\w-]+(?:\[(?:"(?:[^"\\]|\\.)*"|\d+)\])?\.)+/, (m) => m.replace(/module\./g, '').replace(/\.$/, ' › ')).replace('#', ' › ')
}

/** readable label for any node: Terraform address, "api/Dockerfile › build", "service api" … */
export function nodeLabel(project: Project, id: string): string {
  const n = project.nodes.get(id)
  if (!n || isTerraformFamily(n.format)) return displayAddr(id)
  if (n.format === 'dockerfile') return `${n.file} › ${n.kind === 'output' ? 'final image' : n.name}`
  if (n.format === 'cloudformation') return cfnLabel(n)
  if (n.format === 'kubernetes') {
    // k8s.<namespace>.<Kind>.<name> (namespaced) or k8s.<Kind>.<name> (cluster-scoped)
    const ns = /^k8s\.([a-z0-9][a-z0-9-]*)\.[A-Z]/.exec(n.id)?.[1]
    return `${n.type} ${ns && ns !== 'default' ? `${ns}/` : ''}${n.name}`
  }
  if (n.format === 'github-actions') return ghaLabel(n)
  const kind = n.id.replace(/^.*\//, '').split('.')[0]
  return kind === 'host' ? 'host' : `${kind} ${n.name}`
}

/** CloudFormation: `Vpc`, `param Env`, `output ApiUrl`, nested `NetworkStack › Vpc`, several templates `app.yaml › Vpc` */
function cfnLabel(n: InfraNode): string {
  const word = n.pillLabel && n.kind !== 'resource' && n.kind !== 'module' ? `${n.pillLabel} ` : ''
  const file = n.id.includes('#') ? `${n.id.slice(0, n.id.indexOf('#'))} › ` : ''
  const stacks = n.modulePath.map((m) => `${m.slice(m.lastIndexOf('.') + 1)} › `).join('')
  return `${file}${stacks}${word}${n.name}`
}

/** GitHub Actions: `secrets.X`, `workflow ci.yml`, `ci.yml › build` */
function ghaLabel(n: InfraNode): string {
  const file = n.file.split('/').pop() ?? n.file
  if (n.id.startsWith('gha.secret.')) return `secrets.${n.name}`
  if (n.id.startsWith('gha.var.')) return `vars.${n.name}`
  if (n.id.startsWith('gha.uses.')) return n.id.slice('gha.uses.'.length)
  if (n.id.endsWith('#workflow')) return `workflow ${file}`
  if (n.id.endsWith('#action')) return `action ${n.file.replace(/\/action\.ya?ml$/i, '')}`
  return `${file} › ${n.pillLabel ? `${n.pillLabel} ` : ''}${n.name}`
}

/** a Terraform / OpenTofu module (other formats reuse kind `module` for their own boxes) */
export const isTfModule = (n: InfraNode) => n.kind === 'module' && isTerraformFamily(n.format)

const SECRET_KEY = /(pass(word)?|secret|token|api[_-]?key|private[_-]?key|credential|auth)/i
export const looksSecret = (key: string) => SECRET_KEY.test(key)
