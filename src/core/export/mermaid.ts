/**
 * ViewGraph → Mermaid flowchart. Containers become (nested) subgraphs, explicit
 * dependencies (`depends_on`) and glue edges are dashed, and the output order is
 * stable (sorted by id) so re-exports diff cleanly in docs.
 */
import type { Direction } from '../model/layout'
import type { ViewGraph, ViewMode } from '../model/view'
import { edgeCaption, flatten, isSmall, nodeCaption, safeIds, sortedEdges, viewTree, type TreeNode } from './common'

export interface MermaidOptions {
  mode: ViewMode
  /** layout direction actually used on the canvas */
  direction: Direction
}

// Mermaid entity codes (`#name;` / `#123;`); `#` itself must be encoded first, which the
// single-pass replace guarantees. `<`/`>` would otherwise be read as HTML in labels.
const ENTITY: Record<string, string> = { '"': '#quot;', '#': '#35;', '&': '#38;', '<': '#60;', '>': '#62;', '`': '#96;', '|': '#124;' }

/** Escape text for use inside a double-quoted Mermaid label. */
export function mermaidText(s: string): string {
  return s
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/["#&<>`|]/g, (c) => ENTITY[c])
    .trim()
}

export function toMermaid(view: ViewGraph, { mode, direction }: MermaidOptions): string {
  const tree = viewTree(view)
  const ids = safeIds(flatten(tree).map((t) => t.node.id))
  const lines = [`flowchart ${direction === 'DOWN' ? 'TB' : 'LR'}`]

  const label = (t: TreeNode) => {
    const { title, subtitle } = nodeCaption(t.node.node, mode)
    return `"${mermaidText(title)}${subtitle ? `<br/>${mermaidText(subtitle)}` : ''}"`
  }
  const emit = (ts: TreeNode[], indent: string) => {
    for (const t of ts) {
      const id = ids.get(t.node.id)!
      if (t.children.length) {
        lines.push(`${indent}subgraph ${id}[${label(t)}]`)
        emit(t.children, indent + '  ')
        lines.push(`${indent}end`)
      } else {
        const n = t.node.node
        // pills for variables/locals/outputs, a slanted box for data sources, cards otherwise
        const [open, close] = n.kind === 'data' ? ['[/', '/]'] : isSmall(n) ? ['([', '])'] : ['[', ']']
        lines.push(`${indent}${id}${open}${label(t)}${close}`)
      }
    }
  }
  emit(tree, '  ')

  // ancestors per node: Mermaid can't draw an edge between a subgraph and something inside it
  const parentOf = new Map(view.nodes.map((n) => [n.id, n.parent]))
  const isAncestor = (a: string, b: string) => {
    const seen = new Set<string>()
    for (let p = parentOf.get(b); p && !seen.has(p); p = parentOf.get(p)) {
      if (p === a) return true
      seen.add(p)
    }
    return false
  }

  for (const e of sortedEdges(view)) {
    const s = ids.get(e.source)
    const t = ids.get(e.target)
    if (!s || !t) continue
    if (isAncestor(e.source, e.target) || isAncestor(e.target, e.source)) {
      lines.push(`  %% ${s} -> ${t} omitted: Mermaid can't link a subgraph to its own contents`)
      continue
    }
    const arrow = e.style === 'ref' ? '-->' : '-.->'
    const cap = edgeCaption(e, mode)
    lines.push(`  ${s} ${arrow}${cap ? `|"${mermaidText(cap)}"|` : ''} ${t}`)
  }
  return lines.join('\n') + '\n'
}
