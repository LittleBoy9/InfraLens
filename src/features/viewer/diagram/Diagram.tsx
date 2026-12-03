import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import {
  Background, BackgroundVariant, Controls, MiniMap, ReactFlow, useNodesState, useReactFlow, getViewportForBounds,
} from '@xyflow/react'
import type { toPng } from 'html-to-image'
import '@xyflow/react/style.css'
import type { ViewGraph } from '../../../core/model/view'
import type { Direction, DirectionChoice, Positioned } from '../../../core/model/layout'
import { createLayoutRunner, type LayoutRunner } from './layoutWorker'
import { DiagramContext, type DiagramCtx } from './context'
import type { TfFlowNode } from './nodes'
import type { FlowEdgeT } from './edges'
import { nodeTypes, edgeTypes } from './flowTypes'
import { kindColor } from './kindColor'
import { EdgeMarkers } from '../../../components/EdgeMarkers'
import { useReducedMotion } from '../../../components/useReducedMotion'

export interface DiagramHandle {
  focusNodes: (ids: string[], opts?: { duration?: number; maxZoom?: number }) => void
  fit: () => void
  /**
   * Render the whole diagram (not just the visible part) with `render` — e.g. html-to-image's
   * toPng/toBlob — after preparing the DOM so edges and arrowheads survive the clone.
   */
  capture: <T>(render: (el: HTMLElement, options: CaptureOptions) => Promise<T>) => Promise<T>
  /** `read` applied to one rendered icon <svg> per icon name on the canvas (off-screen nodes are rendered first) */
  icons: <T>(read: (svg: SVGSVGElement) => T) => Promise<Map<string, T>>
  /** current node boxes (relative to their container) and the layout direction in use */
  layout: () => { direction: Direction; positions: Map<string, Positioned> }
}

export type CaptureOptions = NonNullable<Parameters<typeof toPng>[1]>

interface Props {
  view: ViewGraph
  ctx: Omit<DiagramCtx, 'focus' | 'direction' | 'reducedMotion'>
  direction: DirectionChoice
  theme: 'dark' | 'light'
  onSelect: (id: string | null) => void
  /** extra emphasis (e.g. from sidebar hover) */
  externalFocus: Set<string> | null
}

export const Diagram = forwardRef<DiagramHandle, Props>(function Diagram({ view, ctx, direction, theme, onSelect, externalFocus }, ref) {
  const rf = useReactFlow<TfFlowNode, FlowEdgeT>()
  const [nodes, setNodes, onNodesChange] = useNodesState<TfFlowNode>([])
  const [hovered, setHovered] = useState<string | null>(null)
  const [laidOut, setLaidOut] = useState(false)
  const [usedDir, setUsedDir] = useState<Direction>('RIGHT')
  const usedDirRef = useRef<Direction>('RIGHT')
  const layoutToken = useRef(0)
  // ELK runs in Web Workers (main-thread fallback); a new run supersedes the previous one
  const runnerRef = useRef<LayoutRunner | null>(null)
  useEffect(() => () => runnerRef.current?.dispose(), [])
  const reducedMotion = useReducedMotion()
  // read inside async callbacks / imperative handlers without re-running layout
  const reducedRef = useRef(reducedMotion)
  useEffect(() => {
    reducedRef.current = reducedMotion
  }, [reducedMotion])
  const rootRef = useRef<HTMLDivElement>(null)
  const [exporting, setExporting] = useState(false)

  // ---------- layout whenever the view or direction changes
  useEffect(() => {
    const token = ++layoutToken.current
    setLaidOut(false)
    const box = document.querySelector('.canvas')?.getBoundingClientRect()
    runnerRef.current ??= createLayoutRunner()
    runnerRef.current.run(view, direction, box?.width || 1200, box?.height || 800).then((res) => {
      if (!res || token !== layoutToken.current) return
      const pos = res.positions
      setUsedDir(res.direction)
      usedDirRef.current = res.direction
      const depth = (id: string) => {
        let d = 0
        let p = view.nodes.find((n) => n.id === id)?.parent
        while (p) {
          d++
          p = view.nodes.find((n) => n.id === p)?.parent
        }
        return d
      }
      const ordered = [...view.nodes].sort((a, b) => depth(a.id) - depth(b.id))
      setNodes(
        ordered.map((n) => {
          const p = pos.get(n.id) ?? { x: 0, y: 0, width: n.width, height: n.height }
          return {
            id: n.id,
            type: n.isContainer ? 'container' : 'tf',
            position: { x: p.x, y: p.y },
            parentId: n.parent,
            data: { tf: n.node, isContainer: n.isContainer },
            style: n.isContainer ? { width: p.width, height: p.height } : { width: n.width, height: n.height },
            width: p.width,
            height: p.height,
            zIndex: n.isContainer ? depth(n.id) * -1 - 1 : undefined,
          } satisfies TfFlowNode
        }),
      )
      setLaidOut(true)
      // ELK already knows the exact graph size, so fit from that (no need to wait for DOM measurement)
      const w = box?.width || 1200
      const h = box?.height || 800
      const top = 48 // leave room for the hint pill at the top of the canvas
      const vp = getViewportForBounds({ x: 0, y: 0, width: res.width, height: res.height }, w, h - top, 0.08, 1.1, 0.05)
      rf.setViewport({ ...vp, y: vp.y + top }, { duration: reducedRef.current ? 0 : 450 })
    })
  }, [view, direction, setNodes, rf])

  const edges: FlowEdgeT[] = useMemo(
    () =>
      view.edges.map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        type: 'flow',
        data: { labels: e.labels, kind: e.style },
      })),
    [view],
  )

  // ---------- adjacency for highlight
  const adj = useMemo(() => {
    const up = new Map<string, string[]>()
    const down = new Map<string, string[]>()
    for (const e of view.edges) {
      ;(down.get(e.source) ?? down.set(e.source, []).get(e.source)!).push(e.target)
      ;(up.get(e.target) ?? up.set(e.target, []).get(e.target)!).push(e.source)
    }
    return { up, down }
  }, [view])

  const focus = useMemo(() => {
    if (externalFocus) return externalFocus
    const walk = (start: string, m: Map<string, string[]>, deep: boolean, out: Set<string>) => {
      const stack = [start]
      while (stack.length) {
        const id = stack.pop()!
        for (const n of m.get(id) ?? []) {
          if (out.has(n)) continue
          out.add(n)
          if (deep) stack.push(n)
        }
      }
    }
    const id = hovered ?? ctx.selected
    if (!id || !view.nodes.some((n) => n.id === id)) return null
    const out = new Set<string>([id])
    const deep = !hovered // selection shows the whole chain, hover just neighbours
    walk(id, adj.up, deep, out)
    walk(id, adj.down, deep, out)
    // keep ancestors (containers) visible
    for (const n of view.nodes) if (out.has(n.id) && n.parent) out.add(n.parent)
    return out
  }, [hovered, ctx.selected, adj, view, externalFocus])

  const fullCtx: DiagramCtx = useMemo(() => ({ ...ctx, direction: usedDir, focus, reducedMotion }), [ctx, focus, usedDir, reducedMotion])

  useImperativeHandle(
    ref,
    () => ({
      focusNodes: (ids, opts) => {
        const present = ids.filter((id) => rf.getNode(id))
        if (!present.length) return
        rf.fitView({ nodes: present.map((id) => ({ id })), duration: reducedRef.current ? 0 : (opts?.duration ?? 600), padding: 0.35, maxZoom: opts?.maxZoom ?? 1.15 })
      },
      fit: () => rf.fitView({ padding: 0.12, duration: reducedRef.current ? 0 : 500 }),
      capture: async (render) => {
        const root = rootRef.current
        const el = root?.querySelector<HTMLElement>('.react-flow__viewport')
        if (!root || !el) throw new Error('Diagram is not ready')
        // large graphs only render on-screen nodes; render everything while capturing
        setExporting(true)
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
        // arrowhead <marker>s live outside the viewport, so url(#…) wouldn't resolve in the clone
        const markers = root.querySelector(':scope > svg.edge-markers')?.cloneNode(true) as SVGElement | undefined
        if (markers) el.prepend(markers)
        // html-to-image deep-clones <svg> without copying styles onto its children, so edge
        // paths would lose their stylesheet stroke (only the arrowheads survived). Inline the
        // computed paint for the capture and restore the original style attributes afterwards.
        const restore = inlineSvgPaint(el)
        try {
          // instance method: absolute positions for nodes inside containers
          const bounds = rf.getNodesBounds(rf.getNodes())
          const pad = 40
          const width = Math.min(8000, Math.max(800, bounds.width * 1.5 + pad * 2))
          const height = Math.min(8000, Math.max(600, bounds.height * 1.5 + pad * 2))
          const vp = getViewportForBounds(bounds, width, height, 0.2, 3, pad)
          const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#000000'
          return await render(el, {
            backgroundColor: bg,
            width,
            height,
            pixelRatio: 1,
            style: { width: `${width}px`, height: `${height}px`, transform: `translate(${vp.x}px, ${vp.y}px) scale(${vp.zoom})` },
          })
        } finally {
          restore()
          markers?.remove()
          setExporting(false)
        }
      },
      icons: async (read) => {
        const root = rootRef.current
        if (!root) throw new Error('Diagram is not ready')
        setExporting(true)
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
        try {
          const out = new Map<string, ReturnType<typeof read>>()
          for (const n of rf.getNodes()) {
            const name = n.data.tf.icon
            if (out.has(name)) continue
            const svg = root.querySelector(`.react-flow__node[data-id="${CSS.escape(n.id)}"] :is(.tnode-icon, .small-icon, .tcontainer-icon) svg`)
            if (svg instanceof SVGSVGElement) out.set(name, read(svg))
          }
          return out
        } finally {
          setExporting(false)
        }
      },
      layout: () => {
        const positions = new Map<string, Positioned>()
        for (const n of rf.getNodes()) {
          // child positions are relative to their container, as in ELK and draw.io
          positions.set(n.id, { x: n.position.x, y: n.position.y, width: n.width ?? n.measured?.width ?? 0, height: n.height ?? n.measured?.height ?? 0 })
        }
        return { direction: usedDirRef.current, positions }
      },
    }),
    [rf],
  )

  const onNodeClick = useCallback((_: React.MouseEvent, n: TfFlowNode) => onSelect(n.id), [onSelect])

  return (
    <DiagramContext.Provider value={fullCtx}>
      <div ref={rootRef} className={`diagram ${laidOut ? 'ready' : 'loading'} ${ctx.sim ? 'simulating' : ''} ${ctx.diff ? 'diffing' : ''}`}>
        <EdgeMarkers />
        <ReactFlow<TfFlowNode, FlowEdgeT>
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodesChange={onNodesChange}
          onNodeClick={onNodeClick}
          onNodeMouseEnter={(_, n) => setHovered(n.data.isContainer ? null : n.id)}
          onNodeMouseLeave={() => setHovered(null)}
          onPaneClick={() => onSelect(null)}
          nodesConnectable={false}
          minZoom={0.08}
          maxZoom={2.5}
          forceColorMode={theme}
          attributionPosition="top-right"
          onlyRenderVisibleElements={nodes.length > 400 && !exporting}
        >
          <Background variant={BackgroundVariant.Dots} gap={22} size={1.4} color="var(--bg-grid)" />
          <Controls showInteractive={false} position="bottom-right" />
          <MiniMap
            position="bottom-left"
            style={{ width: 150, height: 96 }}
            pannable
            zoomable
            nodeColor={(n) => ((n as TfFlowNode).data?.isContainer ? 'transparent' : kindColor((n as TfFlowNode).data.tf))}
            nodeStrokeColor={(n) => ((n as TfFlowNode).data?.isContainer ? kindColor((n as TfFlowNode).data.tf) : 'transparent')}
            nodeStrokeWidth={3}
            nodeBorderRadius={6}
          />
        </ReactFlow>
        {!laidOut ? <div className="diagram-loading">Laying out diagram…</div> : null}
      </div>
    </DiagramContext.Provider>
  )
})

const SVG_PAINT = ['stroke', 'stroke-width', 'stroke-dasharray', 'stroke-linecap', 'stroke-opacity', 'fill', 'fill-opacity', 'opacity'] as const

/** Copy computed SVG paint onto inline styles under `root`; returns a function that undoes it. */
function inlineSvgPaint(root: Element): () => void {
  const saved: [Element, string | null][] = []
  for (const node of root.querySelectorAll('svg *')) {
    if (!(node instanceof SVGElement) || node.closest('defs')) continue
    const cs = getComputedStyle(node)
    saved.push([node, node.getAttribute('style')])
    for (const p of SVG_PAINT) node.style.setProperty(p, cs.getPropertyValue(p))
    node.style.setProperty('animation', 'none')
  }
  return () => {
    for (const [node, style] of saved) {
      if (style === null) node.removeAttribute('style')
      else node.setAttribute('style', style)
    }
  }
}
