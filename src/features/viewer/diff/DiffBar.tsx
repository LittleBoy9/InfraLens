import { ArrowLeftRight, ArrowRight, Filter, X } from 'lucide-react'
import type { ProjectDiff } from '../../../core/model/diff'

interface Props {
  diff: ProjectDiff
  names: { before: string; after: string }
  onlyChanges: boolean
  onOnlyChanges: (v: boolean) => void
  onSwap: () => void
  onExit: () => void
}

/** Compare-mode bar at the top of the canvas: which versions, counts, filter, swap, exit. */
export function DiffBar({ diff, names, onlyChanges, onOnlyChanges, onSwap, onExit }: Props) {
  const { counts } = diff
  return (
    <div className="diff-bar" role="region" aria-label="Compare versions">
      <span className="diff-bar-names" title={`${names.before} → ${names.after}`}>
        <span className="diff-side">before</span>
        <b className="mono">{names.before}</b>
        <ArrowRight size={13} />
        <span className="diff-side">after</span>
        <b className="mono">{names.after}</b>
      </span>
      <span className="diff-counts">
        <span className="dcount added">+{counts.added} added</span>
        <span className="dcount removed">−{counts.removed} removed</span>
        <span className="dcount changed">~{counts.changed} changed</span>
      </span>
      <button className={`btn ghost ${onlyChanges ? 'on-toggle' : ''}`} onClick={() => onOnlyChanges(!onlyChanges)} aria-pressed={onlyChanges} title="Hide everything that did not change">
        <Filter size={14} /> Only changes
      </button>
      <button className="btn ghost" onClick={onSwap} title="Swap which version is before and which is after">
        <ArrowLeftRight size={14} /> Swap
      </button>
      <button className="btn" onClick={onExit} title="Leave compare mode and go back to the normal view">
        <X size={14} /> Exit compare
      </button>
    </div>
  )
}
