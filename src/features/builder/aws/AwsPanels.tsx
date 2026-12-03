import { ArrowRight, Plus, Trash2 } from 'lucide-react'
import { Icon } from '../../../components/Icon'
import type { Link, PropValue, Service } from '../design'
import { Field, IssueList, Num, Toggle, type InspectorProps } from '../panels'
import { awsTemplate, type Field as FieldDef } from './templates'
import { envPlan, Graph, linkEffect, prop, tfName } from './model'

/** Inspector for the Terraform (AWS) target: component settings come from the template's fields */
export function AwsInspector(props: InspectorProps) {
  const { design, sel } = props
  if (sel?.type === 'svc') {
    const s = design.services.find((x) => x.id === sel.id)
    if (s) return <ComponentInspector {...props} s={s} />
  }
  if (sel?.type === 'link') {
    const l = design.links.find((x) => x.id === sel.id)
    if (l) return <LinkInspector {...props} l={l} />
  }
  return (
    <div className="bpanel-body">
      <Field label="Project name" hint="Becomes the default of the project variable: the prefix of every AWS name.">
        <input className="input" value={design.name} onChange={(e) => props.onRename(e.target.value)} />
      </Field>
      <div className="bhelp">
        <p>
          <b>How to build:</b>
        </p>
        <ol>
          <li>Drag AWS components from the left onto the canvas.</li>
          <li>
            Connect them: drag from the <b>right edge</b> of a component to what it <b>uses or sits in</b> (api → db, api → private subnet, subnet → VPC). Security group rules, IAM permissions and env vars follow the
            connections.
          </li>
          <li>Click a component or a connection to edit it here.</li>
          <li>Check the Problems tab, then download the .tf files or simulate the apply.</li>
        </ol>
        <p className="muted">There is no load test for Terraform: AWS throughput depends on instance sizes, scaling and quotas a browser model can't estimate honestly.</p>
      </div>
      <div className="bstats">
        <span>
          <b>{design.services.length}</b> components
        </span>
        <span>
          <b>{design.links.length}</b> connections
        </span>
      </div>
    </div>
  )
}

function PropInput({ f, value, onChange }: { f: FieldDef; value: PropValue | undefined; onChange: (v: PropValue | undefined) => void }) {
  if (f.type === 'bool') return <Toggle on={value === true} onChange={onChange} label={f.label} />
  const control =
    f.type === 'select' ? (
      <select className="input" value={String(value ?? '')} onChange={(e) => onChange(e.target.value)}>
        {f.options!.some((o) => o.value === String(value ?? '')) ? null : <option value={String(value ?? '')}>{String(value ?? '')}</option>}
        {f.options!.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    ) : f.type === 'number' ? (
      <Num value={typeof value === 'number' ? value : value === undefined || value === '' ? undefined : Number(value)} min={f.min} max={f.max} step={f.step} placeholder={f.placeholder} onChange={onChange} />
    ) : (
      <input className="input mono" value={String(value ?? '')} placeholder={f.placeholder} onChange={(e) => onChange(e.target.value)} />
    )
  return (
    <Field label={f.label} hint={f.hint}>
      {control}
    </Field>
  )
}

function ComponentInspector({ design, s, issues, onService, onDelete, onSelect }: InspectorProps & { s: Service }) {
  const t = awsTemplate(s.template)
  if (!t) return null
  const g = new Graph(design)
  const setProp = (key: string, v: PropValue | undefined) => {
    const next = { ...s.props }
    if (v === undefined) delete next[key]
    else next[key] = v
    // switching the RDS engine moves a default version along with it
    if (t.kind === 'rds' && key === 'engine' && (prop(s, 'version') === '16' || prop(s, 'version') === '8.0')) next.version = v === 'mysql' ? '8.0' : '16'
    onService(s.id, { props: next })
  }
  const mine = issues.filter((i) => i.serviceId === s.id && i.severity !== 'info')
  const hasEnv = t.kind === 'ecs' || t.kind === 'lambda'
  const auto = envPlan(g, s)
  const links = design.links.filter((l) => l.from === s.id || l.to === s.id)
  return (
    <div className="bpanel-body">
      <div className="binsp-head">
        <span className="binsp-icon">
          <Icon name={t.icon} size={18} />
        </span>
        <div>
          <div className="binsp-kind">{t.label}</div>
          <div className="muted">{t.description}</div>
        </div>
      </div>
      <IssueList issues={mine} />

      <Field label="Name" hint={`Terraform: ${t.resource}.${tfName(s.name)}`}>
        <input className="input mono" value={s.name} onChange={(e) => onService(s.id, { name: e.target.value.toLowerCase().replace(/\s+/g, '-') })} />
      </Field>

      {t.fields.map((f) => (
        <PropInput key={f.key} f={f} value={s.props?.[f.key] ?? t.defaults[f.key]} onChange={(v) => setProp(f.key, v)} />
      ))}

      {hasEnv ? (
        <>
          <div className="bsection">Environment</div>
          {s.env.map((e, i) => (
            <div key={i} className="benv">
              <input className="input mono" value={e.key} placeholder="KEY" onChange={(ev) => onService(s.id, { env: s.env.map((x, j) => (j === i ? { ...x, key: ev.target.value } : x)) })} />
              <input className="input mono" value={e.value} placeholder="value" onChange={(ev) => onService(s.id, { env: s.env.map((x, j) => (j === i ? { ...x, value: ev.target.value } : x)) })} />
              <button className="btn ghost icon" title="Remove" onClick={() => onService(s.id, { env: s.env.filter((_, j) => j !== i) })}>
                <Trash2 size={14} />
              </button>
            </div>
          ))}
          <button className="btn ghost" onClick={() => onService(s.id, { env: [...s.env, { key: '', value: '' }] })}>
            <Plus size={14} /> Add variable
          </button>
          {auto.length ? (
            <div className="bauto">
              {auto.map((e) => (
                <div key={e.key}>
                  <code>{e.key}</code> <span className="muted">{e.secret ? `from Secrets Manager (${e.callee.name})` : `from ${e.callee.name}`}</span>
                </div>
              ))}
            </div>
          ) : null}
        </>
      ) : null}

      <div className="bsection">Connections</div>
      <p className="bfield-h">{t.connects}</p>
      {links.length ? (
        <div className="bconns">
          {links.map((l) => {
            const a = g.byId.get(l.from)
            const b = g.byId.get(l.to)
            if (!a || !b) return null
            const effect = linkEffect(a, b)
            return (
              <button key={l.id} className={`bconn ${effect ? '' : 'none'}`} onClick={() => onSelect({ type: 'link', id: l.id })}>
                <span className="mono">
                  {a.name} <ArrowRight size={11} /> {b.name}
                </span>
                <span className="muted">{effect ?? 'Does nothing in Terraform.'}</span>
              </button>
            )
          })}
        </div>
      ) : (
        <p className="muted">Not connected yet.</p>
      )}

      <button className="btn danger" onClick={onDelete}>
        <Trash2 size={14} /> Delete {s.name}
      </button>
    </div>
  )
}

function LinkInspector({ design, l, issues, onDelete }: InspectorProps & { l: Link }) {
  const a = design.services.find((s) => s.id === l.from)
  const b = design.services.find((s) => s.id === l.to)
  if (!a || !b) return null
  const effect = linkEffect(a, b)
  const mine = issues.filter((i) => i.linkId === l.id)
  return (
    <div className="bpanel-body">
      <div className="binsp-head">
        <div>
          <div className="binsp-kind">Connection</div>
          <div className="mono">
            {a.name} → {b.name}
          </div>
        </div>
      </div>
      <IssueList issues={mine} />
      <p className="muted">{effect ?? `${a.name} → ${b.name} has no meaning the builder can turn into Terraform.`}</p>
      <button className="btn danger" onClick={onDelete}>
        <Trash2 size={14} /> Remove connection
      </button>
    </div>
  )
}
