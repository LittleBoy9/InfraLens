import { useMemo } from 'react'
import type { HclBlock } from '../../core/parser/hcl'
import { actionInfo, parseUses, pinText } from '../../core/adapters/githubActionsCatalog'
import { CodeView } from '../../components/CodeView'

/** attribute values are stored JSON-encoded by the adapter */
function value(expr: string): string {
  try {
    const v: unknown = JSON.parse(expr)
    return typeof v === 'string' ? v : expr
  } catch {
    return expr
  }
}

interface Step {
  name: string
  line: number
  endLine: number
  uses?: string
  run?: string
  runLine: number
  cond?: string
  id?: string
  settings: { k: string; v: string }[]
}

/** the ordered steps of a CI job (GitHub Actions): actions with their pin, scripts as code */
export function StepsSection({ steps, issueLines, icon }: { steps: HclBlock[]; issueLines: Set<number>; icon: React.ReactNode }) {
  const list = useMemo<Step[]>(
    () =>
      steps.map((b) => {
        const get = (k: string) => b.attributes.find((a) => a.name === k)
        const run = get('run')
        return {
          name: b.labels[0] ?? 'step',
          line: b.line,
          endLine: b.endLine,
          uses: get('uses') ? value(get('uses')!.expr) : undefined,
          run: run ? value(run.expr) : undefined,
          runLine: run?.line ?? b.line,
          cond: get('if') ? value(get('if')!.expr) : undefined,
          id: get('id') ? value(get('id')!.expr) : undefined,
          settings: b.attributes.filter((a) => !['uses', 'run', 'if', 'id'].includes(a.name)).map((a) => ({ k: a.name, v: value(a.expr) })),
        }
      }),
    [steps],
  )
  return (
    <section>
      <h4>
        {icon} Steps <span className="chip">{list.length}</span>
      </h4>
      <ol className="gha-steps">
        {list.map((s, i) => {
          const ref = s.uses ? parseUses(s.uses) : undefined
          const info = s.uses ? actionInfo(s.uses) : undefined
          const flagged = [...issueLines].some((l) => l >= s.line && l <= s.endLine)
          return (
            <li key={i} className={`gha-step ${flagged ? 'flagged' : ''}`}>
              <div className="gha-step-head">
                <span className="gha-step-n mono">{i + 1}</span>
                <b className="gha-step-name">{s.name}</b>
                {s.id ? <span className="chip mono" title="step id (steps.<id>.outputs)">id: {s.id}</span> : null}
              </div>
              {s.cond ? <div className="gha-step-if muted mono">if {s.cond.replace(/^\$\{\{\s*|\s*\}\}$/g, '')}</div> : null}
              {ref && info ? (
                <div className="gha-step-uses">
                  <div>
                    <code className="mono">{ref.action}</code>{' '}
                    <span className={`chip gha-pin pin-${ref.pin}`} title={ref.ref ? `@${ref.ref}` : undefined}>
                      {pinText(ref)}
                    </span>
                  </div>
                  <p className="muted">
                    {info.name !== ref.action ? <b>{info.name}. </b> : null}
                    {info.desc}
                  </p>
                </div>
              ) : null}
              {s.run !== undefined ? <CodeView code={s.run.replace(/\n$/, '')} startLine={s.runLine} lang="text" highlight={issueLines} /> : null}
              {s.settings.length ? (
                <div className="attr-table gha-step-with">
                  {s.settings.map((a) => (
                    <div key={a.k} className="attr-row">
                      <span className="attr-k mono">{a.k}</span>
                      <span className="attr-v mono" title={a.v}>
                        {a.v.length > 120 ? `${a.v.slice(0, 120)}…` : a.v}
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}
            </li>
          )
        })}
      </ol>
    </section>
  )
}
