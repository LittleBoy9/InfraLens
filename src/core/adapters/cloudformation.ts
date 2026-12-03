/**
 * AWS CloudFormation (and SAM) templates, YAML or JSON.
 *
 * Ids: `cfn.<LogicalId>` for resources, `cfn.param.<Name>`, `cfn.mapping.<Name>`,
 * `cfn.condition.<Name>`, `cfn.output.<Name>`. With several root templates every
 * id is prefixed by its file: `infra/app.yaml#cfn.Vpc`. A nested stack whose
 * template is in the upload (`AWS::CloudFormation::Stack` TemplateURL, SAM
 * `AWS::Serverless::Application` Location) is an expanded box like a local
 * Terraform module; its contents use the stack's id as prefix
 * (`cfn.NetworkStack.Vpc`, `cfn.NetworkStack.param.VpcCidr`).
 *
 * Edges ("source = dependency, target = dependent"): `Ref`, `Fn::GetAtt`,
 * `Fn::Sub` `${X}` / `${X.Attr}`, `Fn::FindInMap` (mapping), `Fn::If` /
 * `Condition` (condition), `DependsOn` (explicit, dashed), the parameters a
 * parent passes to a nested stack, `Fn::GetAtt Stack.Outputs.X` (the child's
 * output) and `Fn::ImportValue` matched against `Export.Name` of the other
 * uploaded templates. Expressions are never evaluated.
 *
 * YAML short forms (`!Ref`, `!GetAtt`, `!Sub` …) are custom tags that resolve to
 * the long form (`{ Ref: … }`, `{ 'Fn::GetAtt': [...] }`), so everything after
 * parsing only deals with the JSON shape.
 */
import { isMap, isScalar, isSeq, LineCounter, parseDocument, type Pair, type ScalarTag, type CollectionTag } from 'yaml'
import type { AdapterResult, Dep, InfraNode, SourceFile, Verbs } from '../model/build'
import { cfnTypeInfo } from '../model/catalog'
import type { HclAttribute } from '../parser/hcl'
import { isSecretLiteral, isSecretName } from '../checks/secrets'

type Obj = Record<string, unknown>
type Path = (string | number)[]

const asObj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {})
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const MASK = '••••'
const SAM_TRANSFORM = 'AWS::Serverless-2016-10-31'

// ---------------------------------------------------------------- detection

/**
 * A CloudFormation / SAM template: `AWSTemplateFormatVersion`, a SAM `Transform`, or a
 * top-level `Resources` map with `Type: AWS::… | Alexa::… | Custom::…` entries. YAML keys
 * must be at column 0 (Serverless Framework's nested `resources: Resources:` is not a template).
 */
export function looksLikeCloudFormation(content: string): boolean {
  if (/^\s*[{[]/.test(content)) {
    if (/"AWSTemplateFormatVersion"\s*:/.test(content)) return true
    return /"Resources"\s*:\s*\{/.test(content) && /"Type"\s*:\s*"(AWS|Alexa|Custom)::[\w:]+"/.test(content)
  }
  if (/^AWSTemplateFormatVersion\s*:/m.test(content)) return true
  if (/^Transform\s*:[^\n]*AWS::Serverless-/m.test(content) || /^Transform\s*:\s*\r?\n\s+-\s*['"]?AWS::Serverless-/m.test(content)) return true
  return /^Resources\s*:/m.test(content) && /^[ \t]+Type\s*:\s*['"]?(AWS|Alexa|Custom)::\w/m.test(content)
}

// ---------------------------------------------------------------- parsing (short-form tags)

/** short form tag name → long form key */
export const CFN_FUNCTIONS: Record<string, string> = {
  Ref: 'Ref',
  Condition: 'Condition',
  GetAtt: 'Fn::GetAtt',
  Sub: 'Fn::Sub',
  Join: 'Fn::Join',
  Select: 'Fn::Select',
  Split: 'Fn::Split',
  If: 'Fn::If',
  Equals: 'Fn::Equals',
  And: 'Fn::And',
  Or: 'Fn::Or',
  Not: 'Fn::Not',
  FindInMap: 'Fn::FindInMap',
  ImportValue: 'Fn::ImportValue',
  GetAZs: 'Fn::GetAZs',
  Base64: 'Fn::Base64',
  Cidr: 'Fn::Cidr',
  Transform: 'Fn::Transform',
  Length: 'Fn::Length',
  ToJsonString: 'Fn::ToJsonString',
}

/** `A.B.C` → ['A', 'B.C'] (attribute names may contain dots: Endpoint.Address) */
const splitGetAtt = (s: string) => {
  const i = s.indexOf('.')
  return i < 0 ? [s] : [s.slice(0, i), s.slice(i + 1)]
}

const CFN_TAGS: (ScalarTag | CollectionTag)[] = Object.entries(CFN_FUNCTIONS).flatMap(([short, long]): (ScalarTag | CollectionTag)[] => [
  { tag: `!${short}`, identify: () => false, resolve: (s: string) => ({ [long]: short === 'GetAtt' ? splitGetAtt(s) : s }) },
  { tag: `!${short}`, collection: 'seq', identify: () => false, resolve: (seq) => ({ [long]: seq.toJSON() }) },
  { tag: `!${short}`, collection: 'map', identify: () => false, resolve: (map) => ({ [long]: map.toJSON() }) },
])

export interface ParsedTemplate {
  file: string
  js: Obj
  /** the document's root node (a map) */
  ast: unknown
  lc: LineCounter
  errors: { line: number; message: string }[]
}

/** parse a template (YAML or JSON — JSON is YAML) with line numbers; never throws */
export function parseTemplate(f: SourceFile): ParsedTemplate {
  const lc = new LineCounter()
  const out: ParsedTemplate = { file: f.path, js: {}, ast: undefined, lc, errors: [] }
  try {
    const doc = parseDocument(f.content, { lineCounter: lc, customTags: CFN_TAGS, uniqueKeys: false })
    for (const e of doc.errors) out.errors.push({ line: lc.linePos(e.pos[0]).line, message: e.message.split('\n')[0] })
    if (doc.errors.length) return out
    const js = doc.toJS({ maxAliasCount: 1000 })
    if (!isObj(js)) {
      out.errors.push({ line: 1, message: 'Not a CloudFormation template (expected a map with Resources).' })
      return out
    }
    out.js = js
    out.ast = doc.contents
  } catch (e) {
    out.errors.push({ line: 1, message: (e as Error).message })
  }
  return out
}

type Range = [number, number, number]
const rangeOf = (n: unknown): Range | undefined => (n as { range?: Range } | undefined)?.range

/** line helpers on a parsed template */
export function lines(t: ParsedTemplate) {
  const lineOf = (offset: number) => t.lc.linePos(offset).line
  const endLineOf = (offset: number) => {
    const p = t.lc.linePos(offset)
    return p.col === 1 ? p.line - 1 : p.line
  }
  const pairAt = (path: Path): Pair | undefined => {
    let cur: unknown = t.ast
    let pair: Pair | undefined
    for (const seg of path) {
      if (isMap(cur)) {
        pair = (cur.items as Pair[]).find((p) => isScalar(p.key) && String(p.key.value) === String(seg))
        cur = pair?.value
      } else if (isSeq(cur) && typeof seg === 'number') {
        const item = cur.items[seg]
        pair = undefined
        cur = item
        if (!item) return undefined
      } else return undefined
      if (cur === undefined && !pair) return undefined
    }
    return pair
  }
  const nodeAt = (path: Path): unknown => {
    let cur: unknown = t.ast
    for (const seg of path) {
      if (isMap(cur)) cur = (cur.items as Pair[]).find((p) => isScalar(p.key) && String(p.key.value) === String(seg))?.value
      else if (isSeq(cur) && typeof seg === 'number') cur = cur.items[seg]
      else return undefined
    }
    return cur
  }
  /** line of the key at path (or of the list item), falling back to `fallback` */
  const keyLine = (path: Path, fallback = 1): number => {
    const p = pairAt(path)
    const r = rangeOf(p?.key) ?? rangeOf(nodeAt(path))
    return r ? lineOf(r[0]) : fallback
  }
  /** [first, last] line of `key: value` at path */
  const span = (path: Path, fallback = 1): [number, number] => {
    const p = pairAt(path)
    const k = rangeOf(p?.key)
    const v = rangeOf(p?.value) ?? rangeOf(nodeAt(path))
    const start = k ? lineOf(k[0]) : v ? lineOf(v[0]) : fallback
    const end = v ? Math.max(start, endLineOf(v[1])) : start
    return [start, end]
  }
  return { lineOf, endLineOf, keyLine, span, nodeAt }
}

// ---------------------------------------------------------------- display

const INTRINSIC = /^(Ref|Condition|Fn::[A-Za-z]+)$/

/** compact, short-form rendering of a value for the details panel */
export function showValue(v: unknown, max = 300): string {
  const s = show(v)
  return s.length > max ? s.slice(0, max) + '…' : s
}
function show(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'string') return JSON.stringify(v)
  if (typeof v !== 'object') return String(v)
  if (Array.isArray(v)) return `[${v.map(show).join(', ')}]`
  const keys = Object.keys(v)
  const o = v as Obj
  if (keys.length === 1 && INTRINSIC.test(keys[0])) {
    const k = keys[0]
    const a = o[k]
    if ((k === 'Ref' || k === 'Condition') && typeof a === 'string') return `!${k} ${a}`
    if (k === 'Fn::GetAtt' && Array.isArray(a) && a.every((x) => typeof x === 'string')) return `!GetAtt ${a.join('.')}`
    return `!${k.replace(/^Fn::/, '')} ${show(a)}`
  }
  return `{ ${keys.map((k) => `${k}: ${show(o[k])}`).join(', ')} }`
}

/** replace secret-looking literal values (MasterUserPassword: hunter2, { Name: DB_PASSWORD, Value: x }) */
function redact(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redact)
  if (!isObj(v)) return v
  if (typeof v.Name === 'string' && isSecretName(v.Name) && typeof v.Value === 'string' && isSecretLiteral(v.Value)) return { ...v, Value: MASK }
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === 'string' && isSecretName(k) && isSecretLiteral(x) ? MASK : redact(x)]))
}

/** source lines holding those secret literals */
function secretLines(node: unknown, t: ReturnType<typeof lines>, out: Set<number>) {
  const add = (n: unknown) => {
    const r = rangeOf(n)
    if (r) for (let l = t.lineOf(r[0]); l <= Math.max(t.lineOf(r[0]), t.endLineOf(r[1])); l++) out.add(l)
  }
  if (isSeq(node)) for (const it of node.items) secretLines(it, t, out)
  if (!isMap(node)) return
  const pairs = node.items as Pair[]
  const val = (k: string) => pairs.find((p) => isScalar(p.key) && p.key.value === k)?.value
  const nm = val('Name')
  const vl = val('Value')
  if (isScalar(nm) && typeof nm.value === 'string' && isSecretName(nm.value) && isScalar(vl) && typeof vl.value === 'string' && isSecretLiteral(vl.value)) add(vl)
  for (const p of pairs) {
    if (isScalar(p.key) && typeof p.key.value === 'string' && isScalar(p.value) && typeof p.value.value === 'string' && isSecretName(p.key.value) && isSecretLiteral(p.value.value)) add(p.value)
    else secretLines(p.value, t, out)
  }
}

// ---------------------------------------------------------------- paths

const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1)
function joinPath(dir: string, rel: string): string {
  const out: string[] = dir ? dir.split('/') : []
  for (const seg of rel.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return out.join('/')
}

/** a TemplateURL / Location that names an uploaded template (relative path, file://, or a URL whose file name is unique) */
function localTemplate(from: string, url: unknown, paths: string[]): string | undefined {
  if (typeof url !== 'string' || !url) return undefined
  const clean = url.replace(/^file:\/\//, '').replace(/[?#].*$/, '')
  if (!/^[a-z][\w+.-]*:\/\//i.test(clean)) {
    const p = joinPath(dirOf(from.replace(/\\/g, '/')), clean)
    if (paths.includes(p)) return p
  }
  const same = paths.filter((p) => baseOf(p) === baseOf(clean) && p !== from)
  return same.length === 1 ? same[0] : undefined
}

// ---------------------------------------------------------------- adapter

interface Ctx {
  tpl: ParsedTemplate
  ln: ReturnType<typeof lines>
  prefix: string
  modulePath: string[]
  moduleId?: string
  params: Set<string>
  resources: Map<string, string>
  conditions: Set<string>
  mappings: Set<string>
  /** expanded nested stacks: logical id → child ctx */
  stacks: Map<string, Ctx>
  sam: boolean
}

interface Job {
  node: InfraNode
  value: unknown
  via: string
  ctx: Ctx
  explicit?: boolean
}

const PSEUDO = /^AWS::/

export function cloudformationAdapter(files: SourceFile[]): AdapterResult {
  const errors: AdapterResult['errors'] = []
  const unresolved: AdapterResult['unresolved'] = []
  const nodes = new Map<string, InfraNode>()
  const jobs: Job[] = []
  const imports: { node: InfraNode; value: unknown; ctx: Ctx }[] = []
  const exportsList: { node: InfraNode; value: unknown; ctx: Ctx }[] = []
  let anySam = false

  // ---- 1. parse every template
  const parsed = new Map<string, ParsedTemplate>()
  for (const f of files) {
    const t = parseTemplate(f)
    for (const e of t.errors) errors.push({ file: f.path, line: e.line, message: e.message })
    if (!t.errors.length) parsed.set(f.path, t)
  }
  const paths = [...parsed.keys()]

  // ---- 2. nested stacks: templates another template points at are not roots
  const nestedRef = (t: ParsedTemplate, r: Obj): string | undefined => {
    const props = asObj(r.Properties)
    if (r.Type === 'AWS::CloudFormation::Stack') return localTemplate(t.file, props.TemplateURL, paths)
    if (r.Type === 'AWS::Serverless::Application') return localTemplate(t.file, props.Location, paths)
    return undefined
  }
  const children = new Map<string, string[]>()
  for (const t of parsed.values())
    for (const r of Object.values(asObj(t.js.Resources))) {
      const c = isObj(r) ? nestedRef(t, r) : undefined
      if (c && c !== t.file) (children.get(t.file) ?? children.set(t.file, []).get(t.file)!).push(c)
    }
  const isChild = new Set([...children.values()].flat())
  const roots = paths.filter((p) => !isChild.has(p))
  // a cycle without an entry point: whatever is unreachable becomes a root too
  const reach = new Set<string>()
  const visit = (p: string) => {
    if (reach.has(p)) return
    reach.add(p)
    for (const c of children.get(p) ?? []) visit(c)
  }
  roots.forEach(visit)
  for (const p of paths)
    if (!reach.has(p)) {
      roots.push(p)
      visit(p)
    }

  const multi = roots.length > 1

  // ---- 3. nodes
  const mk = (ctx: Ctx, n: Partial<InfraNode> & Pick<InfraNode, 'id' | 'kind' | 'type' | 'name' | 'line' | 'endLine'>): InfraNode => {
    const node: InfraNode = {
      format: 'cloudformation',
      modulePath: ctx.modulePath,
      moduleId: ctx.moduleId,
      file: ctx.tpl.file,
      attributes: [],
      blocks: [],
      deps: [],
      category: 'utility',
      friendly: '',
      description: '',
      icon: 'Box',
      provider: 'aws',
      ...n,
    }
    nodes.set(node.id, node)
    return node
  }
  const attr = (n: InfraNode, name: string, value: unknown, line: number) =>
    n.attributes.push({ name, expr: showValue(typeof value === 'string' && isSecretName(name) && isSecretLiteral(value) ? MASK : redact(value)), line } satisfies HclAttribute)

  const build = (t: ParsedTemplate, prefix: string, modulePath: string[], moduleId: string | undefined, stack: string[]): Ctx => {
    const js = t.js
    const ln = lines(t)
    const transforms = (Array.isArray(js.Transform) ? js.Transform : [js.Transform]).filter((x): x is string => typeof x === 'string')
    const sam = transforms.includes(SAM_TRANSFORM)
    if (sam) anySam = true
    const resources = new Map<string, string>()
    for (const [id, r] of Object.entries(asObj(js.Resources))) if (isObj(r) && typeof r.Type === 'string') resources.set(id, r.Type)
    const ctx: Ctx = {
      tpl: t,
      ln,
      prefix,
      modulePath,
      moduleId,
      params: new Set(Object.keys(asObj(js.Parameters))),
      resources,
      conditions: new Set(Object.keys(asObj(js.Conditions))),
      mappings: new Set(Object.keys(asObj(js.Mappings))),
      stacks: new Map(),
      sam,
    }

    // Parameters → variables
    for (const [name, p] of Object.entries(asObj(js.Parameters))) {
      const def = asObj(p)
      const [line, endLine] = ln.span(['Parameters', name])
      const noEcho = def.NoEcho === true || def.NoEcho === 'true'
      const hasDefault = 'Default' in def
      const n = mk(ctx, {
        id: `${prefix}param.${name}`,
        kind: 'variable',
        type: typeof def.Type === 'string' ? def.Type : 'String',
        name,
        line,
        endLine,
        category: 'utility',
        friendly: `Parameter${typeof def.Type === 'string' ? ` (${def.Type})` : ''}`,
        description:
          (typeof def.Description === 'string' ? def.Description + ' ' : '') +
          'A stack parameter: its value is chosen when the stack is deployed (aws cloudformation deploy --parameter-overrides Name=value), otherwise its Default is used.',
        icon: 'Variable',
        pillLabel: 'param',
        kindLabel: 'Parameter',
        value: hasDefault ? (noEcho ? MASK : showValue(def.Default)) : undefined,
        valueFrom: hasDefault ? 'Default' : undefined,
        secret: noEcho || undefined,
        requiredHint: hasDefault ? undefined : 'No Default: a value must be passed when the stack is deployed.',
        maskLines: noEcho && hasDefault ? [ln.keyLine(['Parameters', name, 'Default'], line)] : undefined,
      })
      for (const [k, v] of Object.entries(def)) attr(n, k, noEcho && k === 'Default' ? MASK : v, ln.keyLine(['Parameters', name, k], line))
      if (noEcho) n.notes = ['NoEcho: CloudFormation never shows this value in the console or API output.']
    }

    // Mappings and Conditions → helper values (Detailed view)
    for (const [name, m] of Object.entries(asObj(js.Mappings))) {
      const [line, endLine] = ln.span(['Mappings', name])
      const n = mk(ctx, {
        id: `${prefix}mapping.${name}`,
        kind: 'local',
        type: 'Mapping',
        name,
        line,
        endLine,
        friendly: 'Mapping',
        description: 'A lookup table in the template. Fn::FindInMap reads a value from it, usually keyed by region or environment.',
        icon: 'Braces',
        pillLabel: 'mapping',
        kindLabel: 'Mapping',
      })
      for (const [k, v] of Object.entries(asObj(m))) attr(n, k, v, ln.keyLine(['Mappings', name, k], line))
    }
    for (const [name, c] of Object.entries(asObj(js.Conditions))) {
      const [line, endLine] = ln.span(['Conditions', name])
      const n = mk(ctx, {
        id: `${prefix}condition.${name}`,
        kind: 'local',
        type: 'Condition',
        name,
        line,
        endLine,
        friendly: 'Condition',
        description: 'A true/false value computed at deploy time from parameters. Resources and outputs with this Condition are only created when it is true; Fn::If picks a value with it.',
        icon: 'Waypoints',
        pillLabel: 'condition',
        kindLabel: 'Condition',
      })
      attr(n, 'expression', c, line)
      jobs.push({ node: n, value: c, via: 'condition', ctx })
    }

    // Resources
    for (const [logicalId, raw] of Object.entries(asObj(js.Resources))) {
      const [line, endLine] = ln.span(['Resources', logicalId])
      if (logicalId.startsWith('Fn::ForEach')) {
        errors.push({ file: t.file, line, message: `${logicalId}: Fn::ForEach loops (AWS::LanguageExtensions) are not expanded; the resources it generates are not shown.` })
        continue
      }
      if (!isObj(raw) || typeof raw.Type !== 'string') {
        errors.push({ file: t.file, line, message: `Resource ${logicalId} has no Type: skipped.` })
        continue
      }
      const type = raw.Type
      const info = cfnTypeInfo(type)
      const props = asObj(raw.Properties)
      const id = `${prefix}${logicalId}`
      const childPath = nestedRef(t, raw)
      const expand = !!childPath && !stack.includes(childPath) && stack.length < 6 && parsed.has(childPath)
      const notes: string[] = []
      const n = mk(ctx, {
        id,
        kind: expand ? 'module' : 'resource',
        type,
        name: logicalId,
        line,
        endLine,
        category: info.category,
        friendly: info.friendly,
        description: info.description,
        icon: info.icon,
        provider: info.provider,
        containerRank: info.rank,
        glue: info.glue || undefined,
      })
      // settings: Properties, then the resource attributes CloudFormation itself reads
      for (const [k, v] of Object.entries(props)) attr(n, k, v, ln.keyLine(['Resources', logicalId, 'Properties', k], line))
      for (const k of ['Condition', 'DependsOn', 'DeletionPolicy', 'UpdateReplacePolicy', 'CreationPolicy', 'UpdatePolicy'])
        if (k in raw) attr(n, k, raw[k], ln.keyLine(['Resources', logicalId, k], line))
      const mask = new Set<number>()
      secretLines(ln.nodeAt(['Resources', logicalId, 'Properties']), ln, mask)
      if (mask.size) n.maskLines = [...mask].sort((a, b) => a - b)

      if (typeof raw.Condition === 'string') {
        notes.push(`Only created when the condition ${raw.Condition} is true.`)
        jobs.push({ node: n, value: { Condition: raw.Condition }, via: 'Condition', ctx })
      }
      if (raw.DeletionPolicy === 'Retain' || raw.DeletionPolicy === 'RetainExceptOnCreate') notes.push('DeletionPolicy Retain: kept (not deleted) when the stack is deleted.')
      if (raw.DeletionPolicy === 'Snapshot') notes.push('DeletionPolicy Snapshot: a final snapshot is taken before it is deleted.')
      for (const d of Array.isArray(raw.DependsOn) ? raw.DependsOn : [raw.DependsOn])
        if (typeof d === 'string') jobs.push({ node: n, value: { Ref: d }, via: 'DependsOn', ctx, explicit: true })

      if (expand) {
        const child = build(parsed.get(childPath!)!, `${id}.`, [...modulePath, id], id, [...stack, childPath!])
        ctx.stacks.set(logicalId, child)
        n.expanded = true
        n.source = childPath
        n.kindLabel = 'Nested stack'
        n.friendly = 'Nested stack'
        n.description = `Deploys ${childPath} as a child stack. Everything inside the box is created by it; the parent reads its outputs with Fn::GetAtt ${logicalId}.Outputs.Name.`
        // parameters passed to the child feed its parameter nodes
        for (const [k, v] of Object.entries(asObj(props.Parameters))) {
          const p = nodes.get(`${child.prefix}param.${k}`)
          if (!p) {
            errors.push({ file: t.file, line: ln.keyLine(['Resources', logicalId, 'Properties', 'Parameters', k], line), message: `${logicalId} passes parameter ${k}, but ${childPath} has no such parameter.` })
            continue
          }
          const secret = p.secret
          p.value = secret ? MASK : showValue(v)
          p.valueFrom = `${logicalId} › Parameters`
          p.requiredHint = undefined
          jobs.push({ node: p, value: v, via: `${logicalId}.Parameters`, ctx })
        }
        for (const [k, v] of Object.entries(props)) if (k !== 'Parameters') jobs.push({ node: n, value: v, via: k, ctx })
      } else {
        if (childPath === undefined && (type === 'AWS::CloudFormation::Stack' || type === 'AWS::Serverless::Application')) {
          const url = type === 'AWS::CloudFormation::Stack' ? props.TemplateURL : props.Location
          if (typeof url === 'string') notes.push(`Its template (${url}) is not in the upload, so the child stack is shown as one block.`)
        } else if (childPath && !expand) notes.push(`${childPath} is nested too deeply or in a loop: shown as one block.`)
        queueResource(n, logicalId, type, props, ctx)
      }
      if (notes.length) n.notes = notes
    }

    // Outputs
    for (const [name, o] of Object.entries(asObj(js.Outputs))) {
      const out = asObj(o)
      const [line, endLine] = ln.span(['Outputs', name])
      const exp = asObj(out.Export).Name
      const n = mk(ctx, {
        id: `${prefix}output.${name}`,
        kind: 'output',
        type: 'Output',
        name,
        line,
        endLine,
        friendly: 'Stack output',
        description:
          (typeof out.Description === 'string' ? out.Description + ' ' : '') +
          'A value the stack reports after deploying (aws cloudformation describe-stacks). ' +
          (exp !== undefined ? 'It is also exported, so other stacks in the account and region can read it with Fn::ImportValue.' : 'Not exported: only a parent stack (Fn::GetAtt Stack.Outputs.Name) or a person reads it.'),
        icon: 'LogOut',
        kindLabel: 'Output',
      })
      for (const [k, v] of Object.entries(out)) attr(n, k, k === 'Export' ? asObj(v).Name : v, ln.keyLine(['Outputs', name, k], line))
      if (exp !== undefined) {
        n.notes = [`Exported as ${showValue(exp)}.`]
        exportsList.push({ node: n, value: exp, ctx })
      }
      jobs.push({ node: n, value: out.Value, via: 'Value', ctx })
      if (exp !== undefined) jobs.push({ node: n, value: exp, via: 'Export', ctx })
      if (typeof out.Condition === 'string') jobs.push({ node: n, value: { Condition: out.Condition }, via: 'Condition', ctx })
    }
    return ctx
  }

  /** queue a resource's references; SAM functions get their API events wired the other way round */
  const queueResource = (n: InfraNode, logicalId: string, type: string, props: Obj, ctx: Ctx) => {
    for (const [k, v] of Object.entries(props)) {
      if (k === 'Events' && type === 'AWS::Serverless::Function' && isObj(v)) continue
      jobs.push({ node: n, value: v, via: k, ctx })
    }
    if (type !== 'AWS::Serverless::Function') return
    for (const [ename, ev] of Object.entries(asObj(props.Events))) {
      const e = asObj(ev)
      const ep = asObj(e.Properties)
      const via = `Events.${ename}`
      const line = ctx.ln.keyLine(['Resources', logicalId, 'Properties', 'Events', ename], n.line)
      const route = [ep.Method, ep.Path].filter((x) => typeof x === 'string').join(' ')
      if (e.Type === 'Api' || e.Type === 'HttpApi') {
        const key = e.Type === 'Api' ? 'RestApiId' : 'ApiId'
        const rest = Object.fromEntries(Object.entries(ep).filter(([k]) => k !== key))
        jobs.push({ node: n, value: rest, via, ctx })
        // the API calls the function: the API depends on it (traffic flows against the arrow)
        let apiId: string | undefined
        if (key in ep) {
          const r = ep[key]
          const target = isObj(r) ? (typeof r.Ref === 'string' ? r.Ref : Array.isArray(r['Fn::GetAtt']) ? r['Fn::GetAtt'][0] : undefined) : undefined
          if (typeof target === 'string' && ctx.resources.has(target)) apiId = `${ctx.prefix}${target}`
          else jobs.push({ node: n, value: r, via, ctx })
        } else {
          const implicitName = e.Type === 'Api' ? 'ServerlessRestApi' : 'ServerlessHttpApi'
          apiId = `${ctx.prefix}${implicitName}`
          if (!nodes.has(apiId) && !ctx.resources.has(implicitName)) {
            const apiType = e.Type === 'Api' ? 'AWS::Serverless::Api' : 'AWS::Serverless::HttpApi'
            const info = cfnTypeInfo(apiType)
            mk(ctx, {
              id: apiId,
              kind: 'resource',
              type: apiType,
              name: implicitName,
              line,
              endLine: line,
              category: info.category,
              friendly: info.friendly,
              description: `${info.description} This one is not written in the template: SAM creates it for the ${e.Type} events of functions that name no ${key}.`,
              icon: info.icon,
              implicit: true,
              notes: ['Implicit: created by the SAM transform, not written in the template.'],
            })
          }
        }
        const api = apiId ? nodes.get(apiId) : undefined
        const apiVia = route || via
        if (api && !api.deps.some((d) => d.target === n.id && d.via === apiVia)) api.deps.push({ target: n.id, via: apiVia, explicit: false })
      } else jobs.push({ node: n, value: e, via, ctx })
    }
  }

  for (const p of roots) build(parsed.get(p)!, multi ? `${p}#cfn.` : 'cfn.', [], undefined, [p])

  // ---- 4. references
  const addDep = (n: InfraNode, d: Dep) => {
    if (d.target === n.id || n.deps.some((x) => x.target === d.target && x.via === d.via)) return
    n.deps.push(d)
  }
  /** SAM generates resources from a function / API: `FnRole`, `FnVersion`, `ServerlessRestApiProdStage` … */
  const samAlias = (ctx: Ctx, name: string): string | undefined => {
    if (!ctx.sam) return undefined
    for (const [rid, rtype] of ctx.resources) {
      if (!name.startsWith(rid) || name === rid) continue
      const rest = name.slice(rid.length)
      if (rtype === 'AWS::Serverless::Function' && /^(Role|Version\w*|Alias\w+|Policy|\w*Permission\w*)$/.test(rest)) return `${ctx.prefix}${rid}`
      if (/^AWS::Serverless::(Http)?Api$/.test(rtype) && /^(Deployment\w*|\w*Stage)$/.test(rest)) return `${ctx.prefix}${rid}`
    }
    const m = /^(ServerlessRestApi|ServerlessHttpApi)(Deployment\w*|\w*Stage)?$/.exec(name)
    if (m && nodes.has(`${ctx.prefix}${m[1]}`)) return `${ctx.prefix}${m[1]}`
    return undefined
  }
  const refTarget = (ctx: Ctx, name: string): string | undefined => {
    if (ctx.params.has(name)) return `${ctx.prefix}param.${name}`
    if (ctx.resources.has(name)) return `${ctx.prefix}${name}`
    return samAlias(ctx, name)
  }

  const scan = (job: Job, v: unknown, locals?: Set<string>) => {
    const { node, ctx, via } = job
    const dep = (target: string | undefined, what: string, attr?: string) => {
      if (target && nodes.has(target)) addDep(node, { target, via, attr, explicit: !!job.explicit })
      else unresolved.push({ from: node.id, ref: `${what} (not defined in ${ctx.tpl.file})` })
    }
    const ref = (name: string) => {
      if (PSEUDO.test(name) || locals?.has(name)) return
      dep(refTarget(ctx, name), job.explicit ? `DependsOn ${name}` : `Ref ${name}`)
    }
    const getAtt = (res: string, att: unknown) => {
      const a = typeof att === 'string' ? att : undefined
      const child = ctx.stacks.get(res)
      if (child && a?.startsWith('Outputs.')) {
        const out = `${child.prefix}output.${a.slice('Outputs.'.length)}`
        if (nodes.has(out)) return addDep(node, { target: out, via, attr: a, explicit: false })
      }
      dep(refTarget(ctx, res), `Fn::GetAtt ${res}${a ? `.${a}` : ''}`, a)
      if (typeof att !== 'string') scan(job, att, locals)
    }
    const sub = (s: string, vars: Set<string>) => {
      for (const m of s.matchAll(/\$\{([^}]*)\}/g)) {
        const inner = m[1].trim()
        if (!inner || inner.startsWith('!') || vars.has(inner) || PSEUDO.test(inner)) continue
        const dot = inner.indexOf('.')
        if (dot > 0) getAtt(inner.slice(0, dot), inner.slice(dot + 1))
        else ref(inner)
      }
    }
    if (Array.isArray(v)) {
      for (const x of v) scan(job, x, locals)
      return
    }
    if (!isObj(v)) return
    const keys = Object.keys(v)
    if (keys.length === 1) {
      const k = keys[0]
      const a = v[k]
      if (k === 'Ref' && typeof a === 'string') return ref(a)
      if (k === 'Condition' && typeof a === 'string') return dep(ctx.conditions.has(a) ? `${ctx.prefix}condition.${a}` : undefined, `Condition ${a}`)
      if (k === 'Fn::GetAtt') {
        const parts = Array.isArray(a) ? a : typeof a === 'string' ? splitGetAtt(a) : []
        if (typeof parts[0] === 'string') return getAtt(parts[0], parts.length > 2 ? parts.slice(1).join('.') : parts[1])
      }
      if (k === 'Fn::Sub') {
        if (typeof a === 'string') return sub(a, locals ?? new Set())
        if (Array.isArray(a) && typeof a[0] === 'string') {
          const vars = new Set([...(locals ?? []), ...Object.keys(asObj(a[1]))])
          sub(a[0], vars)
          return scan(job, a[1], locals)
        }
      }
      if (k === 'Fn::FindInMap' && Array.isArray(a) && typeof a[0] === 'string') {
        dep(ctx.mappings.has(a[0]) ? `${ctx.prefix}mapping.${a[0]}` : undefined, `Fn::FindInMap ${a[0]}`)
        return scan(job, a.slice(1), locals)
      }
      if (k === 'Fn::If' && Array.isArray(a) && typeof a[0] === 'string') {
        dep(ctx.conditions.has(a[0]) ? `${ctx.prefix}condition.${a[0]}` : undefined, `Condition ${a[0]}`)
        return scan(job, a.slice(1), locals)
      }
      if (k === 'Fn::ImportValue') imports.push({ node, value: a, ctx })
    }
    for (const x of Object.values(v)) scan(job, x, locals)
  }
  for (const j of jobs) scan(j, j.value)
  // a gateway attachment reads "VPC → gateway" in the Easy view (the gateway joins the VPC), whatever the property order
  for (const n of nodes.values()) if (n.type === 'AWS::EC2::VPCGatewayAttachment') n.deps.sort((a, b) => Number(a.via === 'VpcId') - Number(b.via === 'VpcId'))

  // ---- 5. Fn::ImportValue ↔ Export.Name across the uploaded templates
  const pattern = (v: unknown, ctx: Ctx): string => {
    const lit = (x: unknown): string => {
      if (typeof x === 'string' || typeof x === 'number') return String(x)
      const o = asObj(x)
      if (typeof o.Ref === 'string') {
        const p = asObj(asObj(ctx.tpl.js.Parameters)[o.Ref])
        return typeof p.Default === 'string' || typeof p.Default === 'number' ? String(p.Default) : '*'
      }
      if ('Fn::Sub' in o) {
        const a = o['Fn::Sub']
        const s = typeof a === 'string' ? a : Array.isArray(a) && typeof a[0] === 'string' ? a[0] : undefined
        if (s === undefined) return '*'
        const vars = Array.isArray(a) ? asObj(a[1]) : {}
        return s.replace(/\$\{([^}]*)\}/g, (_, name: string) => {
          const nm = name.trim()
          if (nm.startsWith('!')) return '${' + nm.slice(1) + '}'
          if (nm in vars) return lit(vars[nm])
          return nm.includes('.') || PSEUDO.test(nm) ? '*' : lit({ Ref: nm })
        })
      }
      if ('Fn::Join' in o && Array.isArray(o['Fn::Join'])) {
        const [sep, parts] = o['Fn::Join'] as [unknown, unknown]
        return Array.isArray(parts) && typeof sep === 'string' ? parts.map(lit).join(sep) : '*'
      }
      return '*'
    }
    return lit(v)
  }
  const wild = (pat: string, s: string) => new RegExp(`^${pat.split('*').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(s)
  const exps = exportsList.map((e) => ({ ...e, name: pattern(e.value, e.ctx) })).filter((e) => e.name.replace(/\*/g, '').length > 0)
  for (const imp of imports) {
    const name = pattern(imp.value, imp.ctx)
    const others = exps.filter((e) => e.ctx.tpl.file !== imp.ctx.tpl.file)
    let hits = others.filter((e) => e.name === name)
    if (!hits.length && name.replace(/\*/g, '')) hits = others.filter((e) => wild(e.name, name) || wild(name, e.name))
    if (hits.length === 1) addDep(imp.node, { target: hits[0].node.id, via: 'Fn::ImportValue', attr: hits[0].node.name, explicit: false })
    else
      unresolved.push({
        from: imp.node.id,
        ref: hits.length ? `Fn::ImportValue ${name} (exported by several uploaded templates)` : `Fn::ImportValue ${name} (no uploaded template exports it; another stack must)`,
      })
  }

  const verbs: Verbs | undefined = anySam
    ? { upCmd: 'sam deploy', downCmd: 'sam delete', upLabel: 'Simulate deploy', downLabel: 'Delete stack', doing: 'Creating', undoing: 'Deleting', noun: 'resources' }
    : undefined
  return { nodes: [...nodes.values()], errors, unresolved, verbs }
}
