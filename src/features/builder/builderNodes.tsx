import { createContext, memo, useContext } from 'react'
import { BaseEdge, EdgeLabelRenderer, getBezierPath, Handle, Position, type Edge, type EdgeProps, type Node, type NodeProps } from '@xyflow/react'
import { AlertTriangle, CircleAlert, HardDrive, HeartPulse, Trash2, X } from 'lucide-react'
import { Icon } from '../../components/Icon'
import { CATEGORIES } from '../../core/model/catalog'
import type { Link, Service } from './design'
import type { SvcTick } from './loadModel'
import { templateById } from './templates'
import { utilStatus } from './charts'
import type { Severity } from './validate'

export interface BuilderCtx {
  issues: Map<string, Severity>
  /** live load numbers during a test playback */
  live: Record<string, SvcTick> | null
  /** traffic per link during playback */
  linkRps: Map<string, number> | null
  proxyIds: Set<string>
  onDeleteService?: (id: string) => void
  onDeleteLink?: (id: string) => void
}
export const BuilderContext = createContext<BuilderCtx>({ issues: new Map(), live: null, linkRps: null, proxyIds: new Set() })

export type SvcNode = Node<{ svc: Service }, 'svc'>
export type LinkEdge = Edge<{ link: Link }, 'link'>

const fmtRps = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : n >= 10 ? n.toFixed(0) : n.toFixed(1))

export const ServiceNode = memo(function ServiceNode({ data, selected }: NodeProps<SvcNode>) {
  const s = data.svc
  const t = templateById(s.template)
  const { issues, live, onDeleteService } = useContext(BuilderContext)
  const sev = issues.get(s.id)
  const color = CATEGORIES[t.category].color
  const l = live?.[s.id]
  const st = l ? utilStatus(l.util) : null
  return (
    <div className={`bnode ${selected ? 'sel' : ''} ${l ? `live s-${st}` : ''} ${live && !l ? 'idle' : ''}`} style={{ '--nc': color } as React.CSSProperties}>
      <Handle type="target" position={Position.Left} className="bhandle" />
      <div className="bnode-icon">
        <Icon name={t.icon} size={18} />
      </div>
      <div className="bnode-text">
        <div className="bnode-name">
          {s.name}
          {s.replicas > 1 ? <span className="nbadge">×{s.replicas}</span> : null}
        </div>
        <div className="bnode-sub">{s.build ? `build ./${s.name}` : s.image || 'no image'}</div>
        <div className="bnode-chips">
          {s.hostPort ? <span className="bchip pub">:{s.hostPort}</span> : s.containerPort ? <span className="bchip">{s.containerPort}</span> : null}
          {s.healthcheck ? (
            <span className="bchip" title="Health check">
              <HeartPulse size={11} />
            </span>
          ) : null}
          {s.volume && t.volumeMount ? (
            <span className="bchip" title="Persistent volume">
              <HardDrive size={11} />
            </span>
          ) : null}
        </div>
      </div>
      {!live && onDeleteService ? (
        <button
          className="bnode-del nodrag nopan"
          title={`Delete ${s.name}`}
          aria-label={`Delete ${s.name}`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation()
            onDeleteService(s.id)
          }}
        >
          <Trash2 size={13} />
        </button>
      ) : null}
      {sev && sev !== 'info' && !l ? (
        <span className={`bnode-issue ${sev}`} title={sev === 'error' ? 'Has errors' : 'Has warnings'}>
          {sev === 'error' ? <CircleAlert size={14} /> : <AlertTriangle size={13} />}
        </span>
      ) : null}
      {l ? (
        <div className={`bnode-live s-${st}`}>
          <b>{Math.round(l.util * 100)}%</b> {fmtRps(l.arrival)} req/s
        </div>
      ) : null}
      <Handle type="source" position={Position.Right} className="bhandle" />
    </div>
  )
})

export const LinkEdgeView = memo(function LinkEdgeView(p: EdgeProps<LinkEdge>) {
  const { id, source, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, selected } = p
  const { linkRps, live, proxyIds, onDeleteLink } = useContext(BuilderContext)
  const [path, lx, ly] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition })
  const link = data?.link
  const rps = linkRps?.get(id) ?? 0
  const width = live ? Math.min(9, 1.6 + Math.log10(1 + rps) * 1.8) : selected ? 2.6 : 1.8
  const isProxy = proxyIds.has(source)
  const label = live ? `${fmtRps(rps)}/s` : link ? (isProxy ? `weight ${link.calls}` : link.calls === 1 ? '' : `×${link.calls}`) : ''
  return (
    <>
      <BaseEdge id={id} path={path} className={`bedge ${selected ? 'sel' : ''} ${live ? (rps > 0 ? 'flow' : 'off') : ''}`} style={{ strokeWidth: width }} markerEnd="url(#tv-arrow-base)" interactionWidth={18} />
      {live && rps > 0 ? (
        <circle r={Math.min(5, 2.5 + width / 4)} className="bedge-dot">
          <animateMotion dur={`${Math.max(0.35, 1.6 - Math.log10(1 + rps) * 0.35)}s`} repeatCount="indefinite" path={path} />
        </circle>
      ) : null}
      {label || link?.waitHealthy || (selected && !live) ? (
        <EdgeLabelRenderer>
          <div className={`bedge-label ${selected ? 'sel' : ''}`} style={{ transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)` }}>
            {link?.waitHealthy && !live ? <HeartPulse size={10} /> : null}
            {label}
            {selected && !live && onDeleteLink ? (
              <button
                className="bedge-del nodrag nopan"
                title="Remove connection"
                aria-label="Remove connection"
                onClick={(e) => {
                  e.stopPropagation()
                  onDeleteLink(id)
                }}
              >
                <X size={11} />
              </button>
            ) : null}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  )
})

export const builderNodeTypes = { svc: ServiceNode }
export const builderEdgeTypes = { link: LinkEdgeView }
