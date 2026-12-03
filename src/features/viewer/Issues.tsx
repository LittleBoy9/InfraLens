import { useMemo } from 'react'
import { Info, ShieldAlert, ShieldCheck, TriangleAlert } from 'lucide-react'
import { nodeLabel, type Project } from '../../core/model/build'
import { countBySeverity, SEVERITIES, type Finding, type NodeIssues, type Severity } from '../../core/checks'

const SEV_ICON = { high: ShieldAlert, medium: TriangleAlert, low: Info } satisfies Record<Severity, unknown>

/** severity is never colour-only: icon + word, coloured with --danger / --warn */
function SevTag({ s, n }: { s: Severity; n?: number }) {
  const I = SEV_ICON[s]
  return (
    <span className={`sev-tag sev-${s}`}>
      <I size={12} aria-hidden /> {n !== undefined ? `${n} ` : ''}
      {s}
    </span>
  )
}

/** small badge on a diagram node: most severe level + how many findings */
export function IssueBadge({ issues }: { issues: NodeIssues }) {
  const I = SEV_ICON[issues.worst]
  return (
    <span className={`ibadge sev-${issues.worst}`} title={`${issues.count} issue${issues.count > 1 ? 's' : ''}, most severe: ${issues.worst}. Click the block for details.`}>
      <I size={11} aria-hidden />
      {issues.worst}
      {issues.count > 1 ? <span className="ibadge-n">×{issues.count}</span> : null}
    </span>
  )
}

function FindingCard({ f, showFile }: { f: Finding; showFile?: boolean }) {
  return (
    <div className={`finding sev-${f.severity}`}>
      <div className="finding-head">
        <SevTag s={f.severity} />
        <b>{f.title}</b>
      </div>
      <p>{f.why}</p>
      <div className="finding-fix">
        <span>Fix</span>
        <pre className="mono">{f.fix}</pre>
      </div>
      {showFile !== false && f.line ? (
        <div className="finding-loc mono">
          {f.file}:{f.line}
        </div>
      ) : null}
    </div>
  )
}

interface OverviewProps {
  project: Project
  findings: Finding[]
  hideLow: boolean
  onToggleLow: () => void
  onPick: (id: string) => void
}

/** Overview panel section: totals by severity, hide-low toggle, clickable list */
export function IssuesOverview({ project, findings, hideLow, onToggleLow, onPick }: OverviewProps) {
  const counts = useMemo(() => countBySeverity(findings), [findings])
  const shown = hideLow ? findings.filter((f) => f.severity !== 'low') : findings
  return (
    <section className="issues">
      <h4>
        <ShieldAlert size={14} /> Issues <span className="chip">{findings.length}</span>
      </h4>
      {findings.length === 0 ? (
        <div className="empty-note issues-none">
          <ShieldCheck size={14} /> No issues found by the built-in checks.
        </div>
      ) : (
        <>
          <div className="issues-totals">
            {SEVERITIES.map((s) => (counts[s] ? <SevTag key={s} s={s} n={counts[s]} /> : null))}
            {counts.low ? (
              <label className="issues-toggle">
                <input type="checkbox" checked={hideLow} onChange={onToggleLow} /> Hide low
              </label>
            ) : null}
          </div>
          <div className="issues-list">
            {shown.map((f) => (
              <button key={f.id} className={`issue-row sev-${f.severity}`} onClick={() => onPick(f.nodeId)} title={`${f.title}\n${f.file}${f.line ? `:${f.line}` : ''}`}>
                <SevTag s={f.severity} />
                <span className="issue-text">
                  <span className="issue-title">{f.title}</span>
                  <span className="issue-node mono">{nodeLabel(project, f.nodeId)}</span>
                </span>
              </button>
            ))}
            {hideLow && counts.low ? <div className="empty-note">{counts.low} low-severity hidden.</div> : null}
          </div>
        </>
      )}
      <p className="muted issues-note">Offline best-practice checks. Only values fixed in the code are checked (literals, and locals or module arguments built from them); inputs that can change at deploy time, such as variables, are never flagged.</p>
    </section>
  )
}

/** Details panel section for one node */
export function NodeIssuesSection({ findings, hideLow }: { findings: Finding[]; hideLow: boolean }) {
  if (!findings.length) return null
  const shown = hideLow ? findings.filter((f) => f.severity !== 'low') : findings
  const hidden = findings.length - shown.length
  return (
    <section className="issues">
      <h4>
        <ShieldAlert size={14} /> Issues <span className="chip">{findings.length}</span>
      </h4>
      {shown.map((f) => (
        <FindingCard key={f.id} f={f} />
      ))}
      {hidden ? <div className="empty-note">{hidden} low-severity hidden (Overview › Hide low).</div> : null}
    </section>
  )
}
