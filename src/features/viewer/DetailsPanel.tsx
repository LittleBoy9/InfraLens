import { useMemo } from 'react'
import { AlertTriangle, ArrowDownToLine, ArrowUpFromLine, Eye, FileCode, FileDiff, Footprints, Info, Layers, ListOrdered, Radar, X } from 'lucide-react'
import { FORMAT_LABEL, displayAddr, nodeLabel, isCreatable, isTerraformFamily, type Project, type InfraNode } from '../../core/model/build'
import { ACTION_LABEL, planSummary, planSummaryText, type PlannedChange } from '../../core/model/change'
import { ChangeBadge } from './ChangeBadge'
import { literalValue } from '../../core/parser/hcl'
import { CATEGORIES, providerLabel } from '../../core/model/catalog'
import { Icon } from '../../components/Icon'
import { CodeView } from '../../components/CodeView'
import { maskSnippet } from '../../core/model/mask'
import { kindColor } from './diagram/kindColor'
import type { Finding } from '../../core/checks'
import { IssuesOverview, NodeIssuesSection } from './Issues'
import { StepsSection } from './StepsSection'
import { RemoteIncludesOverview, RemoteNodeSection } from './remote/RemoteIncludes'
import { REMOTE_INCLUDE_TYPE, type RemoteInclude } from '../../core/adapters/composeRemote'

interface Props {
  project: Project
  selected: string | null
  onPick: (id: string) => void
  onClose: () => void
  visibleIds: Set<string>
  onShowDetailed: () => void
  onStartSim: () => void
  /** show a file in the code panel (scrolled to the selected node) */
  onOpenFile: (path: string) => void
  /** all findings of the static checks (unfiltered) */
  findings: Finding[]
  hideLow: boolean
  onToggleLow: () => void
  /** open the picker for a remote include's file / remove the files provided for it */
  onProvideRemote: (r: RemoteInclude) => void
  onRemoveRemote: (r: RemoteInclude) => void
}

const KIND_LABEL: Record<InfraNode['kind'], string> = {
  resource: 'Resource',
  data: 'Data source',
  module: 'Module',
  variable: 'Variable',
  local: 'Local value',
  output: 'Output',
  provider: 'Provider',
}

export function DetailsPanel(props: Props) {
  const { project, selected } = props
  const node = selected ? project.nodes.get(selected) : undefined
  return <aside className="details">{node ? <NodeDetails {...props} node={node} /> : <Overview {...props} />}</aside>
}

function useUsedBy(project: Project) {
  return useMemo(() => {
    const m = new Map<string, { from: string; via: string; attr?: string }[]>()
    for (const n of project.nodes.values())
      for (const d of n.deps) (m.get(d.target) ?? m.set(d.target, []).get(d.target)!).push({ from: n.id, via: d.via, attr: d.attr })
    return m
  }, [project])
}

function NodeRef({ project, id, onPick, extra }: { project: Project; id: string; onPick: (id: string) => void; extra?: React.ReactNode }) {
  const n = project.nodes.get(id)
  if (!n) return null
  return (
    <button className="ref-row" onClick={() => onPick(id)} title={id}>
      <Icon name={n.icon} size={14} style={{ color: kindColor(n) }} />
      <span className="ref-name mono">{nodeLabel(project, id)}</span>
      {extra}
    </button>
  )
}


function NodeDetails({ project, node, onPick, onClose, visibleIds, onShowDetailed, onOpenFile, findings, hideLow, onProvideRemote }: Props & { node: InfraNode }) {
  const remote = node.type === REMOTE_INCLUDE_TYPE ? project.remoteIncludes.find((r) => r.nodeId === node.id) : undefined
  const nodeFindings = useMemo(() => findings.filter((f) => f.nodeId === node.id), [findings, node])
  const issueLines = useMemo(() => new Set(nodeFindings.filter((f) => f.file === node.file && f.line && (!hideLow || f.severity !== 'low')).map((f) => f.line!)), [nodeFindings, node, hideLow])
  const usedBy = useUsedBy(project)
  const users = usedBy.get(node.id) ?? []
  const file = project.files.find((f) => f.path === node.file)
  const snippet = useMemo(() => {
    // plan JSON is often one huge line and holds raw secret values: never echo it
    if (!file || node.format === 'tfplan') return ''
    const code = file.content.replace(/\r\n?/g, '\n').split('\n').slice(node.line - 1, node.endLine).join('\n')
    // secret values (e.g. Kubernetes Secret data) are never shown, not even in the source
    return maskSnippet(code, node.line, node.maskLines)
  }, [file, node])

  // everything downstream (would be affected by a change)
  const impact = useMemo(() => {
    const out = new Set<string>()
    const stack = [node.id]
    while (stack.length) {
      const id = stack.pop()!
      for (const u of usedBy.get(id) ?? []) {
        if (out.has(u.from)) continue
        out.add(u.from)
        stack.push(u.from)
      }
    }
    return [...out].filter((id) => {
      const n = project.nodes.get(id)
      return n && isCreatable(n)
    })
  }, [node, usedBy, project])

  const totalSteps = project.waves.length
  const color = kindColor(node)
  const hidden = !visibleIds.has(node.id)
  const steps = node.blocks.filter((b) => b.type === 'step' && node.format === 'github-actions')
  const blocks = node.blocks.filter((b) => !steps.includes(b))
  const attrs = node.attributes.filter((a) => !['description', 'type', 'sensitive', 'source', 'version'].includes(a.name) || node.kind === 'resource')

  return (
    <div className="details-inner">
      <div className="d-head" style={{ '--nc': color } as React.CSSProperties}>
        <div className="d-icon">
          <Icon name={node.icon} size={22} />
        </div>
        <div className="d-titles">
          <div className="d-kicker">
            {node.kindLabel ?? KIND_LABEL[node.kind]}
            {node.provider && node.kind !== 'provider' ? ` · ${providerLabel(node.provider)}` : ''}
            {node.kind === 'resource' ? ` · ${CATEGORIES[node.category].label}` : ''}
          </div>
          <div className="d-title">{node.name}</div>
          <div className="d-sub mono">{node.kind === 'resource' || node.kind === 'data' ? node.type : nodeLabel(project, node.id)}</div>
        </div>
        <button className="btn ghost icon" onClick={onClose} aria-label="Close details">
          <X size={16} />
        </button>
      </div>

      <section className="d-explain">
        <div className="d-friendly">
          <Info size={14} /> <b>{node.friendly}</b>
        </div>
        <p>{node.description}</p>
        {node.kind === 'data' && isTerraformFamily(node.format) ? <p className="muted">Data sources are read during planning. They never create, change or delete anything.</p> : null}
        {node.count && node.format === 'terraform' ? (
          <p className="muted">
            <Layers size={12} /> Created <b>{node.instances !== undefined ? timesText(node.instances) : /^\d+$/.test(node.count.trim()) ? `${node.count.trim()} times` : 'multiple times'}</b> because of <code>count = {node.count}</code>.
          </p>
        ) : node.count && node.format === 'github-actions' ? (
          <p className="muted">
            <Layers size={12} /> Runs <b>{/^\d+$/.test(node.count) ? `${node.count} times` : 'several times'}</b>, once per matrix combination.
          </p>
        ) : node.count ? (
          <p className="muted">
            <Layers size={12} /> Runs <b>{node.count} copies</b> (replicas).
          </p>
        ) : null}
        {node.notes?.length ? (
          <ul className="d-notes">
            {node.notes.map((t, i) => (
              <li key={i}>{t}</li>
            ))}
          </ul>
        ) : null}
        {node.forEach ? (
          <p className="muted">
            <Layers size={12} /> One copy per item in <code>for_each = {node.forEach.length > 60 ? node.forEach.slice(0, 60) + '…' : node.forEach}</code>
            {node.instances !== undefined ? <> ({timesText(node.instances)})</> : null}.
          </p>
        ) : null}
        {node.instanceOf ? (
          <p className="muted">
            <Layers size={12} /> Instance <code>{node.instanceKey}</code> of <code>{displayAddr(node.instanceOf)}</code>, one block in the code.
          </p>
        ) : null}
      </section>

      {remote ? <RemoteNodeSection include={remote} onProvide={onProvideRemote} /> : null}
      {node.change ? <ChangeSection change={node.change} /> : null}
      <NodeIssuesSection findings={nodeFindings} hideLow={hideLow} />

      {hidden ? (
        <div className="d-note">
          <Eye size={14} /> This is hidden in the Easy view.
          <button className="btn ghost" onClick={onShowDetailed}>
            Show in Detailed view
          </button>
        </div>
      ) : null}

      <div className="d-meta">
        <div>
          <span>Defined in</span>
          {file ? (
            <button className="d-link mono" onClick={() => onOpenFile(node.file)} title="Open the file at this block">
              {node.file}:{node.line}
            </button>
          ) : (
            <b className="mono">
              {node.file}:{node.line}
            </b>
          )}
        </div>
        {node.wave !== undefined ? (
          <div>
            <span>Order</span>
            <b>
              Step {node.wave + 1} of {totalSteps}
            </b>
          </div>
        ) : null}
        {node.modulePath.length ? (
          <div>
            <span>{isTerraformFamily(node.format) ? 'Inside module' : 'Inside'}</span>
            <b className="mono">{node.modulePath.map((m) => (isTerraformFamily(node.format) ? m.replace(/.*module\./, '') : (project.nodes.get(m)?.name ?? m))).join(' › ')}</b>
          </div>
        ) : null}
        {node.kind === 'module' && (isTerraformFamily(node.format) || node.source) ? (
          <div>
            <span>Source</span>
            <b className="mono">{node.source || '—'}</b>
          </div>
        ) : null}
        {node.kind === 'variable' ? (
          <div>
            <span>Value</span>
            <b className="mono">{node.value === undefined ? 'not set' : node.secret ? '•••••••• (hidden)' : trim(node.value, 60)}</b>
            {node.resolved && !node.secret ? <em className="mono">→ {trim(node.resolved, 80)}</em> : null}
            {node.valueFrom ? <em>from {node.valueFrom}</em> : null}
          </div>
        ) : null}
      </div>

      {node.requiredHint ? (
        <div className="d-note warn">
          <AlertTriangle size={14} /> {node.requiredHint}
        </div>
      ) : null}

      <section>
        <h4>
          <ArrowDownToLine size={14} /> Depends on <span className="chip">{node.deps.length}</span>
        </h4>
        {node.deps.length === 0 ? <div className="empty-note">No dependencies. This can be created first.</div> : null}
        {node.deps.map((d) => (
          <NodeRef
            key={d.target + d.via}
            project={project}
            id={d.target}
            onPick={onPick}
            extra={
              <span className={`ref-via ${d.explicit ? 'explicit' : ''}`}>
                {d.explicit ? 'depends_on' : `${d.via}${d.attr ? ` ← .${d.attr}` : ''}`}
              </span>
            }
          />
        ))}
      </section>

      <section>
        <h4>
          <ArrowUpFromLine size={14} /> Used by <span className="chip">{users.length}</span>
        </h4>
        {users.length === 0 ? <div className="empty-note">Nothing references this.</div> : null}
        {users.map((u) => (
          <NodeRef key={u.from + u.via} project={project} id={u.from} onPick={onPick} extra={<span className="ref-via">{u.via}</span>} />
        ))}
      </section>

      {impact.length ? (
        <section>
          <h4>
            <Radar size={14} /> Blast radius
          </h4>
          <p className="muted">
            Changing or replacing this can affect <b>{impact.length}</b> downstream resource{impact.length > 1 ? 's' : ''}. They are highlighted on the diagram.
          </p>
        </section>
      ) : null}

      {attrs.length ? (
        <section>
          <h4>
            <Footprints size={14} /> Settings
          </h4>
          <div className="attr-table">
            {attrs.map((a) => {
              const lit = literalValue(a.expr)
              // what the expression evaluates to (defaults / .tfvars / count.index …), next to it
              const value = lit === undefined ? node.evaluated?.[a.name] : undefined
              return (
                <div key={a.name + a.line} className="attr-row">
                  <span className="attr-k mono">{a.name}</span>
                  <span className={`attr-v mono ${lit === undefined ? 'expr' : ''}`} title={a.expr}>
                    {lit ?? trim(a.expr.replace(/\s+/g, ' '), 120)}
                    {value !== undefined ? (
                      <span className={`attr-eval ${value.startsWith('(') ? 'unknown' : ''}`} title={value}>
                        <span aria-hidden="true">→ </span>
                        {trim(value, 160)}
                      </span>
                    ) : null}
                  </span>
                </div>
              )
            })}
            {blocks.map((b, i) => (
              <div key={'b' + i} className="attr-row">
                <span className="attr-k mono">{b.type === 'dynamic' ? `dynamic "${b.labels[0]}"` : b.type}</span>
                <span className="attr-v muted">{`{ ${b.attributes.length} settings${b.blocks.length ? `, ${b.blocks.length} blocks` : ''} }`}</span>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {steps.length ? <StepsSection steps={steps} issueLines={issueLines} icon={<ListOrdered size={14} />} /> : null}

      {snippet ? (
        <section>
          <h4>
            <FileCode size={14} /> Source <span className="muted mono">{node.file}</span>
            <button className="btn ghost d-open" onClick={() => onOpenFile(node.file)} title="Show the whole file, with every block linked to the diagram">
              Open in file
            </button>
          </h4>
          <CodeView code={snippet} startLine={node.line} lang={project.langOf(node.file)} highlight={issueLines} />
        </section>
      ) : null}
    </div>
  )
}

const ACTION_TEXT: Record<PlannedChange['action'], string> = {
  create: 'will be created',
  update: 'will be updated in place',
  replace: 'must be replaced (destroyed and created again)',
  delete: 'will be destroyed',
  read: 'will be read during apply',
  'no-op': 'has no changes',
  forget: 'will be removed from state (the real object is kept)',
}

const MASKED = new Set(['(sensitive value)', '(known after apply)'])

function ChangeSection({ change }: { change: PlannedChange }) {
  const removal = change.action === 'delete' || change.action === 'forget'
  const created = change.action === 'create' || change.action === 'read'
  return (
    <section className="d-change">
      <h4>
        <FileDiff size={14} /> Planned change <ChangeBadge action={change.action} />
      </h4>
      <p className="muted">
        This {ACTION_TEXT[change.action]}.
        {change.action === 'replace' ? ' Anything that uses it may change too.' : ''}
      </p>
      {change.reasons.length ? (
        <ul className="d-notes">
          {change.reasons.map((r, i) => (
            <li key={i}>{r}</li>
          ))}
        </ul>
      ) : null}
      {change.attrs.length ? (
        <div className="attr-table chg-table" aria-label={`Attributes: ${removal ? 'current values' : created ? 'planned values' : 'before and after'}`}>
          {change.attrs.map((a) => (
            <div key={a.name} className="attr-row">
              <span className="attr-k mono" title={a.name}>
                {a.name}
                {a.forcesReplacement ? <div className="chg-flag">forces replacement</div> : null}
              </span>
              <span className="attr-v mono chg-val">
                {a.before !== undefined && !created ? (
                  <span className={`before ${MASKED.has(a.before) ? 'masked' : ''}`} title={removal ? 'current value' : 'before'}>
                    {removal ? '' : '− '}
                    {a.before}
                  </span>
                ) : null}
                {a.after !== undefined ? (
                  <span className={`after ${MASKED.has(a.after) ? 'masked' : ''}`} title={created ? 'planned value' : 'after'}>
                    {created ? '' : '+ '}
                    {a.after}
                  </span>
                ) : null}
              </span>
            </div>
          ))}
        </div>
      ) : change.action === 'update' || change.action === 'replace' ? (
        <div className="empty-note">No attribute differences listed in the plan.</div>
      ) : null}
    </section>
  )
}

const timesText = (n: number) => (n === 0 ? 'no copies' : n === 1 ? 'once' : `${n} times`)

function trim(s: string, n: number) {
  return s.length > n ? s.slice(0, n) + '…' : s
}

function Overview({ project, onPick, onStartSim, findings, hideLow, onToggleLow, onProvideRemote, onRemoveRemote }: Props) {
  // counts per kind of thing ("Services", "Build stages", "Resources" …), biggest first
  const counts = useMemo(() => {
    const m = new Map<string, number>()
    for (const n of project.nodes.values()) {
      const label = (n.kindLabel ?? KIND_LABEL[n.kind]).replace(/ \(.*\)$/, '')
      m.set(label, (m.get(label) ?? 0) + 1)
    }
    return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
  }, [project])
  const catCounts = useMemo(() => {
    const m = new Map<string, number>()
    for (const n of project.nodes.values()) if (n.kind === 'resource') m.set(n.category, (m.get(n.category) ?? 0) + 1)
    return [...m.entries()].sort((a, b) => b[1] - a[1])
  }, [project])
  const required = [...project.nodes.values()].filter((n) => n.kind === 'variable' && !!n.requiredHint && n.modulePath.length === 0)
  const plan = useMemo(() => planSummary(project.nodes.values()), [project])
  const stateOnly = project.formats.includes('tfplan') && !plan

  return (
    <div className="details-inner">
      <div className="ov-hero">
        <div className="ov-title">Overview</div>
        <p className="muted">Click any block to see what it is, what it depends on and its source code. Hover to trace connections.</p>
      </div>
      {plan ? (
        <section className="d-plan">
          <h4>
            <FileDiff size={14} /> Planned changes
          </h4>
          <p className="plan-summary mono">{planSummaryText(plan)}</p>
          <div className="chip-row">
            {plan.add - plan.replace ? <PlanChip action="create" n={plan.add - plan.replace} /> : null}
            {plan.change ? <PlanChip action="update" n={plan.change} /> : null}
            {plan.replace ? <PlanChip action="replace" n={plan.replace} /> : null}
            {plan.destroy - plan.replace ? <PlanChip action="delete" n={plan.destroy - plan.replace} /> : null}
            {plan.forget ? <PlanChip action="forget" n={plan.forget} /> : null}
            {plan.read ? <PlanChip action="read" n={plan.read} /> : null}
            {plan.unchanged ? <span className="chip">{plan.unchanged} unchanged</span> : null}
          </div>
        </section>
      ) : stateOnly ? (
        <section>
          <h4>
            <FileDiff size={14} /> Current state
          </h4>
          <p className="muted">This is a state snapshot (tofu show -json), not a plan: it shows what exists now. The steps show the order a fresh apply would create it in.</p>
        </section>
      ) : null}
      <div className="stat-grid">
        {counts.map(([label, n]) => (
          <Stat key={label} n={n} label={plural(label, n)} />
        ))}
        <Stat n={project.waves.length} label="Build steps" />
      </div>

      <RemoteIncludesOverview project={project} onPick={onPick} onProvide={onProvideRemote} onRemove={onRemoveRemote} />

      <IssuesOverview project={project} findings={findings} hideLow={hideLow} onToggleLow={onToggleLow} onPick={onPick} />

      <section>
        <h4>Detected</h4>
        <div className="chip-row">
          {project.formats.map((f) => (
            <span key={f} className="chip fmt">
              {FORMAT_LABEL[f]}
            </span>
          ))}
          {project.providers.map((p) => (
            <span key={p} className="chip">
              {providerLabel(p)}
            </span>
          ))}
        </div>
      </section>

      {catCounts.length ? (
        <section>
          <h4>What gets built</h4>
          <div className="cat-bars">
            {catCounts.map(([c, n]) => {
              const info = CATEGORIES[c as keyof typeof CATEGORIES]
              return (
                <div key={c} className="cat-bar">
                  <span className="cat-name">
                    <Icon name={info.icon} size={13} style={{ color: info.color }} /> {info.label}
                  </span>
                  <span className="cat-track">
                    <span style={{ width: `${(n / catCounts[0][1]) * 100}%`, background: info.color }} />
                  </span>
                  <span className="cat-n">{n}</span>
                </div>
              )
            })}
          </div>
        </section>
      ) : null}

      <section>
        <h4>
          Build order <span className="chip">{project.waves.length} steps</span>
        </h4>
        <p className="muted">{stateOnly ? ORDER_TEXT.terraform : ORDER_TEXT[project.primary]}</p>
        <button className="btn primary full" onClick={onStartSim}>
          {project.primary === 'github-actions' ? '▶ Watch a run, job by job' : '▶ Watch it build, step by step'}
        </button>
        <ol className="wave-list">
          {project.waves.map((w, i) => (
            <li key={i}>
              <span className="wave-n">{i + 1}</span>
              <div className="wave-items">
                {w.map((id) => (
                  <button key={id} className="wave-chip mono" onClick={() => onPick(id)} title={id}>
                    {nodeLabel(project, id)}
                  </button>
                ))}
              </div>
            </li>
          ))}
        </ol>
      </section>

      {required.length ? (
        <section>
          <h4>
            <AlertTriangle size={14} /> Required inputs
          </h4>
          <p className="muted">These inputs have no value yet. Set them before running:</p>
          {required.map((v) => (
            <NodeRef key={v.id} project={project} id={v.id} onPick={onPick} />
          ))}
        </section>
      ) : null}

      {project.errors.length || project.unresolved.length ? (
        <section>
          <h4>
            <AlertTriangle size={14} /> Parser notes
          </h4>
          {project.errors.slice(0, 20).map((e, i) => (
            <div key={i} className="warn-row mono">
              {e.file}:{e.line}: {e.message}
            </div>
          ))}
          {project.unresolved.slice(0, 20).map((u, i) => (
            <div key={'u' + i} className="warn-row mono">
              {nodeLabel(project, u.from)} → {u.ref} (not found)
            </div>
          ))}
        </section>
      ) : null}

      <section>
        <h4>How to read the diagram</h4>
        <div className="legend">
          <div>
            <svg width="44" height="10">
              <path d="M2 5 H40" className="lg-edge ref" />
            </svg>
            Arrow A → B: B uses a value from A, so A is created first
          </div>
          <div>
            <svg width="44" height="10">
              <path d="M2 5 H40" className="lg-edge explicit" />
            </svg>
            Explicit <code>depends_on</code>
          </div>
          <div>
            <svg width="44" height="10">
              <path d="M2 5 H40" className="lg-edge glue" />
            </svg>
            Association/attachment (Easy view)
          </div>
          <div>
            <span className="lg-box" /> Boxes = networks, subnets, resource groups, namespaces or modules that contain other things
          </div>
          <div>
            <span className="nbadge">×2</span> Created several times (<code>count</code> / <code>for_each</code>)
          </div>
          {plan ? (
            <div>
              <ChangeBadge action="create" /> <ChangeBadge action="update" /> <ChangeBadge action="replace" /> <ChangeBadge action="delete" /> Planned change (no badge = no change)
            </div>
          ) : null}
        </div>
      </section>
    </div>
  )
}

const ORDER_TEXT: Record<Project['primary'], string> = {
  terraform: 'OpenTofu/Terraform creates each resource as soon as everything it depends on exists. Items in the same step are created in parallel.',
  compose: 'docker compose up creates networks and volumes, builds images, then starts each container once the services in its depends_on are running (or healthy). Items in the same step start in parallel.',
  dockerfile: 'BuildKit builds a stage once the stages it uses are done, and builds independent stages in parallel.',
  tfplan:
    'Applying the saved plan: only objects that change are steps. Creates, updates and replacements wait for what they use; a delete waits until everything that used the object has changed or gone, so deletions run in reverse dependency order. Items in the same step run in parallel. (Real Terraform starts each operation as soon as it may, so treat the steps as order, not timing.)',
  cloudformation:
    'CloudFormation creates a resource once everything it references (Ref, Fn::GetAtt, Fn::Sub) and everything in its DependsOn exists, and creates independent resources in parallel. A nested stack is created as one unit with its own steps inside. Deleting the stack runs the same steps in reverse.',
  'github-actions':
    'A run starts every job that needs nothing at once, each on its own runner; a job with needs: waits until those jobs have finished (a matrix job waits for all of its combinations). A job that calls a reusable workflow finishes when the jobs inside it have.',
  kubernetes: 'kubectl apply sends every object at once and the cluster reconciles them; the steps show a safe order: namespaces, then config, secrets and accounts, then workloads, then the Services, Ingresses and autoscalers that point at them.',
}

function PlanChip({ action, n }: { action: PlannedChange['action']; n: number }) {
  return (
    <span className="chip" title={`${n} to ${ACTION_LABEL[action]}`}>
      <ChangeBadge action={action} /> {n}
    </span>
  )
}

function plural(label: string, n: number) {
  if (n === 1) return label
  return /s$/.test(label) ? label : label.replace(/y$/, 'ie') + 's'
}

function Stat({ n, label }: { n: number; label: string }) {
  return (
    <div className="stat">
      <div className="stat-n">{n}</div>
      <div className="stat-l">{label}</div>
    </div>
  )
}
