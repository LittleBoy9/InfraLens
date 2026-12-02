/**
 * Format-neutral core. Each adapter (Terraform, Docker Compose, Dockerfile, …)
 * turns its files into InfraNodes with dependencies; this module merges them,
 * links formats together and computes the step-by-step build order.
 */
import type { HclAttribute, HclBlock } from '../parser/hcl'
import type { Category } from './catalog'
import { detectFormat } from '../adapters/detect'
import { terraformAdapter } from '../adapters/terraform'
import { composeAdapter } from '../adapters/compose'
import { dockerfileAdapter } from '../adapters/dockerfile'

export interface SourceFile {
  path: string
  content: string
}

export type Format = 'terraform' | 'compose' | 'dockerfile'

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
  /** shown when a required input has no value */
  requiredHint?: string
  /** extra explanatory notes shown in the details panel */
  notes?: string[]
}


export interface AdapterResult {
  nodes: InfraNode[]
  errors: { file: string; line: number; message: string }[]
  unresolved: { from: string; ref: string }[]
  providers?: string[]
  rootDir?: string
  rootCandidates?: string[]
}

export interface Verbs {
  /** CLI command shown in the simulation, e.g. "tofu apply" */
  upCmd: string
  downCmd: string
  /** button labels */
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
  dockerfile: { upCmd: 'docker build', downCmd: 'docker image rm', upLabel: 'Simulate build', downLabel: 'Remove', doing: 'Building', undoing: 'Removing', noun: 'build stages' },
}

export const FORMAT_LABEL: Record<Format, string> = {
  terraform: 'Terraform / OpenTofu',
  compose: 'Docker Compose',
  dockerfile: 'Dockerfile',
}

export interface Project {
  nodes: Map<string, InfraNode>
  files: SourceFile[]
  formats: Format[]
  /** format with the most buildable objects; drives wording */
  primary: Format
  verbs: Verbs
  /** Terraform root module selection */
  rootDir: string
  rootCandidates: string[]
  /** creatable nodes ordered in steps */
  waves: string[][]
  /** creatable deps per creatable node (collapsed through vars/locals/outputs) */
  applyDeps: Map<string, Set<string>>
  errors: { file: string; line: number; message: string }[]
  unresolved: { from: string; ref: string }[]
  providers: string[]
  /** language of each file, for syntax highlighting */
  langOf: (path: string) => 'hcl' | 'yaml' | 'dockerfile' | 'text'
}

export const isCreatable = (n: InfraNode) =>
  n.creatable ?? (n.kind === 'resource' || n.kind === 'data' || (n.kind === 'module' && !n.expanded))

export function buildProject(files: SourceFile[], chosenRoot?: string): Project {
  const byFormat: Record<Format, SourceFile[]> = { terraform: [], compose: [], dockerfile: [] }
  const extras: SourceFile[] = [] // .tfvars, .env …
  const langs = new Map<string, ReturnType<Project['langOf']>>()
  for (const f of files) {
    const fmt = detectFormat(f)
    if (fmt) {
      byFormat[fmt].push(f)
      langs.set(f.path, fmt === 'terraform' ? 'hcl' : fmt === 'compose' ? 'yaml' : 'dockerfile')
    } else {
      extras.push(f)
      langs.set(f.path, /\.tfvars$/.test(f.path) ? 'hcl' : 'text')
    }
  }

  const nodes = new Map<string, InfraNode>()
  const errors: Project['errors'] = []
  const unresolved: Project['unresolved'] = []
  let providers: string[] = []
  let rootDir = ''
  let rootCandidates: string[] = []
  const formats: Format[] = []

  const merge = (fmt: Format, r: AdapterResult) => {
    if (!r.nodes.length && !r.errors.length) return
    formats.push(fmt)
    for (const n of r.nodes) nodes.set(n.id, n)
    errors.push(...r.errors)
    unresolved.push(...r.unresolved)
  }

  if (byFormat.terraform.length) {
    const r = terraformAdapter([...byFormat.terraform, ...extras.filter((f) => /\.tfvars$/.test(f.path))], chosenRoot)
    merge('terraform', r)
    providers = r.providers ?? []
    rootDir = r.rootDir ?? ''
    rootCandidates = r.rootCandidates ?? []
  }
  if (byFormat.dockerfile.length) merge('dockerfile', dockerfileAdapter(byFormat.dockerfile))
  if (byFormat.compose.length) {
    merge(
      'compose',
      composeAdapter(byFormat.compose, {
        envFiles: extras.filter((f) => /(^|\/)\.env(\.[\w.-]+)?$/.test(f.path)),
        // lets services that `build:` a folder link to the Dockerfile in it
        dockerfiles: byFormat.dockerfile.map((f) => f.path),
      }),
    )
  }

  // drop deps to nodes that do not exist (e.g. a Dockerfile that wasn't uploaded)
  for (const n of nodes.values()) n.deps = n.deps.filter((d) => nodes.has(d.target))

  // ---------- build order: collapse deps through non-creatable nodes
  const applyDeps = new Map<string, Set<string>>()
  const collapse = (id: string, seen: Set<string>): Set<string> => {
    const out = new Set<string>()
    const n = nodes.get(id)
    if (!n) return out
    for (const d of n.deps) {
      if (seen.has(d.target)) continue
      seen.add(d.target)
      const t = nodes.get(d.target)
      if (!t) continue
      if (isCreatable(t)) out.add(t.id)
      else for (const x of collapse(t.id, seen)) out.add(x)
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
    verbs: VERBS[primary],
    rootDir,
    rootCandidates,
    waves: waves.filter(Boolean),
    applyDeps,
    errors,
    unresolved,
    providers,
    langOf: (p) => langs.get(p) ?? 'text',
  }
}

/** human readable address for chips and lists */
export function displayAddr(id: string): string {
  return id.replace(/^(module\.[\w-]+\.)+/, (m) => m.replace(/module\./g, '').replace(/\.$/, ' › ')).replace('#', ' › ')
}

/** readable label for any node: Terraform address, "api/Dockerfile › build", "service api" … */
export function nodeLabel(project: Project, id: string): string {
  const n = project.nodes.get(id)
  if (!n || n.format === 'terraform') return displayAddr(id)
  if (n.format === 'dockerfile') return `${n.file} › ${n.kind === 'output' ? 'final image' : n.name}`
  const kind = n.id.replace(/^.*\//, '').split('.')[0]
  return kind === 'host' ? 'host' : `${kind} ${n.name}`
}

const SECRET_KEY = /(pass(word)?|secret|token|api[_-]?key|private[_-]?key|credential|auth)/i
export const looksSecret = (key: string) => SECRET_KEY.test(key)
