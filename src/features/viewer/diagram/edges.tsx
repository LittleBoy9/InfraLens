import { memo } from 'react'
import { BaseEdge, EdgeLabelRenderer, getBezierPath, type Edge, type EdgeProps } from '@xyflow/react'
import type { EdgeStyle } from '../../../core/model/view'
import { useDiagram } from './context'

export type FlowEdgeData = { labels: string[]; kind: EdgeStyle }
export type FlowEdgeT = Edge<FlowEdgeData, 'flow'>

export const FlowEdge = memo(function FlowEdge(props: EdgeProps<FlowEdgeT>) {
  const { id, source, target, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data } = props
  const { focus, sim, mode, searchHits, showAllLabels, reducedMotion, diff } = useDiagram()
  const [path, lx, ly] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, curvature: 0.3 })

  const related = !!focus && focus.has(source) && focus.has(target)
  const dim = (!!focus && !related) || (!!searchHits && !(searchHits.has(source) || searchHits.has(target)))

  let state = 'idle'
  if (sim) {
    const s = sim.status.get(source)
    const t = sim.status.get(target)
    if (sim.kind === 'apply') {
      if (t === 'active') state = 'flowing'
      else if (t === 'done') state = 'done'
      else if (s === 'done' || s === undefined) state = 'ready'
      else state = 'pending'
    } else {
      // destroy: dependents (target) go first, then the dependency (source)
      if (s === 'active') state = 'flowing'
      else if (t === 'done' || t === 'active') state = t === 'done' ? 'done' : 'ready'
      else state = 'pending'
    }
  }
  if (related) state = sim ? state : 'hl'

  const kind = data?.kind ?? 'ref'
  const diffCls = diff ? `diff-${diff.edges.get(id) ?? 'same'}` : ''
  const cls = `fedge k-${kind} s-${state} ${dim ? 'dim' : ''} ${sim?.kind === 'destroy' ? 'destroy' : ''} ${diffCls}`
  const marker = `url(#tv-arrow-${state === 'hl' || state === 'flowing' ? 'hl' : state === 'done' ? 'done' : 'base'})`
  const labels = data?.labels ?? []
  const showLabel = labels.length > 0 && !dim && (related || showAllLabels || (mode === 'detailed' && !focus && !sim) || kind === 'glue')
  const animate = !reducedMotion && (state === 'flowing' || state === 'hl')

  return (
    <>
      <BaseEdge id={id} path={path} className={cls} markerEnd={marker} interactionWidth={14} />
      {animate ? (
        <circle r={state === 'flowing' ? 4 : 3} className={`fedge-dot ${sim?.kind === 'destroy' ? 'destroy' : ''}`}>
          <animateMotion dur={state === 'flowing' ? '0.9s' : '1.6s'} repeatCount="indefinite" path={path} keyPoints={sim?.kind === 'destroy' ? '1;0' : '0;1'} keyTimes="0;1" calcMode="linear" />
        </circle>
      ) : null}
      {showLabel ? (
        <EdgeLabelRenderer>
          <div
            className={`fedge-label k-${kind} ${related ? 'hl' : ''}`}
            style={{ transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)` }}
            title={labels.join(', ')}
          >
            {shortLabel(labels)}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  )
})

function shortLabel(labels: string[]) {
  const l = labels.map((x) => x.split('.').pop()!)
  const uniq = [...new Set(l)]
  return uniq.length > 2 ? `${uniq.slice(0, 2).join(', ')} +${uniq.length - 2}` : uniq.join(', ')
}

