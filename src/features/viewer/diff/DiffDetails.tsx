import { useMemo } from 'react'
import { ArrowDownToLine, Eye, FileCode, GitCompare, X } from 'lucide-react'
import { nodeLabel, type InfraNode, type Project } from '../../../core/model/build'
import type { DiffStatus, ProjectDiff } from '../../../core/model/diff'
import { Icon } from '../../../components/Icon'
import { CodeView } from '../../../components/CodeView'
import { kindColor } from '../diagram/kindColor'
import { changeSummary } from './format'

interface Props {
  diff: ProjectDiff
  names: { before: string; after: string }
  selected: string | null
  onPick: (id: string) => void
  onClose: () => void
  visibleIds: Set<string>
  onShowDetailed: () => void
}

const STATUS_TEXT: Record<DiffStatus, string> = { added: '+ added', removed: '− removed', changed: '~ changed', unchanged: 'unchanged' }

/** Details panel in compare mode: before → after for the selected node, or how to read the diff. */
export function DiffDetails(props: Props) {
  const { diff, selected } = props
  const node = selected ? diff.merged.nodes.get(selected) : undefined
  return <aside className="details">{node ? <NodeDiffDetails {...props} node={node} /> : <DiffOverview {...props} />}</aside>
}

function snippetOf(project: Project, id: string) {
  const n = project.nodes.get(id)
  const file = n && project.files.find((f) => f.path === n.file)
  if (!n || !file) return null
  return { node: n, code: file.content.replace(/\r\n?/g, '\n').split('\n').slice(n.line - 1, n.endLine).join('\n'), lang: project.langOf(n.file) }
}

function trim(s: string, n: number) {
  return s.length > n ? s.slice(0, n) + '…' : s
}

function NodeDiffDetails({ diff, names, node, onPick, onClose, visibleIds, onShowDetailed }: Props & { node: InfraNode }) {
  const d = diff.nodes.get(node.id)
  const status = d?.status ?? 'unchanged'
  const before = useMemo(() => snippetOf(diff.before, node.id), [diff, node.id])
  const after = useMemo(() => snippetOf(diff.after, node.id), [diff, node.id])
  const label = (id: string) => (diff.merged.nodes.has(id) ? nodeLabel(diff.merged, id) : id)

  return (
    <div className="details-inner">
      <div className="d-head" style={{ '--nc': kindColor(node) } as React.CSSProperties}>
        <div className="d-icon">
          <Icon name={node.icon} size={22} />
        </div>
        <div className="d-titles">
          <div className="d-kicker">
            <span className={`ndiff ${status}`}>{STATUS_TEXT[status]}</span> {node.friendly}
          </div>
          <div className="d-title">{node.name}</div>
          <div className="d-sub mono">{nodeLabel(diff.merged, node.id)}</div>
        </div>
        <button className="btn ghost icon" onClick={onClose} aria-label="Close details">
          <X size={16} />
        </button>
      </div>

      <section className="d-explain">
        {status === 'added' ? (
          <p>
            New in <b className="mono">{names.after}</b>. Applying the change would create it.
          </p>
        ) : status === 'removed' ? (
          <p>
            Only in <b className="mono">{names.before}</b>. Applying the change would destroy it. It is drawn faded where it used to be.
          </p>
        ) : status === 'changed' && d ? (
          <p>
            Exists in both versions; {changeSummary(d)} changed. Depending on the setting, the tool may update it in place or replace it.
          </p>
        ) : (
          <p>Identical in both versions (formatting, comments and line numbers are ignored).</p>
        )}
      </section>

      {!visibleIds.has(node.id) ? (
        <div className="d-note">
          <Eye size={14} /> This is hidden in the current view.
          <button className="btn ghost" onClick={onShowDetailed}>
            Show in Detailed view
          </button>
        </div>
      ) : null}

      {d?.changes.length ? (
        <section>
          <h4>
            <GitCompare size={14} /> Settings <span className="chip">{d.changes.length} changed</span>
          </h4>
          <table className="diff-table">
            <thead>
              <tr>
                <th scope="col">Setting</th>
                <th scope="col">Before</th>
                <th scope="col">After</th>
              </tr>
            </thead>
            <tbody>
              {d.changes.map((c) => (
                <tr key={c.name}>
                  <th scope="row" className="mono" title={c.name}>
                    {c.name}
                  </th>
                  <td className={`mono ${c.before === undefined ? 'absent' : 'old'}`} title={c.before}>
                    {c.before === undefined ? 'not set' : trim(c.before, 160)}
                  </td>
                  <td className={`mono ${c.after === undefined ? 'absent' : 'new'}`} title={c.after}>
                    {c.after === undefined ? 'removed' : trim(c.after, 160)}
                    {c.masked && c.before !== undefined && c.after !== undefined ? <em className="diff-masked"> (secret, changed)</em> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}

      {status === 'changed' && d && (d.depsAdded.length || d.depsRemoved.length) ? (
        <section>
          <h4>
            <ArrowDownToLine size={14} /> Dependencies
          </h4>
          {d.depsAdded.map((x) => (
            <button key={'a' + x.target + x.via} className="ref-row" onClick={() => onPick(x.target)} title={x.target}>
              <span className="ndiff added">+ now uses</span>
              <span className="ref-name mono">{label(x.target)}</span>
              <span className="ref-via">{x.explicit ? 'depends_on' : x.via}</span>
            </button>
          ))}
          {d.depsRemoved.map((x) => (
            <button key={'r' + x.target + x.via} className="ref-row" onClick={() => onPick(x.target)} title={x.target}>
              <span className="ndiff removed">− no longer uses</span>
              <span className="ref-name mono">{label(x.target)}</span>
              <span className="ref-via">{x.explicit ? 'depends_on' : x.via}</span>
            </button>
          ))}
        </section>
      ) : null}

      {after ? (
        <section>
          <h4>
            <FileCode size={14} /> {before && status !== 'unchanged' ? 'After' : 'Source'} <span className="muted mono">{after.node.file}</span>
          </h4>
          <CodeView code={after.code} startLine={after.node.line} lang={after.lang} />
        </section>
      ) : null}
      {before && (status !== 'unchanged' || !after) ? (
        <section>
          <h4>
            <FileCode size={14} /> {after ? 'Before' : 'Source (before)'} <span className="muted mono">{before.node.file}</span>
          </h4>
          <CodeView code={before.code} startLine={before.node.line} lang={before.lang} />
        </section>
      ) : null}
    </div>
  )
}

function DiffOverview({ diff, names, onPick }: Props) {
  const changed = useMemo(() => [...diff.nodes.values()].filter((d) => d.status !== 'unchanged').length, [diff])
  return (
    <div className="details-inner">
      <div className="ov-hero">
        <div className="ov-title">Comparing versions</div>
        <p className="muted">
          <b className="mono">{names.before}</b> (before) → <b className="mono">{names.after}</b> (after). Click a block or an entry in the change list to see exactly what
          changed.
        </p>
      </div>
      <section>
        <h4>How to read it</h4>
        <div className="legend diff-legend">
          <div>
            <span className="ndiff added">+ added</span> only in the after version: would be created
          </div>
          <div>
            <span className="ndiff removed">− removed</span> only in the before version: would be destroyed (drawn faded)
          </div>
          <div>
            <span className="ndiff changed">~ changed</span> settings or dependencies differ
          </div>
          <div>
            <span className="ndiff unchanged">unchanged</span> dimmed so the changes stand out
          </div>
          <div>
            <svg width="44" height="10">
              <path d="M2 5 H40" className="lg-edge diff-added" />
            </svg>
            new connection
          </div>
          <div>
            <svg width="44" height="10">
              <path d="M2 5 H40" className="lg-edge diff-removed" />
            </svg>
            connection that goes away
          </div>
        </div>
        <p className="muted">Things are matched by their address (e.g. <code>aws_instance.web</code>), so a rename shows as one removed and one added.</p>
      </section>
      {changed ? (
        <section>
          <h4>Biggest changes</h4>
          {[...diff.nodes.values()]
            .filter((d) => d.status === 'changed')
            .sort((a, b) => b.changes.length + b.depsAdded.length + b.depsRemoved.length - (a.changes.length + a.depsAdded.length + a.depsRemoved.length))
            .slice(0, 5)
            .map((d) => (
              <button key={d.id} className="ref-row" onClick={() => onPick(d.id)} title={d.id}>
                <span className="ndiff changed">~</span>
                <span className="ref-name mono">{nodeLabel(diff.merged, d.id)}</span>
                <span className="ref-via">{changeSummary(d)}</span>
              </button>
            ))}
        </section>
      ) : null}
    </div>
  )
}
