import { useMemo } from 'react'
import { nodeLabel, type InfraNode } from '../../../core/model/build'
import type { DiffStatus, NodeDiff, ProjectDiff } from '../../../core/model/diff'
import { Icon } from '../../../components/Icon'
import { kindColor } from '../diagram/kindColor'
import { changeSummary } from './format'

interface Props {
  diff: ProjectDiff
  selected: string | null
  onPick: (id: string) => void
  onHover: (id: string | null) => void
  visibleIds: Set<string>
}

const GROUPS: { status: Exclude<DiffStatus, 'unchanged'>; label: string; mark: string }[] = [
  { status: 'added', label: 'Added', mark: '+' },
  { status: 'removed', label: 'Removed', mark: '−' },
  { status: 'changed', label: 'Changed', mark: '~' },
]

/** Sidebar in compare mode: the list of changes, grouped by status. */
export function DiffSidebar({ diff, selected, onPick, onHover, visibleIds }: Props) {
  const project = diff.merged
  const groups = useMemo(() => {
    const by: Record<string, { node: InfraNode; d: NodeDiff }[]> = { added: [], removed: [], changed: [] }
    for (const d of diff.nodes.values()) {
      if (d.status === 'unchanged') continue
      const node = project.nodes.get(d.id)
      if (node) by[d.status].push({ node, d })
    }
    for (const list of Object.values(by)) list.sort((a, b) => a.node.id.localeCompare(b.node.id))
    return by
  }, [diff, project])
  const total = diff.counts.added + diff.counts.removed + diff.counts.changed

  return (
    <aside className="sidebar diff-sidebar" aria-label="Changes">
      <div className="diff-summary">
        <div className="diff-summary-title">Changes</div>
        <div className="diff-stats">
          <div className="dstat added">
            <b>{diff.counts.added}</b> <span>+ added</span>
          </div>
          <div className="dstat removed">
            <b>{diff.counts.removed}</b> <span>− removed</span>
          </div>
          <div className="dstat changed">
            <b>{diff.counts.changed}</b> <span>~ changed</span>
          </div>
          <div className="dstat">
            <b>{diff.counts.unchanged}</b> <span>unchanged</span>
          </div>
        </div>
        <div className="muted diff-edges">
          Connections: +{diff.edges.added.length} new, −{diff.edges.removed.length} gone
        </div>
      </div>
      <div className="sidebar-scroll">
        {total === 0 ? <div className="empty-note">No differences. The two versions define the same things (formatting and comments are ignored).</div> : null}
        {GROUPS.map((g) =>
          groups[g.status].length ? (
            <div key={g.status} className="inv-group">
              <div className="inv-head diff-head">
                <span className={`ndiff ${g.status}`}>{g.mark}</span>
                <span className="inv-label">{g.label}</span>
                <span className="chip">{groups[g.status].length}</span>
              </div>
              <div className="inv-items">
                {groups[g.status].map(({ node, d }) => (
                  <button
                    key={node.id}
                    className={`inv-item ${selected === node.id ? 'on' : ''} ${visibleIds.has(node.id) ? '' : 'hidden-in-view'}`}
                    onClick={() => onPick(node.id)}
                    onMouseEnter={() => onHover(node.id)}
                    onMouseLeave={() => onHover(null)}
                    title={node.id}
                  >
                    <Icon name={node.icon} size={13} style={{ color: kindColor(node) }} />
                    <span className="inv-name">{nodeLabel(project, node.id)}</span>
                    <span className="inv-type">{d.status === 'changed' ? changeSummary(d) : node.friendly}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null,
        )}
      </div>
    </aside>
  )
}
