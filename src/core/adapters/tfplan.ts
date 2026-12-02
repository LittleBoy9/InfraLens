/**
 * Terraform / OpenTofu machine-readable plans (`tofu show -json plan.out`) and
 * state snapshots (`tofu show -json`). Unlike HCL these carry real values,
 * expanded count / for_each instances and the planned action per instance.
 *
 * Ids are real instance addresses: `aws_instance.web[0]`, `module.net["a"].aws_subnet.x`.
 */
import { typeInfo } from '../model/catalog'
import type { HclAttribute } from '../parser/hcl'
import type { AdapterResult, InfraNode, SourceFile, Verbs } from '../model/build'
import { actionFromList, isRemoval, type AttrChange, type ChangeAction, type PlannedChange } from '../model/change'

type Json = null | boolean | number | string | Json[] | { [k: string]: Json }
type Obj = { [k: string]: Json }
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const asObj = (v: unknown): Obj | undefined => (isObj(v) ? v : undefined)
const asArr = (v: unknown): Json[] => (Array.isArray(v) ? v : [])
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

/** quick content sniff for detectFormat (no full parse): a plan or `show -json` state */
export function looksLikePlanJson(content: string): boolean {
  if (!/^\s*\{/.test(content) || !/"format_version"\s*:/.test(content)) return false
  return /"(planned_values|resource_changes)"\s*:/.test(content) || (/"values"\s*:/.test(content) && /"root_module"\s*:/.test(content))
}

// ---------------------------------------------------------------- addresses

interface ModSeg {
  name: string
  /** '' | '[0]' | '["a"]' */
  key: string
}

interface Addr {
  modules: ModSeg[]
  mode: 'managed' | 'data'
  type: string
  name: string
  key: string
}

const KEY = String.raw`\[(?:"(?:[^"\\]|\\.)*"|-?\d+)\]`
const MOD_RE = new RegExp(String.raw`^module\.([\w-]+)(${KEY})?\.`)
const RES_RE = new RegExp(String.raw`^(data\.)?([\w-]+)\.([\w-]+)(${KEY})?`)

export function parseAddress(addr: string): Addr | null {
  let rest = addr
  const modules: ModSeg[] = []
  let m: RegExpExecArray | null
  while ((m = MOD_RE.exec(rest))) {
    modules.push({ name: m[1], key: m[2] ?? '' })
    rest = rest.slice(m[0].length)
  }
  const r = RES_RE.exec(rest)
  if (!r || r[0].length !== rest.length) return null
  return { modules, mode: r[1] ? 'data' : 'managed', type: r[2], name: r[3], key: r[4] ?? '' }
}

const modAddr = (segs: ModSeg[]) => segs.map((s) => `module.${s.name}${s.key}`).join('.')
const cfgKey = (segs: ModSeg[]) => segs.map((s) => `module.${s.name}`).join('.')
const resKey = (mode: string, type: string, name: string) => `${mode === 'data' ? 'data.' : ''}${type}.${name}`

// ---------------------------------------------------------------- values, masking

const UNKNOWN = '\u0000unknown\u0000'
const SENSITIVE = '\u0000sensitive\u0000'
const MAX_VALUE = 400

const hasTrue = (v: unknown): boolean => v === true || (Array.isArray(v) ? v.some(hasTrue) : isObj(v) && Object.values(v).some(hasTrue))

/** overlay unknown / sensitive markers onto a value (sensitive wins: never print a secret) */
function overlay(value: unknown, sens: unknown, unk: unknown): unknown {
  if (sens === true) return SENSITIVE
  if (unk === true) return UNKNOWN
  if (Array.isArray(value) || Array.isArray(unk)) {
    const len = Math.max(Array.isArray(value) ? value.length : 0, Array.isArray(unk) ? unk.length : 0)
    return Array.from({ length: len }, (_, i) =>
      overlay(Array.isArray(value) ? value[i] : undefined, Array.isArray(sens) ? sens[i] : undefined, Array.isArray(unk) ? unk[i] : undefined),
    )
  }
  if (isObj(value) || isObj(unk)) {
    const out: Record<string, unknown> = {}
    for (const k of new Set([...Object.keys(asObj(value) ?? {}), ...Object.keys(asObj(unk) ?? {})])) {
      const u = asObj(unk)?.[k]
      const v = asObj(value)?.[k]
      if (v === undefined && !hasTrue(u)) continue
      out[k] = overlay(v, asObj(sens)?.[k], u)
    }
    return out
  }
  return value
}

/** display string for a (possibly masked) value */
export function showValue(value: unknown, sens?: unknown, unk?: unknown): string {
  const v = overlay(value, sens, unk)
  if (v === SENSITIVE) return '(sensitive value)'
  if (v === UNKNOWN) return '(known after apply)'
  if (v === undefined || v === null) return 'null'
  const s = JSON.stringify(v)
    .replaceAll(JSON.stringify(SENSITIVE), '(sensitive)')
    .replaceAll(JSON.stringify(UNKNOWN), '(known after apply)')
  return s.length > MAX_VALUE ? s.slice(0, MAX_VALUE) + '…' : s
}

const isEmpty = (v: unknown) => v === null || v === undefined || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length)

/** before → after for the attributes that matter for this action */
export function diffAttrs(change: Obj, action: ChangeAction): AttrChange[] {
  const before = asObj(change.before)
  const after = asObj(change.after)
  const au = change.after_unknown
  const bs = change.before_sensitive
  const as = change.after_sensitive
  const replaceKeys = new Set(asArr(change.replace_paths).map((p) => str(asArr(p)[0])).filter(Boolean))
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {}), ...Object.keys(asObj(au) ?? {})])].sort()
  const out: AttrChange[] = []
  for (const k of keys) {
    const b = before?.[k]
    const a = after?.[k]
    const uk = au === true ? true : asObj(au)?.[k]
    const sb = bs === true ? true : asObj(bs)?.[k]
    const sa = as === true ? true : asObj(as)?.[k]
    const unknown = hasTrue(uk)
    if (action === 'create' || action === 'read') {
      if (isEmpty(a) && !unknown) continue
    } else if (action === 'delete' || action === 'forget') {
      if (isEmpty(b)) continue
    } else if (action === 'update' || action === 'replace') {
      const changed = unknown || JSON.stringify(b ?? null) !== JSON.stringify(a ?? null) || hasTrue(sb) !== hasTrue(sa)
      if (!changed) continue
    } else continue
    out.push({
      name: k,
      before: action === 'create' || action === 'read' ? undefined : showValue(b, sb),
      after: action === 'delete' || action === 'forget' ? undefined : showValue(a, sa, uk),
      sensitive: hasTrue(sb) || hasTrue(sa),
      unknown,
      forcesReplacement: replaceKeys.has(k),
    })
  }
  return out
}

/** node "Settings" from the (planned / current) values, masked */
function valuesToAttrs(values: Obj | undefined, sens: unknown, unk?: unknown): HclAttribute[] {
  const out: HclAttribute[] = []
  if (!values && !isObj(unk)) return out
  const keys = [...new Set([...Object.keys(values ?? {}), ...Object.keys(asObj(unk) ?? {})])].sort()
  for (const k of keys) {
    const v = values?.[k]
    const u = unk === true ? true : asObj(unk)?.[k]
    if (isEmpty(v) && !hasTrue(u)) continue
    // a plain string shows as text, anything else as compact JSON (with masks)
    const s = asObj(sens)?.[k] === true || sens === true ? '(sensitive value)' : typeof v === 'string' && !hasTrue(u) ? JSON.stringify(v) : showValue(v, asObj(sens)?.[k], u)
    out.push({ name: k, expr: s, line: 1 })
  }
  return out
}

const REASONS: Record<string, string> = {
  replace_because_tainted: 'Replaced because it is tainted (marked as broken).',
  replace_because_cannot_update: 'Replaced because a changed setting cannot be updated in place.',
  replace_by_request: 'Replaced because it was requested (-replace).',
  replace_by_triggers: 'Replaced because of replace_triggered_by.',
  delete_because_no_resource_config: 'Deleted because its block was removed from the configuration.',
  delete_because_wrong_repetition: 'Deleted because count / for_each changed shape.',
  delete_because_count_index: 'Deleted because count was lowered.',
  delete_because_each_key: 'Deleted because its key was removed from for_each.',
  delete_because_no_module: 'Deleted because its module call was removed.',
  delete_because_no_move_target: 'Deleted because its moved target does not exist.',
  read_because_config_unknown: 'Read during apply because its arguments are only known after apply.',
  read_because_dependency_pending: 'Read during apply because something it depends on changes.',
  read_because_check_nested: 'Read during apply for a check block.',
}

// ---------------------------------------------------------------- adapter

interface Inst {
  id: string
  addr: Addr
  values?: Obj
  sens?: Json
  unk?: Json
  change?: PlannedChange
  /** absolute config addresses this depended on in the prior state */
  stateDeps: string[]
  provider?: string
}

const PLAN_VERBS: Verbs = {
  upCmd: 'tofu apply plan.out',
  downCmd: '',
  upLabel: 'Simulate apply',
  downLabel: '', // a saved plan is applied, never "destroyed": no reverse run
  doing: 'Applying',
  undoing: 'Undoing',
  noun: 'planned changes',
}
const STATE_VERBS: Verbs = {
  upCmd: 'tofu apply',
  downCmd: 'tofu destroy',
  upLabel: 'Simulate apply',
  downLabel: 'Destroy',
  doing: 'Creating',
  undoing: 'Destroying',
  noun: 'resources',
}

export function tfplanAdapter(files: SourceFile[]): AdapterResult {
  const res: AdapterResult = { nodes: [], errors: [], unresolved: [] }
  for (const f of files) {
    const r = readOne(f)
    res.nodes.push(...r.nodes)
    res.errors.push(...r.errors)
    res.unresolved.push(...r.unresolved)
    res.providers = [...new Set([...(res.providers ?? []), ...(r.providers ?? [])])]
    // any plan in the upload makes it a plan view
    if (r.verbs && res.verbs !== PLAN_VERBS) res.verbs = r.verbs
  }
  return res
}

function lineOfPosition(content: string, pos: number) {
  let line = 1
  for (let i = 0; i < pos && i < content.length; i++) if (content.charCodeAt(i) === 10) line++
  return line
}

function readOne(f: SourceFile): AdapterResult {
  const errors: AdapterResult['errors'] = []
  let doc: unknown
  try {
    doc = JSON.parse(f.content)
  } catch (e) {
    const msg = (e as Error).message
    const pos = /position (\d+)/.exec(msg)
    const ln = /line (\d+)/.exec(msg)
    return { nodes: [], errors: [{ file: f.path, line: ln ? +ln[1] : pos ? lineOfPosition(f.content, +pos[1]) : 1, message: `Not valid plan JSON: ${msg}` }], unresolved: [] }
  }
  const top = asObj(doc)
  // random JSON that only looked like a plan: ignore it silently
  if (!top || typeof top.format_version !== 'string') return { nodes: [], errors: [], unresolved: [] }
  const isPlan = 'planned_values' in top || 'resource_changes' in top
  const stateValues = asObj(asObj(top.values)?.root_module) ? asObj(top.values) : undefined
  if (!isPlan && !stateValues) return { nodes: [], errors: [], unresolved: [] }

  if (!/^1\./.test(top.format_version)) errors.push({ file: f.path, line: 1, message: `Unknown format_version ${top.format_version}; reading it as 1.x.` })
  if (top.errored === true) errors.push({ file: f.path, line: 1, message: 'The plan reported errors, so it may be incomplete.' })
  else if (top.complete === false) errors.push({ file: f.path, line: 1, message: 'The plan is incomplete (some changes were deferred).' })

  // first line where each address appears (pretty-printed files; minified ones are all line 1)
  const lineOf = new Map<string, number>()
  {
    const re = /"address"\s*:\s*"((?:[^"\\]|\\.)*)"/g
    let line = 1
    let last = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(f.content))) {
      for (let i = last; i < m.index; i++) if (f.content.charCodeAt(i) === 10) line++
      last = m.index
      let a: string
      try {
        a = JSON.parse(`"${m[1]}"`)
      } catch {
        continue
      }
      if (!lineOf.has(a)) lineOf.set(a, line)
    }
  }

  // ---------- instances: planned values, prior state, every resource change (deletes are only there)
  const insts = new Map<string, Inst>()
  const touch = (address: string): Inst | undefined => {
    let i = insts.get(address)
    if (i) return i
    const addr = parseAddress(address)
    if (!addr) return undefined
    insts.set(address, (i = { id: address, addr, stateDeps: [] }))
    return i
  }
  const walkModule = (mod: Obj | undefined, visit: (r: Obj) => void, depth = 0) => {
    if (!mod || depth > 20) return
    for (const r of asArr(mod.resources)) if (isObj(r)) visit(r)
    for (const c of asArr(mod.child_modules)) walkModule(asObj(c), visit, depth + 1)
  }
  const priorRoot = asObj(asObj(asObj(top.prior_state)?.values)?.root_module)
  const plannedRoot = asObj(asObj(top.planned_values)?.root_module)
  // state first so planned values (the future) win for attributes
  walkModule(isPlan ? priorRoot : asObj(stateValues?.root_module), (r) => {
    const i = str(r.address) && touch(str(r.address)!)
    if (!i) return
    i.values = asObj(r.values)
    i.sens = r.sensitive_values ?? null
    i.provider = str(r.provider_name)
    i.stateDeps = asArr(r.depends_on).map(str).filter((x): x is string => !!x)
  })
  walkModule(plannedRoot, (r) => {
    const i = str(r.address) && touch(str(r.address)!)
    if (!i) return
    i.values = asObj(r.values)
    i.sens = r.sensitive_values ?? null
    i.provider = str(r.provider_name) ?? i.provider
  })
  const driftNotes = new Map<string, string>()
  for (const d of asArr(top.resource_drift)) {
    const a = str(asObj(d)?.address)
    if (a) driftNotes.set(a, 'Changed outside Terraform since the last apply (drift); the plan accounts for it.')
  }
  for (const rc of asArr(top.resource_changes)) {
    const o = asObj(rc)
    const ch = asObj(o?.change)
    const a = str(o?.address)
    if (!o || !ch || !a) continue
    const action = actionFromList(ch.actions)
    const i = touch(a)
    if (!i || !action) continue
    const reasons: string[] = []
    const why = str(o.action_reason)
    if (why) reasons.push(REASONS[why] ?? why.replace(/_/g, ' '))
    if (str(o.previous_address)) reasons.push(`Moved from ${o.previous_address} (no infrastructure change for the move itself).`)
    if (isObj(ch.importing)) reasons.push(`Imported into state${str(ch.importing.id) ? ` (id ${ch.importing.id})` : ''}.`)
    if (driftNotes.has(a)) reasons.push(driftNotes.get(a)!)
    i.change = { action, attrs: diffAttrs(ch, action), reasons }
    i.provider = str(o.provider_name) ?? i.provider
    if (isRemoval(action)) {
      i.values ??= asObj(ch.before)
      i.sens ??= ch.before_sensitive ?? null
    } else if (isObj(ch.after)) {
      // after + after_unknown is the most complete picture of the planned object
      i.values = ch.after
      i.sens = ch.after_sensitive ?? null
      i.unk = ch.after_unknown ?? null
    }
  }

  // ---------- configuration (references), keyed by module config path
  const cfgRoot = asObj(asObj(top.configuration)?.root_module)
  const cfgMods = new Map<string, Obj>() // 'module.a.module.b' -> module config
  const cfgCalls = new Map<string, Obj>() // child config path -> module_calls entry
  const walkCfg = (mod: Obj | undefined, path: string, depth: number) => {
    if (!mod || depth > 20) return
    cfgMods.set(path, mod)
    for (const [name, call] of Object.entries(asObj(mod.module_calls) ?? {})) {
      if (!isObj(call)) continue
      const child = path ? `${path}.module.${name}` : `module.${name}`
      cfgCalls.set(child, call)
      walkCfg(asObj(call.module), child, depth + 1)
    }
  }
  walkCfg(cfgRoot, '', 0)
  const cfgRes = new Map<string, Obj>()
  for (const [path, mod] of cfgMods)
    for (const r of asArr(mod.resources)) {
      const o = asObj(r)
      if (o && str(o.type) && str(o.name)) cfgRes.set(`${path}|${resKey(str(o.mode) ?? 'managed', str(o.type)!, str(o.name)!)}`, o)
    }

  // ---------- nodes
  const nodes = new Map<string, InfraNode>()
  const providers = new Set<string>()
  const byBase = new Map<string, string[]>() // 'module.a[0]|aws_x.y' -> instance ids
  const byCfg = new Map<string, string[]>() // 'module.a|aws_x.y' -> instance ids (all module instances)
  const modInsts = new Map<string, ModSeg[]>()
  const fileLine = (id: string) => lineOf.get(id) ?? 1

  for (const i of insts.values()) {
    const { addr } = i
    const ti = typeInfo(addr.type)
    providers.add(ti.provider)
    const modulePath: string[] = []
    for (let k = 1; k <= addr.modules.length; k++) {
      const segs = addr.modules.slice(0, k)
      const id = modAddr(segs)
      modulePath.push(id)
      modInsts.set(id, segs)
    }
    const prefix = modAddr(addr.modules)
    const base = `${prefix}|${resKey(addr.mode, addr.type, addr.name)}`
    ;(byBase.get(base) ?? byBase.set(base, []).get(base)!).push(i.id)
    const cfgAddr = `${cfgKey(addr.modules)}|${resKey(addr.mode, addr.type, addr.name)}`
    ;(byCfg.get(cfgAddr) ?? byCfg.set(cfgAddr, []).get(cfgAddr)!).push(i.id)
    const action = i.change?.action
    const notes: string[] = []
    if (!isPlan) notes.push('From a state snapshot (tofu show -json): these are the current values, not planned changes.')
    else if (!action || action === 'no-op') notes.push('No change planned: Terraform leaves this as it is.')
    const line = fileLine(i.id)
    nodes.set(i.id, {
      id: i.id,
      format: 'tfplan',
      kind: addr.mode === 'data' ? 'data' : 'resource',
      type: addr.type,
      name: `${addr.name}${addr.key}`,
      modulePath,
      moduleId: modulePath[modulePath.length - 1],
      file: f.path,
      line,
      endLine: line,
      attributes: valuesToAttrs(i.values, i.sens, i.unk),
      blocks: [],
      deps: [],
      category: ti.category,
      friendly: ti.friendly,
      description: addr.mode === 'data' ? `Reads existing information (does not create anything): ${ti.description}` : ti.description,
      icon: addr.mode === 'data' ? 'Search' : ti.icon,
      provider: ti.provider,
      change: i.change,
      notes: notes.length ? notes : undefined,
      // in a plan only the instances that change are steps of the apply
      creatable: isPlan ? !!action && action !== 'no-op' : undefined,
    })
  }

  // module instance boxes
  for (const [id, segs] of modInsts) {
    const call = cfgCalls.get(cfgKey(segs))
    const src = str(call?.source) ?? ''
    const parents = segs.slice(0, -1).map((_, k) => modAddr(segs.slice(0, k + 1)))
    const last = segs[segs.length - 1]
    nodes.set(id, {
      id,
      format: 'tfplan',
      kind: 'module',
      type: 'module',
      name: `${last.name}${last.key}`,
      modulePath: parents,
      moduleId: parents[parents.length - 1],
      file: f.path,
      line: fileLine(id),
      endLine: fileLine(id),
      attributes: [],
      blocks: [],
      deps: [],
      category: 'other',
      friendly: 'Module',
      description: `A reusable group of resources${src ? ` from ${src}` : ''}. The plan lists every resource inside it, so the box shows its real contents.`,
      icon: 'Package',
      provider: '',
      source: src,
      version: str(call?.version_constraint),
      expanded: true,
    })
  }

  // root variables (real values) and outputs
  const cfgVars = asObj(cfgRoot?.variables) ?? {}
  for (const [name, v] of Object.entries(asObj(top.variables) ?? {})) {
    const sensitive = asObj(cfgVars[name])?.sensitive === true
    const value = asObj(v)?.value
    nodes.set(`var.${name}`, {
      id: `var.${name}`,
      format: 'tfplan',
      kind: 'variable',
      type: 'variable',
      name,
      modulePath: [],
      file: f.path,
      line: 1,
      endLine: 1,
      attributes: [],
      blocks: [],
      deps: [],
      category: 'other',
      friendly: 'Input variable',
      description: str(asObj(cfgVars[name])?.description) || 'An input value given to this plan.',
      icon: 'Variable',
      provider: '',
      value: sensitive ? '(sensitive value)' : showValue(value),
      valueFrom: 'the plan',
      secret: sensitive,
    })
  }
  const outVals = asObj(isPlan ? asObj(top.planned_values)?.outputs : stateValues?.outputs) ?? {}
  const cfgOuts = asObj(cfgRoot?.outputs) ?? {}
  for (const name of new Set([...Object.keys(outVals), ...Object.keys(cfgOuts)])) {
    const o = asObj(outVals[name])
    const sensitive = o?.sensitive === true || asObj(cfgOuts[name])?.sensitive === true
    const known = o && 'value' in o
    nodes.set(`output.${name}`, {
      id: `output.${name}`,
      format: 'tfplan',
      kind: 'output',
      type: 'output',
      name,
      modulePath: [],
      file: f.path,
      line: 1,
      endLine: 1,
      attributes: [],
      blocks: [],
      deps: [],
      category: 'other',
      friendly: 'Output',
      description: str(asObj(cfgOuts[name])?.description) || 'A value exported after apply.',
      icon: 'LogOut',
      provider: '',
      value: sensitive ? '(sensitive value)' : known ? showValue(o.value) : '(known after apply)',
      secret: sensitive,
    })
  }

  // ---------- reference resolution (config references → instance ids)
  const resolve = (ref: string, scope: ModSeg[], depth = 0): string[] => {
    if (depth > 12) return []
    const prefix = modAddr(scope)
    const head = ref.split(/[.[]/)[0]
    if (head === 'var') {
      const name = /^var\.([\w-]+)/.exec(ref)?.[1]
      if (!name) return []
      if (!scope.length) return nodes.has(`var.${name}`) ? [`var.${name}`] : []
      // a module input: follow the caller's expression for it
      const expr = asObj(cfgCalls.get(cfgKey(scope))?.expressions)?.[name]
      return refsIn(expr).flatMap((r) => resolve(r, scope.slice(0, -1), depth + 1))
    }
    if (head === 'module') {
      const m = new RegExp(String.raw`^module\.([\w-]+)(${KEY})?(?:\.([\w-]+))?`).exec(ref)
      if (!m) return []
      const kids = [...modInsts.entries()].filter(
        ([, segs]) => segs.length === scope.length + 1 && modAddr(segs.slice(0, -1)) === prefix && segs[scope.length].name === m[1] && (!m[2] || segs[scope.length].key === m[2]),
      )
      const out = m[3] ? asObj(asObj(cfgMods.get(cfgKey([...scope, { name: m[1], key: '' }]))?.outputs)?.[m[3]]) : undefined
      if (out) return kids.flatMap(([, segs]) => refsIn(out.expression).flatMap((r) => resolve(r, segs, depth + 1)))
      return kids.map(([id]) => id)
    }
    if (['local', 'count', 'each', 'path', 'terraform', 'self'].includes(head)) return []
    const r = RES_RE.exec(ref)
    if (!r) return []
    const ids = byBase.get(`${prefix}|${resKey(r[1] ? 'data' : 'managed', r[2], r[3])}`)
    // no instances: count = 0 / empty for_each, nothing to depend on
    if (!ids) return []
    return r[4] ? ids.filter((id) => id.endsWith(r[4])) : ids
  }

  const addDep = (n: InfraNode, target: string, via: string, explicit: boolean) => {
    if (target === n.id || !nodes.has(target) || n.deps.some((d) => d.target === target)) return
    n.deps.push({ target, via, explicit })
  }
  /** walk an expressions object: each attribute (and nested block attribute) with its references */
  const eachExpr = (exprs: unknown, path: string, visit: (via: string, refs: string[]) => void, depth = 0) => {
    if (depth > 12) return
    if (Array.isArray(exprs)) {
      for (const x of exprs) eachExpr(x, path, visit, depth + 1)
      return
    }
    const o = asObj(exprs)
    if (!o) return
    if (Array.isArray(o.references)) {
      visit(path, refsIn(o))
      return
    }
    if ('constant_value' in o) return
    for (const [k, v] of Object.entries(o)) eachExpr(v, path ? `${path}.${k}` : k, visit, depth + 1)
  }

  for (const i of insts.values()) {
    const n = nodes.get(i.id)!
    const cfg = cfgRes.get(`${cfgKey(i.addr.modules)}|${resKey(i.addr.mode, i.addr.type, i.addr.name)}`)
    if (cfg) {
      eachExpr(cfg.expressions, '', (via, refs) => {
        for (const r of refs) for (const t of resolve(r, i.addr.modules)) addDep(n, t, via, false)
      })
      for (const [k, via] of [['count_expression', 'count'], ['for_each_expression', 'for_each']] as const)
        for (const r of refsIn(cfg[k])) for (const t of resolve(r, i.addr.modules)) addDep(n, t, via, false)
      for (const d of asArr(cfg.depends_on)) if (str(d)) for (const t of resolve(str(d)!, i.addr.modules)) addDep(n, t, 'depends_on', true)
    }
    // the prior state records the dependencies Terraform computed (also through locals)
    for (const abs of i.stateDeps) {
      const a = parseAddress(abs)
      let targets: string[] = []
      if (a) {
        const all = byCfg.get(`${cfgKey(a.modules)}|${resKey(a.mode, a.type, a.name)}`) ?? []
        // prefer instances in the same module instance
        const same = all.filter((t) => nodes.get(t)?.moduleId === n.moduleId)
        targets = same.length ? same : all
      } else if (/^module\./.test(abs)) targets = [...modInsts.keys()].filter((m) => cfgKey(modInsts.get(m)!) === abs)
      for (const t of targets) addDep(n, t, 'dependency (from state)', false)
    }
  }

  // module boxes: depends_on / count / for_each of the call apply to everything inside
  for (const [id, segs] of modInsts) {
    const call = cfgCalls.get(cfgKey(segs))
    if (!call) continue
    const n = nodes.get(id)!
    const parent = segs.slice(0, -1)
    for (const d of asArr(call.depends_on)) if (str(d)) for (const t of resolve(str(d)!, parent)) addDep(n, t, 'depends_on', true)
    for (const [k, via] of [['count_expression', 'count'], ['for_each_expression', 'for_each']] as const)
      for (const r of refsIn(call[k])) for (const t of resolve(r, parent)) addDep(n, t, via, false)
  }

  // outputs
  for (const [name, o] of Object.entries(cfgOuts)) {
    const n = nodes.get(`output.${name}`)
    if (n) for (const r of refsIn(asObj(o)?.expression)) for (const t of resolve(r, [])) addDep(n, t, 'value', false)
  }

  // ---------- apply order: a removal waits for everything that used the object (reverse order);
  // everything else waits for what it uses, ignoring objects that are going away
  if (isPlan) {
    const removed = (id: string) => isRemoval(nodes.get(id)?.change?.action)
    const users = new Map<string, string[]>()
    for (const n of nodes.values()) for (const d of n.deps) (users.get(d.target) ?? users.set(d.target, []).get(d.target)!).push(n.id)
    for (const n of nodes.values()) {
      if (n.kind !== 'resource' && n.kind !== 'data') continue
      n.applyAfter = removed(n.id) ? (users.get(n.id) ?? []) : n.deps.map((d) => d.target).filter((t) => !removed(t))
    }
  }

  return {
    nodes: [...nodes.values()],
    errors,
    unresolved: [],
    providers: [...providers].filter(Boolean),
    verbs: isPlan ? PLAN_VERBS : STATE_VERBS,
  }
}

/** references of one expression; drops `x.y` when the list also has `x.y[0]` / `x.y.attr` (Terraform lists both) */
function refsIn(expr: unknown): string[] {
  const refs = asArr(asObj(expr)?.references).map(str).filter((x): x is string => !!x)
  return refs.filter((r) => !refs.some((o) => o !== r && (o.startsWith(r + '[') || o.startsWith(r + '.'))))
}
