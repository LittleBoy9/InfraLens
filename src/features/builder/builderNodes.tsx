import { memo, useContext } from 'react'
import { BaseEdge, EdgeLabelRenderer, getBezierPath, Handle, Position, type EdgeProps, type NodeProps } from '@xyflow/react'
import { AlertTriangle, CircleAlert, HardDrive, HeartPulse, Trash2, X } from 'lucide-react'
import { Icon } from '../../components/Icon'
import { useReducedMotion } from '../../components/useReducedMotion'
import { CATEGORIES } from '../../core/model/catalog'
import { templateById } from './templates'
import { awsTemplate } from './aws/templates'
import { awsCount, awsSummary } from './aws/model'
import { utilStatus } from './loadModel'
import { BuilderContext, type LinkEdge, type SvcNode } from './context'

const fmtRps = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : n >= 10 ? n.toFixed(0) : n.toFixed(1))

export const ServiceNode = memo(function ServiceNode({ data, selected }: NodeProps<SvcNode>) {
  const s = data.svc
  const aws = awsTemplate(s.template)
  const t = aws ?? templateById(s.template)
  const count = aws ? awsCount(s) : s.replicas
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
          {count !== undefined && count > 1 ? <span className="nbadge">×{count}</span> : null}
        </div>
        <div className="bnode-sub">{aws ? awsSummary(s) : s.build ? `build ./${s.name}` : s.image || 'no image'}</div>
        {aws ? (
          <div className="bnode-chips">
            <span className="bchip" title={`Becomes ${aws.resource}`}>
              {aws.label}
            </span>
          </div>
        ) : (
        <div className="bnode-chips">
          {s.hostPort ? <span className="bchip pub">:{s.hostPort}</span> : s.containerPort ? <span className="bchip">{s.containerPort}</span> : null}
          {s.healthcheck ? (
            <span className="bchip" title="Health check">
              <HeartPulse size={11} />
            </span>
          ) : null}
          {s.volume && !aws && templateById(s.template).volumeMount ? (
            <span className="bchip" title="Persistent volume">
              <HardDrive size={11} />
            </span>
          ) : null}
        </div>
        )}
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
  // SMIL <animateMotion> ignores CSS, so reduced motion has to skip the packets here
  const reduceMotion = useReducedMotion()
  const [path, lx, ly] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition })
  const link = data?.link
  const rps = linkRps?.get(id) ?? 0
  const width = live ? Math.min(9, 1.6 + Math.log10(1 + rps) * 1.8) : selected ? 2.6 : 1.8
  const isProxy = proxyIds.has(source)
  const label = live ? `${fmtRps(rps)}/s` : link ? (isProxy ? `weight ${link.calls}` : link.calls === 1 ? '' : `×${link.calls}`) : ''
  return (
    <>
      <BaseEdge id={id} path={path} className={`bedge ${selected ? 'sel' : ''} ${live ? (rps > 0 ? 'flow' : 'off') : ''}`} style={{ strokeWidth: width }} markerEnd="url(#tv-arrow-base)" interactionWidth={18} />
      {live && rps > 0 && !reduceMotion ? (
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
