import type { ElkNode, ElkExtendedEdge } from 'elkjs/lib/elk-api'
import type { ViewGraph } from './view'

/**
 * Something that runs an ELK layout. The default is elkjs's bundled build on the calling
 * thread (Node, tests, fallback); the viewer passes Web Worker-backed engines instead
 * (features/viewer/diagram/layoutWorker.ts) so big graphs don't freeze the page.
 */
export interface ElkEngine {
  layout(graph: ElkNode): Promise<ElkNode>
}

let bundled: Promise<ElkEngine> | undefined
/** elkjs on the current thread, imported on first use (the viewer only needs it as a fallback) */
export const inThreadElk: ElkEngine = {
  async layout(graph) {
    bundled ??= import('elkjs/lib/elk.bundled.js').then((m) => new m.default())
    return (await bundled).layout(graph)
  },
}

export interface LayoutOptions {
  /** engine per direction (AUTO runs both at once, so separate workers run them in parallel) */
  elkFor?: (direction: Direction) => ElkEngine
  /** once aborted, a failed layout rejects with the abort reason instead of retrying */
  signal?: AbortSignal
}

export type Direction = 'RIGHT' | 'DOWN'
export type DirectionChoice = Direction | 'AUTO'

export interface Positioned {
  x: number
  y: number
  width: number
  height: number
}

export interface LayoutResult {
  direction: Direction
  positions: Map<string, Positioned>
  width: number
  height: number
}

/** Lay out in the requested direction, or try both and keep the one that fits the screen best */
export async function layoutBest(view: ViewGraph, choice: DirectionChoice, screenW: number, screenH: number, opts: LayoutOptions = {}): Promise<LayoutResult> {
  const run = (d: Direction) => layoutView(view, d, opts.elkFor?.(d), opts.signal)
  if (choice !== 'AUTO') return run(choice)
  const [a, b] = await Promise.all([run('RIGHT'), run('DOWN')])
  const fit = (r: LayoutResult) => Math.min(screenW / Math.max(1, r.width), screenH / Math.max(1, r.height))
  // prefer left-to-right unless top-down is clearly more readable
  return fit(b) > fit(a) * 1.1 ? b : a
}

export async function layoutView(view: ViewGraph, direction: Direction, elk: ElkEngine = inThreadElk, signal?: AbortSignal): Promise<LayoutResult> {
  const parentOf = new Map(view.nodes.map((n) => [n.id, n.parent]))
  const elkNodes = new Map<string, ElkNode>()
  for (const n of view.nodes) {
    elkNodes.set(n.id, {
      id: n.id,
      width: n.width,
      height: n.height,
      children: n.isContainer ? [] : undefined,
      edges: n.isContainer ? [] : undefined,
      layoutOptions: n.isContainer
        ? {
            'elk.padding': '[top=52,left=22,bottom=22,right=22]',
            'elk.algorithm': 'layered',
            'elk.direction': direction,
            'elk.layered.spacing.nodeNodeBetweenLayers': '56',
            'elk.spacing.nodeNode': '26',
            'elk.spacing.componentComponent': '30',
          }
        : undefined,
    })
  }
  const root: ElkNode = {
    id: '__root__',
    children: [],
    edges: [],
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': direction,
      'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
      'elk.layered.spacing.nodeNodeBetweenLayers': direction === 'DOWN' ? '50' : '64',
      'elk.spacing.nodeNode': '30',
      'elk.spacing.componentComponent': '60',
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
      'elk.separateConnectedComponents': 'true',
    },
  }
  for (const n of view.nodes) {
    const p = n.parent && elkNodes.has(n.parent) ? elkNodes.get(n.parent)! : root
    if (!p.children) p.children = []
    p.children.push(elkNodes.get(n.id)!)
  }

  const chain = (id: string) => {
    const out: string[] = []
    let p = parentOf.get(id)
    while (p && !out.includes(p)) {
      out.push(p)
      p = parentOf.get(p)
    }
    return out
  }
  for (const e of view.edges) {
    // place each edge in the lowest common ancestor container
    const a = chain(e.source)
    const b = new Set(chain(e.target))
    const lca = a.find((x) => b.has(x) && x !== e.source && x !== e.target)
    const owner = lca ? elkNodes.get(lca)! : root
    const edge: ElkExtendedEdge = { id: e.id, sources: [e.source], targets: [e.target] }
    ;(owner.edges ??= []).push(edge)
  }

  let res: ElkNode
  try {
    res = await elk.layout(root)
  } catch (err) {
    signal?.throwIfAborted()
    console.warn('ELK hierarchical layout failed, retrying flat', err)
    // fallback: drop cross-hierarchy edges
    const strip = (n: ElkNode) => {
      n.edges = []
      n.children?.forEach(strip)
    }
    strip(root)
    res = await elk.layout(root)
  }

  const out = new Map<string, Positioned>()
  const walk = (n: ElkNode) => {
    for (const c of n.children ?? []) {
      out.set(c.id, { x: c.x ?? 0, y: c.y ?? 0, width: c.width ?? 0, height: c.height ?? 0 })
      walk(c)
    }
  }
  walk(res)
  return { direction, positions: out, width: res.width ?? 0, height: res.height ?? 0 }
}
