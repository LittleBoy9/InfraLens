import { useState } from 'react'
import { AlertTriangle, Check, CircleAlert, Copy, Download, Info, Plus, Trash2 } from 'lucide-react'
import JSZip from 'jszip'
import { CodeView } from '../../components/CodeView'
import { Icon } from '../../components/Icon'
import type { SourceFile } from '../../core/model/build'
import { linkEnv, secretVar, type Design, type Link, type Service } from './design'
import { isStateful, templateById } from './templates'
import type { Issue } from './validate'

/* ------------------------------------------------------------------ inputs */

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="bfield">
      <span className="bfield-l">{label}</span>
      {children}
      {hint ? <span className="bfield-h">{hint}</span> : null}
    </label>
  )
}

function Num({ value, onChange, min, step, placeholder }: { value?: number; onChange: (v: number | undefined) => void; min?: number; step?: number; placeholder?: string }) {
  return (
    <input
      className="input"
      type="number"
      value={value ?? ''}
      min={min}
      step={step}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
    />
  )
}

function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" className={`btoggle ${on ? 'on' : ''}`} onClick={() => onChange(!on)} aria-pressed={on}>
      <span className="btoggle-knob" />
      {label}
    </button>
  )
}

/* ------------------------------------------------------------------ inspector */

interface InspectorProps {
  design: Design
  sel: { type: 'svc' | 'link'; id: string } | null
  issues: Issue[]
  onService: (id: string, patch: Partial<Service>) => void
  onLink: (id: string, patch: Partial<Link>) => void
  onDelete: () => void
  onRename: (name: string) => void
  onSelect: (sel: { type: 'svc' | 'link'; id: string } | null) => void
}

export function Inspector(props: InspectorProps) {
  const { design, sel } = props
  if (sel?.type === 'svc') {
    const s = design.services.find((x) => x.id === sel.id)
    if (s) return <ServiceInspector {...props} s={s} />
  }
  if (sel?.type === 'link') {
    const l = design.links.find((x) => x.id === sel.id)
    if (l) return <LinkInspector {...props} l={l} />
  }
  return (
    <div className="bpanel-body">
      <Field label="Project name">
        <input className="input" value={design.name} onChange={(e) => props.onRename(e.target.value)} />
      </Field>
      <div className="bhelp">
        <p>
          <b>How to build:</b>
        </p>
        <ol>
          <li>Drag components from the left onto the canvas.</li>
          <li>
            Connect them: drag from the <b>right edge</b> of a service to the service it <b>uses</b> (api → db). Connection details (DATABASE_URL, start order) are filled in for you.
          </li>
          <li>Click a service or a connection to edit it here.</li>
          <li>Check the Problems tab, run a Load test, then download or simulate.</li>
        </ol>
        <p className="muted">Delete a selected item with Backspace / Delete.</p>
      </div>
      <div className="bstats">
        <span>
          <b>{design.services.length}</b> services
        </span>
        <span>
          <b>{design.links.length}</b> connections
        </span>
      </div>
    </div>
  )
}

function IssueList({ issues }: { issues: Issue[] }) {
  if (!issues.length) return null
  return (
    <div className="bissues-inline">
      {issues.map((i, k) => (
        <div key={k} className={`bissue ${i.severity}`}>
          <SevIcon s={i.severity} />
          <div>
            <div>{i.message}</div>
            {i.fix ? <div className="bissue-fix">{i.fix}</div> : null}
          </div>
        </div>
      ))}
    </div>
  )
}

function ServiceInspector({ design, s, issues, onService, onDelete }: InspectorProps & { s: Service }) {
  const t = templateById(s.template)
  const set = (patch: Partial<Service>) => onService(s.id, patch)
  const auto = linkEnv(design, s)
  const secrets = Object.entries(t.secrets ?? {})
  const mine = issues.filter((i) => i.serviceId === s.id && i.severity !== 'info')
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

      <Field label="Service name" hint="Other containers reach it at this hostname.">
        <input className="input mono" value={s.name} onChange={(e) => set({ name: e.target.value.toLowerCase().replace(/\s+/g, '-') })} />
      </Field>

      {t.build ? (
        <Toggle on={s.build} onChange={(v) => set({ build: v, image: v ? s.image : s.image || `${s.name}:1.0.0` })} label={s.build ? `Build from ./${s.name} (starter Dockerfile included)` : 'Use a pre-built image'} />
      ) : null}
      {!s.build ? (
        <Field label="Image" hint="Pin a version, e.g. postgres:16.4">
          <input className="input mono" value={s.image} onChange={(e) => set({ image: e.target.value.trim() })} />
        </Field>
      ) : null}

      <div className="bgrid2">
        <Field label="Container port" hint="Port the app listens on">
          <Num value={s.containerPort} min={1} onChange={(v) => set({ containerPort: v })} placeholder="none" />
        </Field>
        <Field label="Publish on host port" hint={s.hostPort ? `localhost:${s.hostPort}` : 'Not reachable from outside'}>
          <Num value={s.hostPort} min={1} onChange={(v) => set({ hostPort: v })} placeholder="internal only" />
        </Field>
      </div>

      <Field label="Replicas" hint={isStateful(t.role) ? 'Stateful services stay at 1: replicas would not share data.' : 'Number of identical containers. Put a proxy in front to spread traffic.'}>
        <Num value={s.replicas} min={1} onChange={(v) => set({ replicas: Math.max(1, Math.round(v ?? 1)) })} />
      </Field>

      <div className="btoggles">
        {t.healthcheck ? <Toggle on={s.healthcheck} onChange={(v) => set({ healthcheck: v })} label="Health check" /> : null}
        {t.volumeMount ? <Toggle on={s.volume} onChange={(v) => set({ volume: v })} label={`Persistent volume (${t.volumeMount})`} /> : null}
      </div>

      {t.command !== undefined || s.command ? (
        <Field label="Command">
          <input className="input mono" value={s.command ?? ''} onChange={(e) => set({ command: e.target.value || undefined })} />
        </Field>
      ) : null}

      <div className="bsection">Environment</div>
      {s.env.map((e, i) => (
        <div key={i} className="benv">
          <input className="input mono" value={e.key} placeholder="KEY" onChange={(ev) => set({ env: s.env.map((x, j) => (j === i ? { ...x, key: ev.target.value } : x)) })} />
          <input className="input mono" value={e.value} placeholder="value" onChange={(ev) => set({ env: s.env.map((x, j) => (j === i ? { ...x, value: ev.target.value } : x)) })} />
          <button className="btn ghost icon" title="Remove" onClick={() => set({ env: s.env.filter((_, j) => j !== i) })}>
            <Trash2 size={14} />
          </button>
        </div>
      ))}
      <button className="btn ghost" onClick={() => set({ env: [...s.env, { key: '', value: '' }] })}>
        <Plus size={14} /> Add variable
      </button>
      {secrets.length || auto.length ? (
        <div className="bauto">
          {secrets.map(([k, suf]) => (
            <div key={k}>
              <code>{k}</code> ← <code>${'{'}{secretVar(s, suf)}{'}'}</code> <span className="muted">random password in .env</span>
            </div>
          ))}
          {auto.map((e) => (
            <div key={e.key}>
              <code>{e.key}</code> <span className="muted">added by connection</span>
            </div>
          ))}
        </div>
      ) : null}

      <div className="bsection">Resources (optional)</div>
      <div className="bgrid2">
        <Field label="CPU limit">
          <Num value={s.cpus} min={0.1} step={0.1} placeholder="e.g. 0.5" onChange={(v) => set({ cpus: v })} />
        </Field>
        <Field label="Memory limit (MB)">
          <Num value={s.memoryMb} min={16} step={64} placeholder="e.g. 512" onChange={(v) => set({ memoryMb: v })} />
        </Field>
      </div>

      <div className="bsection">Performance (for the load test)</div>
      <div className="bgrid2">
        <Field label="Requests/s per replica">
          <Num value={s.capacity} min={1} onChange={(v) => set({ capacity: Math.max(1, v ?? 1) })} />
        </Field>
        <Field label="Own latency (ms)">
          <Num value={s.latencyMs} min={0.1} step={0.5} onChange={(v) => set({ latencyMs: Math.max(0.1, v ?? 1) })} />
        </Field>
      </div>
      <p className="bfield-h">Defaults are rough estimates for a typical {t.label}. Replace them with numbers measured on your own app for realistic results.</p>

      <button className="btn danger" onClick={onDelete}>
        <Trash2 size={14} /> Delete {s.name}
      </button>
    </div>
  )
}

function LinkInspector({ design, l, issues, onLink, onDelete }: InspectorProps & { l: Link }) {
  const a = design.services.find((s) => s.id === l.from)
  const b = design.services.find((s) => s.id === l.to)
  if (!a || !b) return null
  const isProxy = templateById(a.template).role === 'proxy'
  const env = linkEnv(design, a).find((e) => e.value.includes(`@${b.name}:`) || e.value.includes(`//${b.name}:`))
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
      <p className="muted">
        {a.name} uses {b.name}. In compose.yaml this becomes <code>depends_on</code> (so {b.name} starts first)
        {env ? (
          <>
            {' '}
            and the variable <code>{env.key}</code> in {a.name}
          </>
        ) : null}
        {isProxy ? <> and a route in the NGINX config</> : null}.
      </p>
      <Toggle on={l.waitHealthy} onChange={(v) => onLink(l.id, { waitHealthy: v })} label={`Wait until ${b.name} is healthy before starting ${a.name}`} />
      <Field
        label={isProxy ? 'Traffic weight' : 'Calls per request'}
        hint={
          isProxy
            ? 'A proxy sends each request to one app. Weights set how traffic splits, e.g. 1 and 3 = 25% / 75%.'
            : `How many times ${a.name} calls ${b.name} for each request it handles (0.2 = on 20% of requests). Used by the load test.`
        }
      >
        <Num value={l.calls} min={0} step={0.1} onChange={(v) => onLink(l.id, { calls: Math.max(0, v ?? 0) })} />
      </Field>
      <button className="btn danger" onClick={onDelete}>
        <Trash2 size={14} /> Remove connection
      </button>
    </div>
  )
}

/* ------------------------------------------------------------------ files */

export function FilesPanel({ files, projectName }: { files: SourceFile[]; projectName: string }) {
  const [active, setActive] = useState(files[0]?.path ?? '')
  const [copied, setCopied] = useState(false)
  const f = files.find((x) => x.path === active) ?? files[0]
  const lang = (p: string) => (p.endsWith('.yaml') ? 'yaml' : /Dockerfile$/.test(p) ? 'dockerfile' : 'text')
  const copy = async () => {
    if (!f) return
    try {
      await navigator.clipboard.writeText(f.content)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      /* clipboard blocked */
    }
  }
  return (
    <div className="bpanel-body files">
      <div className="bfile-tabs">
        {files.map((x) => (
          <button key={x.path} className={`bfile-tab ${x.path === f?.path ? 'on' : ''}`} onClick={() => setActive(x.path)}>
            {x.path}
          </button>
        ))}
      </div>
      <div className="bfile-actions">
        <button className="btn" onClick={copy}>
          {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? 'Copied' : 'Copy'}
        </button>
        <button className="btn primary" onClick={() => downloadZip(files, projectName)}>
          <Download size={14} /> Download all (.zip)
        </button>
      </div>
      {f ? <CodeView code={f.content.replace(/\n$/, '')} lang={lang(f.path)} /> : null}
      <p className="bfield-h">
        Unzip, then run <code>docker compose up -d</code> in that folder. Folders with a starter Dockerfile need your app's source code next to it.
      </p>
    </div>
  )
}

export async function downloadZip(files: SourceFile[], name: string) {
  const zip = new JSZip()
  const root = zip.folder(name || 'app')!
  for (const f of files) root.file(f.path, f.content)
  const blob = await zip.generateAsync({ type: 'blob' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `${name || 'app'}.zip`
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 2000)
}

/* ------------------------------------------------------------------ problems */

function SevIcon({ s }: { s: Issue['severity'] }) {
  return s === 'error' ? <CircleAlert size={15} /> : s === 'warning' ? <AlertTriangle size={15} /> : <Info size={15} />
}

export function ProblemsPanel({ issues, design, onSelect }: { issues: Issue[]; design: Design; onSelect: InspectorProps['onSelect'] }) {
  const errors = issues.filter((i) => i.severity === 'error').length
  const warnings = issues.filter((i) => i.severity === 'warning').length
  return (
    <div className="bpanel-body">
      <div className={`bverdict ${errors ? 'error' : warnings ? 'warning' : 'ok'}`}>
        {errors ? <CircleAlert size={18} /> : warnings ? <AlertTriangle size={18} /> : <Check size={18} />}
        <div>
          <b>{errors ? `${errors} error${errors > 1 ? 's' : ''}: docker compose up would fail or misbehave` : warnings ? 'Valid, with warnings' : 'Valid: ready to run'}</b>
          <div className="muted">
            {errors} errors · {warnings} warnings · {issues.length - errors - warnings} tips
          </div>
        </div>
      </div>
      {issues.map((i, k) => {
        const svc = design.services.find((s) => s.id === i.serviceId)
        return (
          <button key={k} className={`bissue ${i.severity} click`} onClick={() => (i.linkId ? onSelect({ type: 'link', id: i.linkId }) : svc ? onSelect({ type: 'svc', id: svc.id }) : undefined)}>
            <SevIcon s={i.severity} />
            <div>
              <div>{i.message}</div>
              {i.fix ? <div className="bissue-fix">{i.fix}</div> : null}
            </div>
          </button>
        )
      })}
    </div>
  )
}
