import { CONTAINER_RANK, GLUE_PATTERN } from './catalog'
import { isTerraformFamily, type Project, type InfraNode } from './build'

export type ViewMode = 'easy' | 'detailed'

export interface ViewNode {
  id: string
  node: InfraNode
  parent?: string
  isContainer: boolean
  width: number
  height: number
}

export type EdgeStyle = 'ref' | 'explicit' | 'glue'

export interface ViewEdge {
  id: string
  source: string
  target: string
  labels: string[]
  style: EdgeStyle
}

export interface ViewGraph {
  nodes: ViewNode[]
  edges: ViewEdge[]
  /** visible node id for every model node (hidden ones map to a visible stand-in if any) */
  hiddenCount: number
}

const isGlue = (n: InfraNode) => n.kind === 'resource' && (n.glue ?? (isTerraformFamily(n.format) && GLUE_PATTERN.test(n.type)))
const rankOf = (n: InfraNode) => n.containerRank ?? (Object.hasOwn(CONTAINER_RANK, n.type) ? CONTAINER_RANK[n.type] : undefined)

function sizeFor(n: InfraNode, mode: ViewMode) {
  if (n.kind === 'variable' || n.kind === 'local' || n.kind === 'output' || n.kind === 'provider') return { width: 200, height: 50 }
  return mode === 'easy' ? { width: 240, height: 66 } : { width: 260, height: 70 }
}

export function computeView(project: Project, mode: ViewMode): ViewGraph {
  const { nodes } = project
  const visible = new Set<string>()
  for (const n of nodes.values()) {
    if (n.kind === 'module' && n.expanded) {
      visible.add(n.id) // container
      continue
    }
    if (mode === 'detailed') visible.add(n.id)
    else if (n.easy || (n.kind === 'resource' && !isGlue(n)) || n.kind === 'module') visible.add(n.id)
  }

  // expanded modules are drawn as boxes: a reference to one (depends_on = [module.x], or
  // module.x.out without a matching output) becomes an edge to the box itself
  const passThrough = (n: InfraNode) => !visible.has(n.id)

  // collapse deps through hidden nodes, keep first `via` label
  const memo = new Map<string, Map<string, { via: string; explicit: boolean }>>()
  const visibleDeps = (id: string, stack = new Set<string>()): Map<string, { via: string; explicit: boolean }> => {
    if (memo.has(id)) return memo.get(id)!
    const out = new Map<string, { via: string; explicit: boolean }>()
    if (stack.has(id)) return out
    stack.add(id)
    const n = nodes.get(id)
    if (n)
      for (const d of n.deps) {
        const t = nodes.get(d.target)
        if (!t) continue
        if (!passThrough(t)) {
          if (!out.has(t.id)) out.set(t.id, { via: d.via, explicit: d.explicit })
        } else if (!isGlue(t)) {
          for (const [k, v] of visibleDeps(t.id, stack)) if (!out.has(k)) out.set(k, { via: mode === 'easy' ? d.via : v.via, explicit: d.explicit || v.explicit })
        }
      }
    stack.delete(id)
    memo.set(id, out)
    return out
  }

  // ---------- edges
  const edgeMap = new Map<string, ViewEdge>()
  const addEdge = (source: string, target: string, label: string, style: EdgeStyle) => {
    if (source === target) return
    const id = `${source}->${target}`
    const e = edgeMap.get(id)
    if (e) {
      if (label && !e.labels.includes(label)) e.labels.push(label)
      if (style === 'ref') e.style = 'ref'
      return
    }
    edgeMap.set(id, { id, source, target, labels: label ? [label] : [], style })
  }

  if (mode === 'detailed') {
    for (const n of nodes.values()) {
      if (!visible.has(n.id)) continue
      for (const d of n.deps) {
        const t = nodes.get(d.target)
        if (t) addEdge(t.id, n.id, d.via, d.explicit ? 'explicit' : 'ref')
      }
    }
  } else {
    for (const n of nodes.values()) {
      if (isGlue(n)) {
        const vd = [...visibleDeps(n.id).keys()]
        const label = n.friendly.replace(/^.*?(Association|Attachment|Membership|Binding|Route)$/i, '$1').toLowerCase()
        for (let i = 1; i < vd.length; i++) addEdge(vd[i], vd[0], label, 'glue')
        continue
      }
      if (!visible.has(n.id)) continue
      for (const [k, v] of visibleDeps(n.id)) addEdge(k, n.id, v.via, v.explicit ? 'explicit' : 'ref')
    }
  }

  // ---------- containment
  const parent = new Map<string, string | undefined>()
  const moduleParent = (n: InfraNode) => n.moduleId
  if (mode === 'easy') {
    const depsOf = new Map<string, string[]>()
    for (const e of edgeMap.values()) {
      if (e.style === 'glue') continue
      ;(depsOf.get(e.target) ?? depsOf.set(e.target, []).get(e.target)!).push(e.source)
    }
    const resolving = new Set<string>()
    const chain = (id: string): string[] => {
      const out: string[] = [id]
      let p = getParent(id)
      while (p && !out.includes(p)) {
        out.push(p)
        p = getParent(p)
      }
      return out
    }
    const getParent = (id: string): string | undefined => {
      if (parent.has(id)) return parent.get(id)
      const n = nodes.get(id)!
      if (resolving.has(id)) return moduleParent(n)
      if (n.kind === 'module' && n.expanded) {
        // module boxes stay where their module call is; only resources nest by rank
        parent.set(id, moduleParent(n))
        return moduleParent(n)
      }
      resolving.add(id)
      const ownRank = rankOf(n) ?? 100
      let best: string[] = []
      let bestRank = -1
      for (const s of depsOf.get(id) ?? []) {
        const t = nodes.get(s)
        if (!t || t.moduleId !== n.moduleId) continue
        const r = rankOf(t)
        if (r === undefined || r >= ownRank) continue
        if (r > bestRank) {
          bestRank = r
          best = [s]
        } else if (r === bestRank && !best.includes(s)) best.push(s)
      }
      let result: string | undefined = moduleParent(n)
      if (best.length === 1) result = best[0]
      else if (best.length > 1) {
        const chains = best.map(chain)
        const common = chains[0].find((c) => chains.every((ch) => ch.includes(c)))
        result = common ?? moduleParent(n)
      }
      resolving.delete(id)
      parent.set(id, result)
      return result
    }
    for (const id of visible) getParent(id)
  } else {
    for (const id of visible) parent.set(id, moduleParent(nodes.get(id)!))
  }

  // containers = expanded modules + anything that has children
  const hasChildren = new Set<string>()
  for (const [, p] of parent) if (p) hasChildren.add(p)

  const ancestors = (id: string) => {
    const out = new Set<string>()
    let p = parent.get(id)
    while (p && !out.has(p)) {
      out.add(p)
      p = parent.get(p)
    }
    return out
  }

  const viewNodes: ViewNode[] = []
  for (const id of visible) {
    const n = nodes.get(id)!
    const isContainer = (n.kind === 'module' && !!n.expanded) || hasChildren.has(id)
    if (n.kind === 'module' && n.expanded && !hasChildren.has(id)) {
      // empty local module: show as a normal block
      viewNodes.push({ id, node: n, parent: parent.get(id), isContainer: false, ...sizeFor(n, mode) })
      continue
    }
    viewNodes.push({ id, node: n, parent: parent.get(id), isContainer, ...sizeFor(n, mode) })
  }

  // drop edges implied by nesting (subnet -> instance inside that subnet)
  const edges = [...edgeMap.values()].filter((e) => {
    if (!visible.has(e.source) || !visible.has(e.target)) return false
    if (mode === 'easy' && e.style !== 'glue' && ancestors(e.target).has(e.source)) return false
    return true
  })

  return { nodes: viewNodes, edges, hiddenCount: nodes.size - visible.size }
}
