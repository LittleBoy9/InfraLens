/**
 * Shared bits for the diagram-as-code exporters (Mermaid, draw.io): the text a node
 * shows, edge captions, stable ids and a parent-first walk of the container tree.
 */
import { moduleWord, type InfraNode } from '../model/build'
import type { ViewEdge, ViewGraph, ViewMode, ViewNode } from '../model/view'

const SMALL_KINDS = new Set(['variable', 'local', 'output', 'provider'])

export const isSmall = (n: InfraNode) => SMALL_KINDS.has(n.kind)

/** Same two lines a card shows on the canvas: the name, then the friendly type (Easy) or raw type (Detailed). */
export function nodeCaption(n: InfraNode, mode: ViewMode): { title: string; subtitle: string } {
  if (isSmall(n)) return { title: n.name, subtitle: n.pillLabel ?? n.kind }
  if (n.kind === 'module') return { title: n.name, subtitle: n.source ? `${moduleWord(n)} · ${n.source}` : moduleWord(n) }
  return { title: n.name, subtitle: mode === 'easy' ? n.friendly : n.type }
}

/** Glue edges always carry their label (like the canvas); other edges only in Detailed mode. */
export function edgeCaption(e: ViewEdge, mode: ViewMode): string {
  if (!e.labels.length || (mode === 'easy' && e.style !== 'glue')) return ''
  return [...new Set(e.labels)].join(', ')
}

/** Map every view id to a safe, unique identifier (`[A-Za-z0-9_]`, never a bare keyword). */
export function safeIds(ids: Iterable<string>, prefix = 'n_'): Map<string, string> {
  const out = new Map<string, string>()
  const used = new Set<string>()
  for (const id of ids) {
    if (out.has(id)) continue
    const base = prefix + (id.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'node')
    let candidate = base
    for (let i = 2; used.has(candidate); i++) candidate = `${base}_${i}`
    used.add(candidate)
    out.set(id, candidate)
  }
  return out
}

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

export interface TreeNode {
  node: ViewNode
  depth: number
  children: TreeNode[]
}

/** Container tree (parents before children, siblings sorted by id) so output is stable. */
export function viewTree(view: ViewGraph): TreeNode[] {
  const ids = new Set(view.nodes.map((n) => n.id))
  const kids = new Map<string | undefined, ViewNode[]>()
  for (const n of view.nodes) {
    // a parent outside the view (shouldn't happen) means top level
    const p = n.parent && ids.has(n.parent) && n.parent !== n.id ? n.parent : undefined
    ;(kids.get(p) ?? kids.set(p, []).get(p)!).push(n)
  }
  const seen = new Set<string>()
  const build = (parent: string | undefined, depth: number): TreeNode[] =>
    (kids.get(parent) ?? [])
      .slice()
      .sort(byId)
      .filter((n) => !seen.has(n.id) && seen.add(n.id))
      .map((n) => ({ node: n, depth, children: build(n.id, depth + 1) }))
  return build(undefined, 0)
}

/** Depth-first, parents first. */
export function flatten(tree: TreeNode[]): TreeNode[] {
  const out: TreeNode[] = []
  const walk = (ts: TreeNode[]) => {
    for (const t of ts) {
      out.push(t)
      walk(t.children)
    }
  }
  walk(tree)
  return out
}

export const sortedEdges = (view: ViewGraph) =>
  view.edges.slice().sort((a, b) => (a.source === b.source ? (a.target < b.target ? -1 : a.target > b.target ? 1 : 0) : a.source < b.source ? -1 : 1))
