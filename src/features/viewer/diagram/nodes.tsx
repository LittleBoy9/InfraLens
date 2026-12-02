import { memo } from 'react'
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import { Check, Loader2, X } from 'lucide-react'
import { Icon } from '../../../components/Icon'
import type { InfraNode } from '../../../core/model/build'
import type { DiffStatus } from '../../../core/model/diff'
import { useDiagram, type SimStatus } from './context'
import { kindColor } from './kindColor'

export type TfNodeData = { tf: InfraNode; isContainer: boolean }
export type TfFlowNode = Node<TfNodeData, 'tf' | 'container'>


function countBadge(n: InfraNode) {
  if (n.count) {
    const lit = /^\d+$/.test(n.count.trim()) ? n.count.trim() : 'N'
    return <span className="nbadge" title={`count = ${n.count}`}>×{lit}</span>
  }
  if (n.forEach) return <span className="nbadge" title={`for_each = ${n.forEach}`}>for_each</span>
  return null
}

function StatusMark({ s, kind }: { s?: SimStatus; kind: 'apply' | 'destroy' }) {
  if (!s || s === 'pending') return null
  if (s === 'active')
    return (
      <span className={`nstatus active ${kind}`}>
        <Loader2 size={12} className="spin" />
      </span>
    )
  return <span className={`nstatus done ${kind}`}>{kind === 'apply' ? <Check size={12} strokeWidth={3} /> : <X size={12} strokeWidth={3} />}</span>
}

const DIFF_TEXT: Record<Exclude<DiffStatus, 'unchanged'>, string> = { added: '+ added', removed: '− removed', changed: '~ changed' }

/** compare mode badge: always text, never colour alone */
function DiffMark({ s }: { s?: DiffStatus }) {
  if (!s || s === 'unchanged') return null
  return <span className={`ndiff ${s}`}>{DIFF_TEXT[s]}</span>
}

function useNodeState(id: string) {
  const { selected, focus, sim, searchHits, diff } = useDiagram()
  const s = sim?.status.get(id)
  const d = diff ? (diff.nodes.get(id) ?? 'unchanged') : undefined
  const cls = [
    selected === id ? 'is-selected' : '',
    focus && !focus.has(id) ? 'is-dim' : '',
    focus?.has(id) && selected !== id ? 'is-related' : '',
    searchHits && !searchHits.has(id) ? 'is-dim' : '',
    searchHits?.has(id) ? 'is-hit' : '',
    sim ? `sim-${sim.kind} sim-${s ?? 'none'}` : '',
    d ? `diff-${d}` : '',
  ]
  return { cls: cls.filter(Boolean).join(' '), status: s, simKind: sim?.kind ?? 'apply', diff: d }
}

function Handles() {
  const { direction } = useDiagram()
  const horiz = direction === 'RIGHT'
  return (
    <>
      <Handle type="target" position={horiz ? Position.Left : Position.Top} isConnectable={false} />
      <Handle type="source" position={horiz ? Position.Right : Position.Bottom} isConnectable={false} />
    </>
  )
}

export const ResourceNode = memo(function ResourceNode({ id, data }: NodeProps<TfFlowNode>) {
  const n = data.tf
  const { mode } = useDiagram()
  const { cls, status, simKind, diff } = useNodeState(id)
  const color = kindColor(n)
  const small = n.kind === 'variable' || n.kind === 'local' || n.kind === 'output' || n.kind === 'provider'

  if (small) {
    const label = n.pillLabel ?? (n.kind === 'variable' ? 'var' : n.kind === 'local' ? 'local' : n.kind === 'output' ? 'output' : 'provider')
    return (
      <div className={`tnode small kind-${n.kind} ${cls}`} style={{ '--nc': color } as React.CSSProperties}>
        <Handles />
        <span className="small-icon">
          <Icon name={n.icon} size={14} />
        </span>
        <div className="tnode-text">
          <div className="small-kind">{label}</div>
          <div className="tnode-name mono" title={n.name}>
            {n.name}
          </div>
        </div>
        <DiffMark s={diff} />
      </div>
    )
  }

  return (
    <div className={`tnode kind-${n.kind} ${cls}`} style={{ '--nc': color } as React.CSSProperties}>
      <Handles />
      <div className="tnode-icon">
        <Icon name={n.icon} size={18} />
      </div>
      <div className="tnode-text">
        <div className="tnode-title">
          <span className="tnode-name" title={n.name}>
            {n.name}
          </span>
          {countBadge(n)}
          {n.kind === 'data' ? <span className="nbadge data">{n.format === 'terraform' ? 'read' : 'pull'}</span> : null}
        </div>
        <div className="tnode-type" title={n.type}>
          {mode === 'easy' ? (n.kind === 'module' ? `module · ${shortSrc(n.source)}` : n.friendly) : n.kind === 'module' ? shortSrc(n.source) : n.type}
        </div>
      </div>
      <StatusMark s={status} kind={simKind} />
      <DiffMark s={diff} />
    </div>
  )
})

function shortSrc(s?: string) {
  if (!s) return 'module'
  return s.length > 34 ? '…' + s.slice(-33) : s
}

export const ContainerNode = memo(function ContainerNode({ id, data }: NodeProps<TfFlowNode>) {
  const n = data.tf
  const { cls, status, simKind, diff } = useNodeState(id)
  const color = kindColor(n)
  const isModule = n.kind === 'module'
  return (
    <div className={`tcontainer ${isModule ? 'is-module' : ''} ${cls}`} style={{ '--nc': color } as React.CSSProperties}>
      <Handles />
      <div className="tcontainer-head">
        <span className="tcontainer-icon">
          <Icon name={n.icon} size={14} />
        </span>
        <span className="tcontainer-name">{n.name}</span>
        <span className="tcontainer-type">{isModule ? `module · ${shortSrc(n.source)}` : n.friendly}</span>
        {countBadge(n)}
        <StatusMark s={status} kind={simKind} />
        <DiffMark s={diff} />
      </div>
    </div>
  )
})

