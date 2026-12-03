/**
 * GitHub Actions adapter: workflows (`.github/workflows/*.yml`) and action metadata
 * (`action.yml`), drawn like infrastructure.
 *
 * Ids (`<path>` = the file's upload path):
 *   `<path>#workflow`                 workflow box (kind `module`, expanded)
 *   `<path>#job.<key>`                job (or a matrix job box)
 *   `<path>#job.<key>[<i>]`           one matrix combination (small matrices are expanded)
 *   `<path>#job.<key>.service.<name>` service container of a job
 *   `<path>#on.<event>`               trigger pill (outside the box, drawn into it)
 *   `<path>#input.<name>`             workflow_dispatch / workflow_call input pill
 *   `<path>#env.<NAME>`               workflow-level env pill
 *   `<path>#action`                   action defined by an action.yml
 *   `gha.secret.<NAME>`, `gha.var.<NAME>`  repository secrets / variables (shared)
 *   `gha.uses.<owner/repo/path@ref>`  reusable workflow that is not in the upload
 *
 * Edges follow the core convention "source = dependency, target = dependent":
 * `needs: build` makes build → deploy, so the build-order waves are the order a
 * run executes its jobs in. A job that calls a reusable workflow depends on that
 * workflow's box (it finishes when every job inside has finished); a workflow
 * started by `workflow_run` depends on the workflow it waits for.
 *
 * Nothing is evaluated: `${{ }}` expressions are only scanned for references
 * (secrets.X, vars.X, inputs.X, env.X, needs.X.outputs.Y). Secret-looking literal
 * values are masked in attributes and listed in `maskLines`.
 */
import { isMap, isScalar, isSeq, LineCounter, parseDocument, type Document, type Pair } from 'yaml'
import { looksSecret, type AdapterResult, type Dep, type InfraNode, type SourceFile } from '../model/build'
import type { HclAttribute, HclBlock } from '../parser/hcl'
import { SERVICE_KINDS } from './compose'
import { cronText, parseUses, pinText, triggerInfo } from './githubActionsCatalog'

type Obj = Record<string, unknown>
type Path = (string | number)[]

const asObj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {})
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined)
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(str).filter((x): x is string => !!x) : str(v) ? [str(v)!] : [])
const base = (p: string) => p.split('/').pop() ?? p
const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')

export const MASK = '••••'
/** literal tokens that are secrets whatever the key is called */
export const SECRET_TOKEN = /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|sk_live_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{20})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/
const SECRET_TOKEN_G = new RegExp(SECRET_TOKEN.source, 'g')
const hasExpr = (s: string) => /\$\{\{/.test(s)

/** a value written in the file that would be a real secret (not an expression) */
const literalSecret = (key: string, v: unknown) => {
  const s = str(v)
  return !!s && looksSecret(key) && !hasExpr(s) && !/^(true|false|\d+)$/i.test(s)
}

// ================================================================ parsing (shared with checks/githubActions.ts)

export interface GhaStep {
  /** 0-based position in the job */
  index: number
  /** display name: `name:`, else the action, else the first line of the script */
  name: string
  obj: Obj
  uses?: string
  run?: string
  line: number
  endLine: number
  usesLine?: number
  /** first source line of the script text (the line after `run: |` for block scalars) */
  runStart?: number
}

export interface GhaJob {
  key: string
  obj: Obj
  line: number
  endLine: number
  steps: GhaStep[]
  uses?: string
  usesLine?: number
  runsOn: string[]
  runsOnLine?: number
  /** id of the node the job is drawn as (plain job or matrix box) */
  nodeId: string
}

export interface GhaFile {
  path: string
  /** raw text (the checks scan it for token-shaped strings) */
  content: string
  kind: 'workflow' | 'action'
  /** workflow box / action node id */
  id: string
  obj: Obj
  name: string
  /** event → its settings (`{}` when the event has none) */
  on: Record<string, unknown>
  onLine: number
  eventLines: Record<string, number>
  jobs: GhaJob[]
  /** composite action steps */
  steps: GhaStep[]
  lineCount: number
  /** line of the key at `path` (falls back to the parent's) */
  keyLine: (path: Path) => number
  /** first/last line of the value at `path` */
  valueLines: (path: Path) => [number, number] | undefined
}

const STEP_LABEL = (s: Obj, i: number) => {
  const name = str(s.name)
  if (name) return name
  const uses = str(s.uses)
  if (uses) return uses
  const run = str(s.run)
  if (run) {
    const first = run.split('\n').find((l) => l.trim()) ?? ''
    return first.length > 48 ? `${first.slice(0, 47).trim()}…` : first.trim() || `Step ${i + 1}`
  }
  return `Step ${i + 1}`
}

export const isActionMetadata = (p: string) => /^action\.ya?ml$/i.test(base(p))

/** parse every workflow / action.yml; YAML errors are reported, never thrown */
export function readGhaFiles(files: SourceFile[]): { files: GhaFile[]; errors: AdapterResult['errors'] } {
  const out: GhaFile[] = []
  const errors: AdapterResult['errors'] = []
  for (const f of files) {
    const lc = new LineCounter()
    let doc: Document
    try {
      doc = parseDocument(f.content, { lineCounter: lc, uniqueKeys: false })
    } catch (e) {
      errors.push({ file: f.path, line: 1, message: (e as Error).message })
      continue
    }
    const lineOf = (offset: number) => lc.linePos(offset).line
    const endLineOf = (offset: number) => {
      const p = lc.linePos(offset)
      return p.col === 1 ? p.line - 1 : p.line
    }
    if (doc.errors.length) {
      for (const e of doc.errors) errors.push({ file: f.path, line: lineOf(e.pos[0]), message: e.message.split('\n')[0] })
      continue
    }
    let js: unknown
    try {
      js = doc.toJS({ maxAliasCount: 1000 })
    } catch (e) {
      errors.push({ file: f.path, line: 1, message: (e as Error).message })
      continue
    }
    if (!js || typeof js !== 'object' || Array.isArray(js)) {
      errors.push({ file: f.path, line: 1, message: 'Not a GitHub Actions workflow: expected a map with on: and jobs:.' })
      continue
    }
    const obj = js as Obj
    const lineCount = f.content.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').length
    const nodeAt = (path: Path) => doc.getIn(path, true) as { range?: [number, number, number]; type?: string } | undefined
    const keyLine = (path: Path): number => {
      for (let n = path.length; n > 0; n--) {
        const parent = n === 1 ? doc.contents : doc.getIn(path.slice(0, n - 1), true)
        const last = path[n - 1]
        if (isMap(parent)) {
          const p = (parent.items as Pair[]).find((x) => isScalar(x.key) && String(x.key.value) === String(last))
          const r = (p?.key as { range?: [number, number, number] } | undefined)?.range
          if (r) return lineOf(r[0])
        } else if (isSeq(parent) && typeof last === 'number') {
          const r = (parent.items[last] as { range?: [number, number, number] } | undefined)?.range
          if (r) return lineOf(r[0])
        }
      }
      return 1
    }
    const valueLines = (path: Path): [number, number] | undefined => {
      const r = nodeAt(path)?.range
      return r ? [lineOf(r[0]), Math.max(lineOf(r[0]), endLineOf(r[1]))] : undefined
    }
    /** a map entry spans from its key to the end of its value */
    const entryLines = (path: Path): [number, number] => {
      const start = keyLine(path)
      const v = valueLines(path)
      return [start, v ? Math.max(start, v[1]) : start]
    }

    const readSteps = (raw: unknown, at: Path): GhaStep[] =>
      (Array.isArray(raw) ? raw : []).flatMap((s, i) => {
        if (!s || typeof s !== 'object' || Array.isArray(s)) return []
        const o = s as Obj
        const range = valueLines([...at, i]) ?? [keyLine(at), keyLine(at)]
        const runNode = nodeAt([...at, i, 'run'])
        const runVal = valueLines([...at, i, 'run'])
        const block = runNode?.type === 'BLOCK_LITERAL' || runNode?.type === 'BLOCK_FOLDED'
        return [{
          index: i,
          name: STEP_LABEL(o, i),
          obj: o,
          uses: str(o.uses),
          run: typeof o.run === 'string' ? o.run : str(o.run),
          line: range[0],
          endLine: range[1],
          usesLine: o.uses !== undefined ? keyLine([...at, i, 'uses']) : undefined,
          runStart: runVal ? runVal[0] + (block ? 1 : 0) : undefined,
        }]
      })

    const action = isActionMetadata(f.path)
    const id = `${f.path}#${action ? 'action' : 'workflow'}`
    const rawOn = obj.on ?? obj['true']
    const on: Record<string, unknown> = {}
    const eventLines: Record<string, number> = {}
    const onKey = 'on' in obj ? 'on' : 'true'
    if (typeof rawOn === 'string') on[rawOn] = {}
    else if (Array.isArray(rawOn)) {
      for (const e of rawOn) if (str(e)) on[str(e)!] = {}
    }
    else for (const [k, v] of Object.entries(asObj(rawOn))) on[k] = v ?? {}
    const onNode = doc.getIn([onKey], true)
    for (const e of Object.keys(on)) {
      let l = keyLine([onKey])
      if (isMap(onNode)) l = keyLine([onKey, e])
      else if (isSeq(onNode)) {
        const idx = (onNode.items as unknown[]).findIndex((x) => isScalar(x) && x.value === e)
        if (idx >= 0) l = keyLine([onKey, idx])
      }
      eventLines[e] = l
    }

    const jobs: GhaJob[] = []
    if (!action) {
      for (const [key, raw] of Object.entries(asObj(obj.jobs))) {
        const [line, endLine] = entryLines(['jobs', key])
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          errors.push({ file: f.path, line, message: `Job "${key}" is not a map of settings: skipped.` })
          continue
        }
        const j = raw as Obj
        const ro = j['runs-on']
        const runsOn = typeof ro === 'object' && ro && !Array.isArray(ro) ? [...list(asObj(ro).labels), ...(str(asObj(ro).group) ? [`group: ${str(asObj(ro).group)}`] : [])] : list(ro)
        jobs.push({
          key,
          obj: j,
          line,
          endLine,
          steps: readSteps(j.steps, ['jobs', key, 'steps']),
          uses: str(j.uses),
          usesLine: j.uses !== undefined ? keyLine(['jobs', key, 'uses']) : undefined,
          runsOn,
          runsOnLine: ro !== undefined ? keyLine(['jobs', key, 'runs-on']) : undefined,
          nodeId: `${f.path}#job.${key}`,
        })
      }
    }
    out.push({
      path: f.path,
      content: f.content,
      kind: action ? 'action' : 'workflow',
      id,
      obj,
      name: str(obj.name) ?? (action ? base(dirOf(f.path)) || base(f.path) : base(f.path)),
      on,
      onLine: rawOn !== undefined ? keyLine([onKey]) : 1,
      eventLines,
      jobs,
      steps: action ? readSteps(asObj(obj.runs).steps, ['runs', 'steps']) : [],
      lineCount,
      keyLine,
      valueLines,
    })
  }
  return { files: out, errors }
}

// ================================================================ matrix

export interface Matrix {
  /** expanded combinations, undefined when the matrix comes from an expression */
  combos?: Obj[]
  axes: string[]
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** strategy.matrix → combinations, following GitHub's include / exclude rules */
export function expandMatrix(m: unknown): Matrix {
  if (typeof m === 'string') return { axes: [] }
  const o = asObj(m)
  const axes = Object.keys(o).filter((k) => k !== 'include' && k !== 'exclude')
  let combos: Obj[] = [{}]
  for (const a of axes) {
    const vals = o[a]
    if (!Array.isArray(vals)) return { axes } // `${{ fromJSON(…) }}`: unknown until run time
    combos = combos.flatMap((c) => vals.map((v) => ({ ...c, [a]: v })))
  }
  if (!axes.length) combos = []
  for (const ex of Array.isArray(o.exclude) ? o.exclude : []) {
    const e = asObj(ex)
    combos = combos.filter((c) => !Object.entries(e).every(([k, v]) => same(c[k], v)))
  }
  const original = combos.map((c) => ({ ...c }))
  if (typeof o.include === 'string') return { axes }
  for (const inc of Array.isArray(o.include) ? o.include : []) {
    const e = asObj(inc)
    let matched = false
    combos.forEach((c, i) => {
      // added to an original combination only where it overwrites none of its matrix values
      if (i < original.length && Object.entries(e).every(([k, v]) => !axes.includes(k) || same(original[i][k], v))) {
        Object.assign(c, Object.fromEntries(Object.entries(e).filter(([k]) => !axes.includes(k))))
        matched = true
      }
    })
    if (!matched) combos.push({ ...e })
  }
  return { combos, axes }
}

const comboText = (c: Obj) =>
  Object.values(c)
    .map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v)))
    .join(', ')

/** small matrices are drawn as one node per combination */
export const MAX_EXPANDED = 12

// ================================================================ references in ${{ }} expressions

interface Ref {
  kind: 'secret' | 'var' | 'input' | 'env' | 'output'
  name: string
  job?: string
}

const exprs = (s: string): string[] => [...s.matchAll(/\$\{\{([\s\S]*?)\}\}/g)].map((m) => m[1])

function refsIn(expr: string): Ref[] {
  const out: Ref[] = []
  for (const m of expr.matchAll(/\bsecrets\.([A-Za-z_][\w-]*)/g)) out.push({ kind: 'secret', name: m[1] })
  for (const m of expr.matchAll(/\bsecrets\[\s*['"]([\w-]+)['"]\s*\]/g)) out.push({ kind: 'secret', name: m[1] })
  for (const m of expr.matchAll(/\bvars\.([A-Za-z_][\w-]*)/g)) out.push({ kind: 'var', name: m[1] })
  for (const m of expr.matchAll(/\b(?:github\.event\.)?inputs\.([A-Za-z_][\w-]*)/g)) out.push({ kind: 'input', name: m[1] })
  for (const m of expr.matchAll(/(?<![\w.])env\.([A-Za-z_]\w*)/g)) out.push({ kind: 'env', name: m[1] })
  for (const m of expr.matchAll(/\bneeds\.([\w-]+)\.outputs\.([\w-]+)/g)) out.push({ kind: 'output', job: m[1], name: m[2] })
  return out
}

/** every reference in a value (deep); `if:` values are expressions even without ${{ }} */
function collectRefs(v: unknown, key = ''): Ref[] {
  if (typeof v === 'string') return key === 'if' && !hasExpr(v) ? refsIn(v) : exprs(v).flatMap(refsIn)
  if (Array.isArray(v)) return v.flatMap((x) => collectRefs(x))
  if (v && typeof v === 'object') return Object.entries(v as Obj).flatMap(([k, x]) => collectRefs(x, k))
  return []
}

// ================================================================ text helpers

function redact(v: unknown, key = ''): unknown {
  if (typeof v === 'string') return literalSecret(key, v) ? MASK : v.replace(SECRET_TOKEN_G, MASK)
  if (Array.isArray(v)) return v.map((x) => redact(x))
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Obj).map(([k, x]) => [k, redact(x, k)]))
  return v
}

function fmt(v: unknown, key = ''): string {
  if (v === null || v === undefined) return 'null'
  const r = redact(v, key)
  if (typeof r === 'string') return JSON.stringify(r)
  if (typeof r === 'number' || typeof r === 'boolean') return String(r)
  const s = JSON.stringify(r)
  return s.length > 300 ? s.slice(0, 300) + '…' : s
}

const filterText = (o: Obj) => {
  const parts: string[] = []
  const b = list(o.branches)
  const t = list(o.tags)
  const p = list(o.paths)
  const bi = list(o['branches-ignore'])
  const pi = list(o['paths-ignore'])
  const types = list(o.types)
  if (types.length) parts.push(types.join(', '))
  if (b.length) parts.push(`branch${b.length > 1 ? 'es' : ''} ${b.join(', ')}`)
  if (bi.length) parts.push(`except branch${bi.length > 1 ? 'es' : ''} ${bi.join(', ')}`)
  if (t.length) parts.push(`tag${t.length > 1 ? 's' : ''} ${t.join(', ')}`)
  if (p.length) parts.push(`only when ${p.join(', ')} change`)
  if (pi.length) parts.push(`not when only ${pi.join(', ')} change`)
  return parts.join('; ')
}

/** one plain-English line per trigger */
export function triggerText(event: string, settings: unknown): string {
  const o = asObj(settings)
  const filters = filterText(o)
  switch (event) {
    case 'push':
      return `On push${filters ? ` (${filters})` : ''}.`
    case 'pull_request':
    case 'pull_request_target':
      return `On pull requests${list(o.branches).length ? ` into ${list(o.branches).join(', ')}` : ''}${filters ? ` (${filterText({ ...o, branches: undefined })})`.replace(' ()', '') : ''}${event === 'pull_request_target' ? ', in the base repository context (write token + secrets)' : ''}.`
    case 'schedule': {
      const crons = (Array.isArray(settings) ? settings : []).map((x) => str(asObj(x).cron)).filter((x): x is string => !!x)
      return crons.length ? `On a schedule: ${crons.map(cronText).join('; ')}.` : 'On a schedule.'
    }
    case 'workflow_dispatch': {
      const inputs = Object.keys(asObj(o.inputs))
      return `Manually (Run workflow button / gh workflow run)${inputs.length ? ` with input${inputs.length > 1 ? 's' : ''} ${inputs.join(', ')}` : ''}.`
    }
    case 'workflow_call':
      return `When another workflow calls it (reusable workflow)${Object.keys(asObj(o.inputs)).length ? ` with inputs ${Object.keys(asObj(o.inputs)).join(', ')}` : ''}.`
    case 'workflow_run': {
      const wfs = list(o.workflows)
      return `After workflow ${wfs.join(', ') || '?'} ${list(o.types).join('/') || 'completed'}${list(o.branches).length ? ` on ${list(o.branches).join(', ')}` : ''}.`
    }
    default:
      return `On ${triggerInfo(event).label}${filters ? ` (${filters})` : ''}.`
  }
}

const permText = (p: unknown): string => {
  if (typeof p === 'string') return p === 'write-all' ? 'write-all (every scope read/write)' : p === 'read-all' ? 'read-all' : p
  const e = Object.entries(asObj(p))
  return e.length ? e.map(([k, v]) => `${k}: ${String(v)}`).join(', ') : 'none (empty: the token can do nothing)'
}

/** edge label for a reference made in a step: `step 2 · Build and push` */
const stepVia = (s: GhaStep) => {
  const name = s.name.length > 28 ? `${s.name.slice(0, 27).trim()}…` : s.name
  return `step ${s.index + 1} · ${name}`
}
const unwrap = (s: string) => s.replace(/\$\{\{\s*([\s\S]*?)\s*\}\}/g, '$1')

const JOB_ICONS: [RegExp, string][] = [
  [/deploy|rollout|promote|ship/, 'Rocket'],
  [/\b(release|publish|tag)\b/, 'Tag'],
  [/codeql|secur|scan|audit|trivy|snyk/, 'ShieldCheck'],
  [/lint|format|typecheck|style|prettier|eslint/, 'ListChecks'],
  [/test|e2e|spec|check|verify|smoke/, 'FlaskConical'],
  [/docker|image|container/, 'Container'],
  [/build|compile|bundle|package/, 'Hammer'],
  [/migrat|db|database/, 'Database'],
]
const jobIcon = (text: string) => JOB_ICONS.find(([re]) => re.test(text.toLowerCase()))?.[1] ?? 'Play'

// ================================================================ adapter

export function githubActionsAdapter(files: SourceFile[]): AdapterResult {
  const { files: parsed, errors } = readGhaFiles(files)
  const unresolved: AdapterResult['unresolved'] = []
  const nodes = new Map<string, InfraNode>()

  const mk = (n: Omit<InfraNode, 'format' | 'modulePath' | 'attributes' | 'blocks' | 'deps' | 'provider'> & Partial<InfraNode>): InfraNode => {
    const node: InfraNode = { format: 'github-actions', modulePath: [], attributes: [], blocks: [], deps: [], provider: 'github', ...n }
    nodes.set(node.id, node)
    return node
  }
  const addDep = (n: InfraNode, d: Omit<Dep, 'explicit'> & { explicit?: boolean }) => {
    if (d.target === n.id || n.deps.some((x) => x.target === d.target && x.via === d.via)) return
    n.deps.push({ explicit: false, ...d })
  }
  const note = (n: InfraNode, t: string) => {
    n.notes = [...(n.notes ?? []), t]
  }
  const mask = (n: InfraNode, lines: Iterable<number>) => {
    const s = new Set([...(n.maskLines ?? []), ...lines])
    if (s.size) n.maskLines = [...s].sort((a, b) => a - b)
  }

  // repository root of a file: everything before `.github/` (or its folder for loose uploads)
  const rootOf = (p: string) => {
    const i = p.search(/(^|\/)\.github\//)
    return i < 0 ? `${dirOf(p)}${dirOf(p) ? '/' : ''}` : p.slice(0, i === 0 && p.startsWith('.github/') ? 0 : i + 1)
  }
  const workflows = parsed.filter((f) => f.kind === 'workflow')
  const actions = parsed.filter((f) => f.kind === 'action')
  /** `./.github/workflows/x.yml` from a caller → the uploaded workflow */
  const findWorkflow = (from: string, uses: string) => {
    const want = (rootOf(from) + uses.replace(/^\.\//, '')).replace(/\/+/g, '/')
    return workflows.find((w) => w.path === want) ?? (() => {
      const byName = workflows.filter((w) => base(w.path) === base(uses))
      return byName.length === 1 ? byName[0] : undefined
    })()
  }
  /**
   * `./.github/actions/setup` → its uploaded action.yml. Exact path from the repo root first;
   * otherwise a unique folder ending in that path (with or without `.github/`), for uploads of
   * only the `.github` folder or of a sub-folder.
   */
  const findAction = (from: string, uses: string) => {
    const rel = uses.replace(/^\.\//, '').replace(/\/+$/, '').replace(/\/+/g, '/')
    const exact = actions.find((a) => dirOf(a.path) === rootOf(from) + rel)
    if (exact) return exact
    for (const tail of [rel, rel.replace(/^\.github\//, '')]) {
      const hits = actions.filter((a) => dirOf(a.path) === tail || dirOf(a.path).endsWith(`/${tail}`))
      if (hits.length === 1) return hits[0]
    }
    return undefined
  }

  // ---- shared pills: secrets / vars (created on first reference)
  const secretPill = (name: string, file: string, line: number) => {
    const id = `gha.secret.${name}`
    if (!nodes.has(id)) {
      const auto = name === 'GITHUB_TOKEN'
      mk({
        id, kind: 'variable', type: 'secret', name, file, line, endLine: line, implicit: true, secret: true,
        category: 'security', icon: 'Lock', pillLabel: 'secret', kindLabel: 'Secret',
        friendly: auto ? 'Automatic job token' : 'Repository / environment secret',
        description: auto
          ? 'The token GitHub creates for every run. Its rights come from the permissions: settings of the workflow or job, and it expires when the job ends.'
          : 'A secret stored in the repository, organisation or environment settings (never in the file). GitHub masks it in logs; it is not passed to workflows triggered from forks.',
      })
    }
    return id
  }
  const varPill = (name: string, file: string, line: number) => {
    const id = `gha.var.${name}`
    if (!nodes.has(id))
      mk({
        id, kind: 'variable', type: 'variable', name, file, line, endLine: line, implicit: true,
        category: 'utility', icon: 'Variable', pillLabel: 'var', kindLabel: 'Configuration variable',
        friendly: 'Repository / environment variable',
        description: 'A plain (non-secret) configuration variable set in the repository, organisation or environment settings.',
      })
    return id
  }
  const externalWorkflow = (uses: string, file: string, line: number, missing: boolean) => {
    const id = `gha.uses.${uses.replace(/^\.\//, '')}`
    if (!nodes.has(id)) {
      const r = parseUses(uses)
      mk({
        id, kind: 'resource', type: 'reusable workflow', name: base(r.action), file, line, endLine: line, implicit: true, creatable: false,
        category: 'other', icon: 'ExternalLink', kindLabel: 'Reusable workflow',
        friendly: missing ? `${uses} · not in the upload` : `${r.action.split('/').slice(0, 2).join('/')} · ${r.ref ?? 'no version'}`,
        description: missing
          ? `A reusable workflow of this repository (${uses}) that was not uploaded. Upload the whole .github folder to see its jobs.`
          : `A reusable workflow from another repository (${r.action}), ${pinText(r)}. Its jobs run as part of the calling job.`,
      })
    }
    return id
  }

  // ---- steps → blocks (the details panel lists them; compare mode diffs them)
  const stepBlocks = (file: string, steps: GhaStep[], owner: InfraNode) => {
    const masked: number[] = []
    const blocks: HclBlock[] = steps.map((s) => {
      const attrs: HclAttribute[] = []
      const push = (name: string, v: unknown, line = s.line) => attrs.push({ name, expr: fmt(v, name.split('.').pop()), line })
      for (const k of ['id', 'uses', 'if', 'run', 'shell', 'working-directory', 'continue-on-error', 'timeout-minutes'])
        if (s.obj[k] !== undefined) push(k, s.obj[k], k === 'run' ? s.runStart : k === 'uses' ? s.usesLine : undefined)
      for (const [k, v] of Object.entries(asObj(s.obj.with))) push(`with.${k}`, v)
      for (const [k, v] of Object.entries(asObj(s.obj.env))) push(`env.${k}`, v)
      // secret-looking literals in with: / env: and token-shaped strings anywhere
      for (const sect of ['with', 'env'])
        for (const [k, v] of Object.entries(asObj(s.obj[sect]))) if (literalSecret(k, v)) masked.push(...lineRange(file, s, sect, k))
      if (s.run && SECRET_TOKEN.test(s.run) && s.runStart) s.run.split('\n').forEach((l, i) => SECRET_TOKEN.test(l) && masked.push(s.runStart! + i))
      return { type: 'step', labels: [s.name], attributes: attrs, blocks: [], line: s.line, endLine: s.endLine, file }
    })
    owner.blocks.push(...blocks)
    if (masked.length) {
      mask(owner, masked)
      note(owner, 'A step holds a secret-looking literal value (hidden here): move it to a repository secret.')
    }
  }
  const fileOf = new Map(parsed.map((f) => [f.path, f]))
  function lineRange(file: string, s: GhaStep, sect: string, key: string): number[] {
    const f = fileOf.get(file)
    if (!f) return []
    // steps live under jobs.<key>.steps or runs.steps; find the step by its line
    for (const j of f.jobs) {
      const i = j.steps.indexOf(s)
      if (i >= 0) return spread(f.valueLines(['jobs', j.key, 'steps', i, sect, key]))
    }
    const i = f.steps.indexOf(s)
    return i >= 0 ? spread(f.valueLines(['runs', 'steps', i, sect, key])) : []
  }
  const spread = (r: [number, number] | undefined) => (r ? Array.from({ length: r[1] - r[0] + 1 }, (_, i) => r[0] + i) : [])

  /** link a step's `uses: ./local/action` to the uploaded action.yml */
  const linkLocalActions = (n: InfraNode, file: string, steps: GhaStep[]) => {
    for (const s of steps) {
      if (!s.uses || !parseUses(s.uses).local || /\.ya?ml$/i.test(s.uses)) continue
      const a = findAction(file, s.uses)
      if (a) addDep(n, { target: a.id, via: `uses (${stepVia(s)})` })
      else unresolved.push({ from: n.id, ref: `action ${s.uses} (its action.yml is not in the upload)` })
    }
  }

  // ---- actions (action.yml)
  for (const a of actions) {
    try {
      const runs = asObj(a.obj.runs)
      const using = str(runs.using) ?? '?'
      const composite = using === 'composite'
      const n = mk({
        id: a.id, kind: 'resource', type: `${using} action`, name: a.name, file: a.path, line: 1, endLine: a.lineCount,
        category: 'utility', icon: 'Puzzle', kindLabel: 'Action', creatable: false,
        friendly: composite ? `Composite action · ${a.steps.length} step${a.steps.length === 1 ? '' : 's'}` : /^node/.test(using) ? `JavaScript action (${using})` : using === 'docker' ? `Docker action · ${str(runs.image) ?? ''}` : `${using} action`,
        description: `${str(a.obj.description) ? `${str(a.obj.description)} ` : ''}An action defined in this repository (${a.path}). ${composite ? 'A composite action: its steps run inside the job that uses it, as if they were written there.' : /^node/.test(using) ? `It runs ${str(runs.main) ?? 'a JavaScript file'} with ${using}.` : using === 'docker' ? 'It runs inside a Docker container.' : ''}`.trim(),
      })
      for (const [k, v] of Object.entries(asObj(a.obj.inputs))) n.attributes.push({ name: `input.${k}`, expr: fmt(asObj(v).default ?? (asObj(v).required ? '(required)' : '')), line: a.keyLine(['inputs', k]) })
      for (const k of Object.keys(asObj(a.obj.outputs))) n.attributes.push({ name: `output.${k}`, expr: fmt(asObj(asObj(a.obj.outputs)[k]).value ?? ''), line: a.keyLine(['outputs', k]) })
      stepBlocks(a.path, a.steps, n)
      linkLocalActions(n, a.path, a.steps)
      for (const r of collectRefs(a.steps.map((s) => s.obj))) if (r.kind === 'secret') addDep(n, { target: secretPill(r.name, a.path, 1), via: 'steps' })
    } catch (e) {
      errors.push({ file: a.path, line: 1, message: `Could not read action: ${(e as Error).message}` })
    }
  }

  // ---- workflows
  const callers = new Map<string, InfraNode[]>() // called workflow box → caller jobs
  for (const w of workflows) {
    try {
      readWorkflow(w)
    } catch (e) {
      errors.push({ file: w.path, line: 1, message: `Could not fully read this workflow: ${(e as Error).message}` })
    }
  }

  function readWorkflow(w: GhaFile) {
    const events = Object.keys(w.on)
    const reusableOnly = events.length === 1 && events[0] === 'workflow_call'
    const box = mk({
      id: w.id, kind: 'module', expanded: true, type: 'workflow', name: w.name, file: w.path, line: 1, endLine: w.lineCount,
      category: 'utility', icon: 'Workflow', kindLabel: reusableOnly ? 'Reusable workflow' : 'Workflow',
      friendly: events.length ? `on ${events.map((e) => triggerInfo(e).label).join(' · ')}` : 'no triggers',
      description: `${reusableOnly ? 'A reusable workflow: it only runs when another workflow calls it as a job.' : 'A GitHub Actions workflow: when one of its triggers fires, GitHub starts a run and executes its jobs.'} Jobs run in parallel on separate runners unless needs: orders them.`,
    })
    if (!events.length) errors.push({ file: w.path, line: 1, message: 'Workflow without on: triggers — GitHub never starts it.' })
    for (const e of events) note(box, triggerText(e, w.on[e]))

    // workflow-level settings
    const wattr = (k: string) => w.obj[k] !== undefined && box.attributes.push({ name: k, expr: fmt(w.obj[k], k), line: w.keyLine([k]) })
    wattr('on')
    ;['permissions', 'concurrency', 'defaults', 'run-name'].forEach(wattr)
    if (w.obj.permissions !== undefined) note(box, `Token permissions for every job: ${permText(w.obj.permissions)}.`)
    else if (!reusableOnly) note(box, 'No permissions: block, so the job token gets the repository default (often read/write on most scopes).')
    const conc = w.obj.concurrency
    if (conc !== undefined) note(box, `Concurrency group ${str(conc) ?? str(asObj(conc).group) ?? '?'}: only one run at a time${asObj(conc)['cancel-in-progress'] === true ? ', a new run cancels the one in progress' : ', later runs wait'}.`)

    // trigger pills (drawn into the box in the Detailed view)
    for (const e of events) {
      const info = triggerInfo(e)
      const id = `${w.path}#on.${e}`
      const t = mk({
        id, kind: 'variable', type: 'trigger', name: info.label, file: w.path, line: w.eventLines[e] ?? w.onLine,
        endLine: (w.valueLines([w.obj.on !== undefined ? 'on' : 'true', e]) ?? [0, w.eventLines[e] ?? w.onLine])[1],
        category: 'utility', icon: info.icon, pillLabel: 'on', kindLabel: 'Trigger',
        friendly: triggerText(e, w.on[e]).replace(/\.$/, ''), description: info.desc,
      })
      if (Array.isArray(w.obj.on) || typeof w.obj.on === 'string') t.endLine = t.line
      if (e === 'workflow_run')
        for (const name of list(asObj(w.on[e]).workflows)) {
          const other = workflows.find((o) => o !== w && (o.name === name || base(o.path) === name))
          if (other) addDep(t, { target: other.id, via: 'workflow_run' })
          else unresolved.push({ from: t.id, ref: `workflow "${name}" (workflow_run; not in the upload)` })
        }
      addDep(box, { target: id, via: 'trigger' })
    }
    // inputs (workflow_dispatch / workflow_call)
    for (const e of ['workflow_dispatch', 'workflow_call'])
      for (const [k, v] of Object.entries(asObj(asObj(w.on[e]).inputs))) {
        const id = `${w.path}#input.${k}`
        if (nodes.has(id)) continue
        const o = asObj(v)
        const r = w.valueLines([w.obj.on !== undefined ? 'on' : 'true', e, 'inputs', k])
        mk({
          id, kind: 'variable', type: `input (${str(o.type) ?? 'string'})`, name: k, file: w.path, line: w.keyLine([w.obj.on !== undefined ? 'on' : 'true', e, 'inputs', k]), endLine: r?.[1] ?? 1,
          moduleId: w.id, modulePath: [w.id], category: 'utility', icon: 'Variable', pillLabel: 'input', kindLabel: 'Input',
          value: o.default !== undefined ? fmt(o.default) : undefined, valueFrom: o.default !== undefined ? 'default' : undefined,
          requiredHint: o.required === true && o.default === undefined ? `Required input: whoever starts the run must provide ${k}.` : undefined,
          friendly: `${e === 'workflow_call' ? 'Caller' : 'Run'} input${Array.isArray(o.options) ? ` · ${o.options.map(String).join(' / ')}` : ''}`,
          description: `${str(o.description) ? `${str(o.description)} ` : ''}A value chosen ${e === 'workflow_call' ? 'by the calling workflow' : 'when the run is started by hand'}, read as inputs.${k}.`,
        })
      }
    // workflow-level env
    const wEnv = asObj(w.obj.env)
    for (const [k, v] of Object.entries(wEnv)) {
      const r = w.valueLines(['env', k])
      const line = w.keyLine(['env', k])
      const secret = literalSecret(k, v)
      const pill = mk({
        id: `${w.path}#env.${k}`, kind: 'variable', type: 'env', name: k, file: w.path, line, endLine: r?.[1] ?? line,
        moduleId: w.id, modulePath: [w.id], category: 'utility', icon: 'Variable', pillLabel: 'env', kindLabel: 'Environment variable',
        value: fmt(v, k), secret: looksSecret(k), friendly: 'Workflow environment variable',
        description: 'Set for every step of every job in this workflow.',
      })
      if (secret) mask(pill, spread(r ?? [line, line]))
      if (secret) note(pill, 'This looks like a secret written into the workflow file: move it to a repository secret and use ${{ secrets.NAME }}.')
      for (const ref of collectRefs(v)) if (ref.kind === 'secret') addDep(pill, { target: secretPill(ref.name, w.path, line), via: 'value' })
      else if (ref.kind === 'var') addDep(pill, { target: varPill(ref.name, w.path, line), via: 'value' })
    }

    const jobKeys = new Set(w.jobs.map((j) => j.key))
    for (const j of w.jobs) readJob(w, j, jobKeys)
  }

  function readJob(w: GhaFile, j: GhaJob, jobKeys: Set<string>) {
    const o = j.obj
    const displayName = str(o.name)
    const env = o.environment
    const envRaw = str(env) ?? str(asObj(env).name)
    const envName = envRaw ? unwrap(envRaw) : undefined
    const matrix = o.strategy !== undefined ? expandMatrix(asObj(o.strategy).matrix) : undefined
    const combos = matrix?.combos
    const expand = !!combos && combos.length > 1 && combos.length <= MAX_EXPANDED
    const reusable = j.uses ? parseUses(j.uses) : undefined
    const runner = j.runsOn.join(', ') || (hasExpr(String(o['runs-on'] ?? '')) ? 'runner chosen at run time' : '')
    const selfHosted = j.runsOn.some((r) => /self-hosted/i.test(r))

    const what = reusable ? `calls ${reusable.local ? base(reusable.action) : reusable.action}` : runner || 'no runner'
    const n = mk({
      id: j.nodeId, kind: expand ? 'module' : 'resource', expanded: expand || undefined,
      type: reusable ? 'reusable workflow call' : runner || 'job',
      name: j.key, file: w.path, line: j.line, endLine: j.endLine, moduleId: w.id, modulePath: [w.id],
      category: 'compute', icon: reusable ? 'Workflow' : jobIcon(`${j.key} ${displayName ?? ''}`),
      kindLabel: expand ? 'Matrix job' : reusable ? 'Job (reusable workflow)' : 'Job',
      friendly: [displayName && displayName !== j.key ? displayName : '', what].filter(Boolean).join(' · ') + (envName ? ` → ${envName}` : ''),
      description: reusable
        ? `This job runs the reusable workflow ${j.uses}: its jobs run as part of this one, with the inputs (with:) and secrets passed here.`
        : `A job: its ${j.steps.length} step${j.steps.length === 1 ? '' : 's'} run in order on ${selfHosted ? 'your own self-hosted runner' : runner ? `a fresh ${runner} runner (a GitHub-hosted VM, wiped after the job)` : 'a runner'}. Jobs run in parallel unless needs: makes them wait.`,
    })
    if (!reusable && !j.runsOn.length && o['runs-on'] === undefined) errors.push({ file: w.path, line: j.line, message: `Job "${j.key}" has neither runs-on nor uses: GitHub rejects the workflow.` })

    // settings
    const masked: number[] = []
    for (const k of ['runs-on', 'environment', 'if', 'needs', 'timeout-minutes', 'continue-on-error', 'concurrency', 'permissions', 'outputs', 'env', 'strategy', 'container', 'defaults', 'uses', 'with', 'secrets'])
      if (o[k] !== undefined) n.attributes.push({ name: k, expr: fmt(o[k], k), line: w.keyLine(['jobs', j.key, k]) })
    for (const sect of ['env', 'with'])
      for (const [k, v] of Object.entries(asObj(o[sect]))) if (literalSecret(k, v)) masked.push(...spread(w.valueLines(['jobs', j.key, sect, k])))
    for (const [k, v] of Object.entries(asObj(asObj(o.container).env))) if (literalSecret(k, v)) masked.push(...spread(w.valueLines(['jobs', j.key, 'container', 'env', k])))
    if (masked.length) {
      mask(n, masked)
      note(n, 'A secret-looking value is written into the workflow file (hidden here): move it to a repository secret.')
    }

    // notes
    if (displayName && displayName !== j.key) note(n, `Shown on GitHub as "${displayName}".`)
    if (str(o.if)) note(n, `Only runs if ${unwrap(str(o.if)!)}.`)
    if (envName) note(n, `Deploys to the ${envName} environment: its protection rules (required reviewers, wait timer, allowed branches) apply before the job starts, and its secrets become available.${str(asObj(env).url) ? ` URL: ${str(asObj(env).url)}.` : ''}`)
    if (selfHosted) note(n, 'Runs on a self-hosted runner: a machine you manage, which keeps state between jobs unless it is ephemeral.')
    if (o['timeout-minutes'] !== undefined) note(n, `Cancelled after ${String(o['timeout-minutes'])} minutes (the default is 360).`)
    if (o.concurrency !== undefined) note(n, `Concurrency group ${str(o.concurrency) ?? str(asObj(o.concurrency).group) ?? '?'}: one at a time${asObj(o.concurrency)['cancel-in-progress'] === true ? ', newer runs cancel older ones' : ''}.`)
    if (o.permissions !== undefined) note(n, `Token permissions: ${permText(o.permissions)}.`)
    if (o['continue-on-error'] === true) note(n, 'continue-on-error: the run still succeeds if this job fails.')
    if (str(o.container) || str(asObj(o.container).image)) note(n, `Steps run inside the container ${str(o.container) ?? str(asObj(o.container).image)}.`)
    const outs = Object.keys(asObj(o.outputs))
    if (outs.length) note(n, `Outputs for later jobs: ${outs.join(', ')}.`)
    if (reusable) {
      note(n, `Calls ${j.uses} (${pinText(reusable)}).`)
      if (o.secrets === 'inherit') note(n, 'secrets: inherit — the called workflow gets every secret this workflow can read.')
    }

    // matrix
    if (matrix) {
      const s = asObj(o.strategy)
      if (!combos) {
        n.count = 'matrix'
        note(n, 'The matrix comes from an expression, so the number of copies is only known at run time.')
      } else if (combos.length === 0) note(n, 'Every matrix combination is excluded, so this job never runs.')
      else {
        if (combos.length > 1) n.count = String(combos.length)
        note(n, `Matrix: runs once per combination (${combos.length}): ${combos.slice(0, MAX_EXPANDED).map((c) => `(${comboText(c)})`).join(', ')}${combos.length > MAX_EXPANDED ? ` … and ${combos.length - MAX_EXPANDED} more` : ''}.`)
      }
      if (s['fail-fast'] === false) note(n, 'fail-fast: false — the other combinations keep running when one fails.')
      else if (combos && combos.length > 1) note(n, 'fail-fast (default): one failing combination cancels the others.')
      if (s['max-parallel'] !== undefined) note(n, `At most ${String(s['max-parallel'])} combinations run at the same time.`)
    }

    // steps
    stepBlocks(w.path, j.steps, n)
    linkLocalActions(n, w.path, j.steps)

    // needs
    for (const need of list(o.needs)) {
      if (!jobKeys.has(need)) {
        errors.push({ file: w.path, line: w.keyLine(['jobs', j.key, 'needs']), message: `Job "${j.key}" needs "${need}", which is not a job of this workflow.` })
        continue
      }
      addDep(n, { target: `${w.path}#job.${need}`, via: 'needs' })
    }

    // references in expressions anywhere in the job
    const refLine = w.keyLine(['jobs', j.key])
    const scan = (value: unknown, via: string) => {
      for (const r of collectRefs(value, via === 'if' ? 'if' : '')) {
        if (r.kind === 'secret') addDep(n, { target: secretPill(r.name, w.path, refLine), via })
        else if (r.kind === 'var') addDep(n, { target: varPill(r.name, w.path, refLine), via })
        else if (r.kind === 'input' && nodes.has(`${w.path}#input.${r.name}`)) addDep(n, { target: `${w.path}#input.${r.name}`, via })
        else if (r.kind === 'env' && nodes.has(`${w.path}#env.${r.name}`)) addDep(n, { target: `${w.path}#env.${r.name}`, via })
        else if (r.kind === 'output' && r.job && jobKeys.has(r.job)) addDep(n, { target: `${w.path}#job.${r.job}`, via: `outputs.${r.name}` })
      }
    }
    for (const [k, v] of Object.entries(o)) if (k !== 'steps' && k !== 'services') scan(v, k)
    for (const s of j.steps) scan(s.obj, stepVia(s))
    // `$NAME` in scripts reads workflow-level env too
    const wEnv = Object.keys(asObj(w.obj.env))
    for (const s of j.steps)
      for (const k of wEnv) if (s.run && new RegExp(`\\$\\{?${k}\\b`).test(s.run)) addDep(n, { target: `${w.path}#env.${k}`, via: stepVia(s) })

    // reusable workflow call
    if (reusable && j.uses) {
      const local = reusable.local ? findWorkflow(w.path, j.uses) : undefined
      if (local && local !== w) {
        addDep(n, { target: local.id, via: 'uses' })
        callers.set(local.id, [...(callers.get(local.id) ?? []), n])
      } else {
        if (reusable.local) unresolved.push({ from: n.id, ref: `workflow ${j.uses} (not in the upload)` })
        addDep(n, { target: externalWorkflow(j.uses, w.path, j.usesLine ?? j.line, reusable.local), via: 'uses' })
      }
    }

    // services
    for (const [name, raw] of Object.entries(asObj(o.services))) {
      const so = typeof raw === 'string' ? { image: raw } : asObj(raw)
      const image = str(so.image) ?? '?'
      const hit = SERVICE_KINDS.find(([re]) => re.test(`${image} ${name}`.toLowerCase()))
      const r = w.valueLines(['jobs', j.key, 'services', name])
      const line = w.keyLine(['jobs', j.key, 'services', name])
      const svc = mk({
        id: `${j.nodeId}.service.${name}`, kind: 'resource', type: image, name, file: w.path, line, endLine: r?.[1] ?? line,
        moduleId: w.id, modulePath: [w.id], creatable: false,
        category: hit?.[1] ?? 'container', icon: hit?.[2] === 'Search' ? 'Search' : (hit?.[2] ?? 'Container'), kindLabel: 'Service container',
        friendly: `${hit?.[3] ?? 'Service'} · ${image}`,
        description: `A Docker container that GitHub starts next to job ${j.key} for the whole job (for example a test database) and removes afterwards. Steps reach it on localhost at the mapped ports (or as host "${name}" when the job itself runs in a container).`,
      })
      for (const k of ['image', 'ports', 'env', 'options', 'credentials']) if (so[k] !== undefined) svc.attributes.push({ name: k, expr: fmt(so[k], k), line: w.keyLine(['jobs', j.key, 'services', name, k]) })
      const sm: number[] = []
      for (const [k, v] of Object.entries(asObj(so.env))) if (literalSecret(k, v)) sm.push(...spread(w.valueLines(['jobs', j.key, 'services', name, 'env', k])))
      if (sm.length) {
        mask(svc, sm)
        note(svc, 'A secret-looking value is written into the workflow file (hidden here). For a throwaway test database that is usually fine; anything real belongs in a secret.')
      }
      for (const ref of collectRefs(so)) if (ref.kind === 'secret') addDep(svc, { target: secretPill(ref.name, w.path, line), via: 'env' })
      addDep(n, { target: svc.id, via: 'services' })
    }

    // matrix instances (the job node is their box)
    if (expand && combos) {
      combos.forEach((c, i) => {
        const inst = mk({
          id: `${j.nodeId}[${i}]`, kind: 'resource', type: runner || 'job', name: `${j.key} (${comboText(c)})`,
          file: w.path, line: j.line, endLine: j.endLine, implicit: true, moduleId: n.id, modulePath: [w.id, n.id],
          category: 'compute', icon: n.icon, kindLabel: 'Matrix run',
          friendly: Object.entries(c).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`).join(' · '),
          description: `One combination of the ${j.key} matrix: the same steps, with matrix.${Object.keys(c).join(' / matrix.')} set as shown. All combinations start together (unless max-parallel limits them), each on its own runner.`,
        })
        inst.blocks = n.blocks
        inst.maskLines = n.maskLines
      })
    }
  }

  // ---- a reusable workflow called by exactly one job (and nothing else) runs inside that job:
  // its jobs start once the caller's own needs are done
  for (const [wfId, cs] of callers) {
    const wf = parsed.find((p) => p.id === wfId)
    if (!wf || cs.length !== 1) continue
    const events = Object.keys(wf.on)
    if (events.length !== 1 || events[0] !== 'workflow_call') continue
    const box = nodes.get(wfId)
    if (!box) continue
    const callerNeeds = cs[0].deps.filter((d) => d.via === 'needs').map((d) => d.target)
    box.applyAfter = [...box.deps.map((d) => d.target), ...callerNeeds]
    note(box, `Called by job ${cs[0].name} in ${base(cs[0].file)}: its jobs run as part of that job.`)
  }

  // the workflow box / action node shows the whole file: hide every masked line of it there too
  for (const f of parsed) {
    const owner = nodes.get(f.id)
    if (!owner) continue
    const lines = [...nodes.values()].filter((x) => x.file === f.path && x !== owner).flatMap((x) => x.maskLines ?? [])
    if (lines.length) mask(owner, lines)
  }

  return { nodes: [...nodes.values()], errors, unresolved }
}
