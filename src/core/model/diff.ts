/**
 * Compare two versions of a project (e.g. before / after a pull request).
 *
 * Nodes are matched by id (their address), so a rename shows up as one node
 * removed and another added, the same way `tofu plan` reports it. A node that
 * exists in both versions is `changed` when its settings, nested blocks or
 * dependencies differ. Positions in the file (line numbers, which file it lives
 * in) and whitespace-only edits are ignored.
 *
 * `merged` is a Project holding every node of both versions, so removed nodes can
 * still be drawn (ghosted) where they used to be.
 */
import type { HclAttribute, HclBlock } from '../parser/hcl'
import { looksSecret, type Dep, type InfraNode, type Project } from './build'
import { computeView, type ViewGraph, type ViewMode } from './view'

export type DiffStatus = 'added' | 'removed' | 'changed' | 'unchanged'
export type EdgeDiffStatus = 'added' | 'removed'

export interface AttrChange {
  /** setting path, e.g. `instance_type`, `ingress[2].from_port`, `RUN #3`, `(value)` */
  name: string
  /** undefined = not set in that version */
  before?: string
  after?: string
  /** the value looks like a secret: both sides are shown masked */
  masked?: boolean
}

export interface NodeDiff {
  id: string
  status: DiffStatus
  /** setting-level changes (changed nodes only) */
  changes: AttrChange[]
  depsAdded: Dep[]
  depsRemoved: Dep[]
}

export interface DepEdge {
  /** the dependency */
  source: string
  /** the node that uses it */
  target: string
  via: string
}

export interface ProjectDiff {
  before: Project
  after: Project
  nodes: Map<string, NodeDiff>
  /** dependency-level edges that only exist in one version */
  edges: { added: DepEdge[]; removed: DepEdge[] }
  counts: Record<DiffStatus, number>
  /** every node of both versions (removed ones from `before`), deps unioned */
  merged: Project
}

export const MASK = '••••'

const norm = (s: string) => s.replace(/\s+/g, ' ').trim()

/** flatten attributes + nested blocks into ordered path → value entries (repeated names get #n / [n]) */
function flatten(attrs: HclAttribute[], blocks: HclBlock[], prefix = ''): [string, string][] {
  const out: [string, string][] = []
  const seen = new Map<string, number>()
  const key = (base: string, sep: 'attr' | 'block') => {
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    if (n === 1) return base
    return sep === 'attr' ? `${base} #${n}` : `${base}[${n}]`
  }
  for (const a of attrs) out.push([key(prefix + a.name, 'attr'), norm(a.expr)])
  for (const b of blocks) {
    const label = b.type === 'dynamic' ? `dynamic "${b.labels[0] ?? ''}"` : [b.type, ...b.labels.map((l) => `"${l}"`)].join(' ')
    const path = key(prefix + label, 'block')
    out.push([path, '{ … }'])
    out.push(...flatten(b.attributes, b.blocks, `${path}.`))
  }
  return out
}

const isSensitive = (n: InfraNode) => !!n.secret || n.attributes.some((a) => a.name === 'sensitive' && a.expr.trim() === 'true')

function settingsOf(n: InfraNode): Map<string, string> {
  const m = new Map(flatten(n.attributes, n.blocks))
  // a variable's resolved value (e.g. from .tfvars or .env) is not one of its attributes
  if (n.kind === 'variable' && n.value !== undefined && !m.has('(value)')) m.set('(value)', n.value)
  return m
}

const secretPath = (path: string) => looksSecret(path.split('.').pop()!.replace(/\s#\d+$|\[\d+\]$/, ''))

/** setting-level changes between two versions of the same node */
export function attrChanges(before: InfraNode, after: InfraNode): AttrChange[] {
  const b = settingsOf(before)
  const a = settingsOf(after)
  const sensitive = isSensitive(before) || isSensitive(after)
  const out: AttrChange[] = []
  const names = [...a.keys()]
  for (const k of b.keys()) if (!a.has(k)) names.push(k)
  for (const name of names) {
    const bv = b.get(name)
    const av = a.get(name)
    if (bv === av) continue
    const masked = (sensitive && (name === '(value)' || name === 'default')) || secretPath(name) || (bv?.includes(MASK) ?? false) || (av?.includes(MASK) ?? false)
    out.push(
      masked
        ? { name, before: bv === undefined ? undefined : MASK, after: av === undefined ? undefined : MASK, masked: true }
        : { name, before: bv, after: av },
    )
  }
  // (settings only in the old version come last, in their old order)
  return out
}

const depKey = (d: Dep) => `${d.target}\u0000${d.via}\u0000${d.explicit ? 1 : 0}`

export function diffProjects(before: Project, after: Project): ProjectDiff {
  const nodes = new Map<string, NodeDiff>()
  const counts: Record<DiffStatus, number> = { added: 0, removed: 0, changed: 0, unchanged: 0 }
  const added: DepEdge[] = []
  const removed: DepEdge[] = []
  const merged = new Map<string, InfraNode>()

  for (const a of after.nodes.values()) {
    const b = before.nodes.get(a.id)
    if (!b) {
      nodes.set(a.id, { id: a.id, status: 'added', changes: [], depsAdded: [...a.deps], depsRemoved: [] })
      for (const d of a.deps) added.push({ source: d.target, target: a.id, via: d.via })
      merged.set(a.id, a)
      continue
    }
    const bKeys = new Set(b.deps.map(depKey))
    const aKeys = new Set(a.deps.map(depKey))
    const depsAdded = a.deps.filter((d) => !bKeys.has(depKey(d)))
    const depsRemoved = b.deps.filter((d) => !aKeys.has(depKey(d)))
    const changes = attrChanges(b, a)
    const status: DiffStatus = changes.length || depsAdded.length || depsRemoved.length ? 'changed' : 'unchanged'
    nodes.set(a.id, { id: a.id, status, changes, depsAdded, depsRemoved })
    for (const d of depsAdded) added.push({ source: d.target, target: a.id, via: d.via })
    for (const d of depsRemoved) removed.push({ source: d.target, target: a.id, via: d.via })
    // keep removed references so the old edge can still be drawn (ghosted)
    merged.set(a.id, depsRemoved.length ? { ...a, deps: [...a.deps, ...depsRemoved] } : a)
  }
  for (const b of before.nodes.values()) {
    if (after.nodes.has(b.id)) continue
    nodes.set(b.id, { id: b.id, status: 'removed', changes: [], depsAdded: [], depsRemoved: [...b.deps] })
    for (const d of b.deps) removed.push({ source: d.target, target: b.id, via: d.via })
    merged.set(b.id, b)
  }
  for (const d of nodes.values()) counts[d.status]++

  const files = [...after.files]
  const have = new Set(files.map((f) => f.path))
  for (const f of before.files) if (!have.has(f.path)) files.push(f)

  return {
    before,
    after,
    nodes,
    edges: { added, removed },
    counts,
    merged: {
      ...after,
      nodes: merged,
      files,
      formats: [...new Set([...after.formats, ...before.formats])],
      errors: [...after.errors],
      langOf: (p) => (after.files.some((f) => f.path === p) ? after.langOf(p) : before.langOf(p)),
    },
  }
}

export interface DiffView {
  view: ViewGraph
  nodeStatus: Map<string, DiffStatus>
  /** view edge id → status; edges missing here exist in both versions */
  edgeStatus: Map<string, EdgeDiffStatus>
}

/**
 * The merged diagram: every node of both versions, with edges classified by whether
 * the (collapsed) view of each version has them. `onlyChanges` keeps changed nodes
 * plus the containers they sit in.
 */
export function computeDiffView(diff: ProjectDiff, mode: ViewMode, onlyChanges = false): DiffView {
  const full = computeView(diff.merged, mode)
  const beforeEdges = new Set(computeView(diff.before, mode).edges.map((e) => e.id))
  const afterEdges = new Set(computeView(diff.after, mode).edges.map((e) => e.id))
  const edgeStatus = new Map<string, EdgeDiffStatus>()
  for (const e of full.edges) {
    const inA = afterEdges.has(e.id)
    const inB = beforeEdges.has(e.id)
    if (inA && !inB) edgeStatus.set(e.id, 'added')
    else if (inB && !inA) edgeStatus.set(e.id, 'removed')
  }
  const nodeStatus = new Map<string, DiffStatus>()
  for (const [id, d] of diff.nodes) nodeStatus.set(id, d.status)

  if (!onlyChanges) return { view: full, nodeStatus, edgeStatus }

  const parentOf = new Map(full.nodes.map((n) => [n.id, n.parent]))
  const keep = new Set<string>()
  for (const n of full.nodes) {
    if ((nodeStatus.get(n.id) ?? 'unchanged') === 'unchanged') continue
    let id: string | undefined = n.id
    while (id && !keep.has(id)) {
      keep.add(id)
      id = parentOf.get(id)
    }
  }
  const hasKids = new Set<string>()
  for (const n of full.nodes) if (keep.has(n.id) && n.parent) hasKids.add(n.parent)
  const nodes = full.nodes
    .filter((n) => keep.has(n.id))
    // a container whose children were all filtered out turns back into a normal block
    .map((n) => (n.isContainer && !hasKids.has(n.id) ? { ...n, isContainer: false } : n))
  const edges = full.edges.filter((e) => keep.has(e.source) && keep.has(e.target))
  return { view: { nodes, edges, hiddenCount: full.hiddenCount + (full.nodes.length - nodes.length) }, nodeStatus, edgeStatus }
}
