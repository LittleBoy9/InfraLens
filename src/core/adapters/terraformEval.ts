/**
 * Expression evaluation for the Terraform adapter: one `ModEnv` per module instance
 * (root, `module.net`, `module.net["a"]` …) resolves `var.*`, `local.*`, `module.*`,
 * `count.index`, `each.*`, `path.*` and `terraform.workspace` for the evaluator in
 * `hcl/eval.ts`. Resources and data sources are "known after apply".
 *
 * Two modes:
 * - full: what `tofu plan` would see with the uploaded defaults / .tfvars (shown in the UI,
 *   drives count / for_each expansion);
 * - const: only what the code itself fixes. Root variables are unknown here (`-var` /
 *   `TF_VAR_` can override them at apply time), and so are count/each/workspace. A child
 *   module's variable is const when its module argument (or default) is. The security
 *   checks read const values only (`HclAttribute.constValue`), so a finding never rests
 *   on a default someone may override.
 */
import { literalValue, type HclAttribute, type HclBlock } from '../parser/hcl'
import { evaluate, type EvalScope } from '../hcl/eval'
import { OPAQUE, SENSITIVE, UNKNOWN, cmpStr, findUnknown, hclLiteral, instanceKey, isMap, isUnknown, mkMap, numStr, showValue, sortedKeys, type Value } from '../hcl/value'

/** more instances than this are drawn as one block with a note */
export const MAX_INSTANCES = 50

/** the per-instance names: count.index or each.key / each.value */
export interface Inst {
  count?: number
  each?: { key: string; value: Value }
}

export interface InstKey {
  /** address suffix: [0] or ["a"] */
  key: string
  inst: Inst
}

export type Expansion =
  /** no count / for_each */
  | { kind: 'single' }
  /** count / for_each whose value isn't known before apply */
  | { kind: 'unknown' }
  /** known: `keys` empty when collapsed (more than MAX_INSTANCES) */
  | { kind: 'count' | 'each'; total: number; keys: InstKey[]; collapsed: boolean }

export const EMPTY_SCOPE: EvalScope = { ref: () => undefined }

/** evaluate count / for_each into instance keys */
export function expandMeta(count: string | undefined, forEach: string | undefined, scope: EvalScope): Expansion {
  if (count !== undefined) {
    let v = evaluate(count, scope)
    if (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) v = Number(v)
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return { kind: 'unknown' }
    const collapsed = v > MAX_INSTANCES
    return { kind: 'count', total: v, collapsed, keys: collapsed ? [] : Array.from({ length: v }, (_, i) => ({ key: instanceKey(i), inst: { count: i } })) }
  }
  if (forEach !== undefined) {
    const v = evaluate(forEach, scope)
    let pairs: [string, Value][]
    if (isMap(v)) pairs = sortedKeys(v).map((k) => [k, v[k]])
    else if (Array.isArray(v)) {
      // a set of strings (toset(...)); keys must be known, values are the keys
      if (findUnknown(v) || !v.every((x) => typeof x === 'string' || typeof x === 'number')) return { kind: 'unknown' }
      pairs = [...new Set(v.map((x) => (typeof x === 'number' ? numStr(x) : (x as string))))].sort(cmpStr).map((k) => [k, k])
    } else return { kind: 'unknown' }
    const collapsed = pairs.length > MAX_INSTANCES
    return {
      kind: 'each',
      total: pairs.length,
      collapsed,
      keys: collapsed ? [] : pairs.map(([k, value]) => ({ key: instanceKey(k), inst: { each: { key: k, value } } })),
    }
  }
  return { kind: 'single' }
}

/** where a module variable's value comes from (module argument or .tfvars) */
export interface VarInput {
  expr: string
  /** scope the expression is evaluated in (the caller's, with its count/each) */
  scope: EvalScope
  /** the caller's const scope; undefined = never const (root .tfvars) */
  constScope?: EvalScope
}

export interface ModEnvOptions {
  dir: string
  /** id prefix of everything in this module instance: '' or 'module.net["a"].' */
  prefix: string
  depth: number
  isRoot: boolean
  /** path.module / path.root (relative, "." for the root) */
  pathModule: string
  pathRoot: string
  blocks: HclBlock[]
  input: (name: string) => VarInput | undefined
  /** child module environment for a module call (undefined when the module isn't uploaded) */
  child: (parent: ModEnv, call: HclBlock, ik: InstKey | undefined) => ModEnv | undefined
}

const attrExpr = (b: HclBlock, name: string) => b.attributes.find((a) => a.name === name)?.expr

export class ModEnv {
  readonly opts: ModEnvOptions
  /** local names that are part of a reference cycle */
  readonly cycles = new Set<string>()
  private vars = new Map<string, { def?: string; sensitive: boolean }>()
  private locals = new Map<string, string>()
  private outputs = new Map<string, { expr?: string; sensitive: boolean }>()
  private calls = new Map<string, HclBlock>()
  private localCache = [new Map<string, Value>(), new Map<string, Value>()]
  private varCache = [new Map<string, Value>(), new Map<string, Value>()]
  private stack: string[] = []
  private expansions = new Map<string, Expansion>()
  private children = new Map<string, ModEnv | undefined>()
  private outputValue?: Value
  private outputBusy = false

  constructor(opts: ModEnvOptions) {
    this.opts = opts
    for (const b of opts.blocks) {
      if (b.type === 'variable' && b.labels[0])
        this.vars.set(b.labels[0], { def: attrExpr(b, 'default'), sensitive: literalValue(attrExpr(b, 'sensitive') ?? '') === 'true' })
      else if (b.type === 'locals') for (const a of b.attributes) this.locals.set(a.name, a.expr)
      else if (b.type === 'output' && b.labels[0])
        this.outputs.set(b.labels[0], { expr: attrExpr(b, 'value'), sensitive: literalValue(attrExpr(b, 'sensitive') ?? '') === 'true' })
      else if (b.type === 'module' && b.labels[0]) this.calls.set(b.labels[0], b)
    }
  }

  get prefix() {
    return this.opts.prefix
  }

  /** names for expressions in this module (instance `inst` of a counted block; const mode for checks) */
  scope(inst?: Inst, konst = false): EvalScope {
    return {
      ref: (root, attr) => {
        switch (root) {
          case 'var':
            return attr === undefined ? OPAQUE : this.variable(attr, konst)
          case 'local':
            return attr === undefined ? OPAQUE : this.local(attr, konst)
          case 'count':
            return !konst && attr === 'index' && inst?.count !== undefined ? inst.count : OPAQUE
          case 'each':
            if (konst || !inst?.each) return OPAQUE
            return attr === 'key' ? inst.each.key : attr === 'value' ? inst.each.value : OPAQUE
          case 'path':
            return attr === 'module' ? this.opts.pathModule : attr === 'root' ? this.opts.pathRoot : attr === 'cwd' ? '.' : OPAQUE
          case 'terraform':
            return !konst && attr === 'workspace' ? 'default' : OPAQUE
          case 'module':
            return konst || attr === undefined ? OPAQUE : this.moduleValue(attr)
          case 'self':
          case 'data':
            return UNKNOWN
          default:
            // resource references: known after apply
            return UNKNOWN
        }
      },
    }
  }

  /** a variable's value (full mode: sensitive ones come out as SENSITIVE) */
  variable(name: string, konst = false): Value {
    const v = this.vars.get(name)
    if (!v) return OPAQUE
    if (konst && this.opts.isRoot) return OPAQUE // -var / TF_VAR_ can override any root input
    const cache = this.varCache[konst ? 1 : 0]
    let val = cache.get(name)
    if (val === undefined) {
      cache.set(name, OPAQUE) // guards a variable whose input refers back to it
      const input = this.opts.input(name)
      if (input) val = konst ? (input.constScope ? evaluate(input.expr, input.constScope) : OPAQUE) : evaluate(input.expr, input.scope)
      else val = v.def !== undefined ? evaluate(v.def, EMPTY_SCOPE) : OPAQUE
      cache.set(name, val)
    }
    return v.sensitive && !konst ? SENSITIVE : val
  }

  isSensitive(name: string) {
    return !!this.vars.get(name)?.sensitive
  }

  local(name: string, konst = false): Value {
    const cache = this.localCache[konst ? 1 : 0]
    const hit = cache.get(name)
    if (hit !== undefined) return hit
    const expr = this.locals.get(name)
    if (expr === undefined) return OPAQUE
    const key = (konst ? 'c:' : 'f:') + name
    const at = this.stack.indexOf(key)
    if (at !== -1) {
      // cycle: every local from the first visit of `name` up to here is part of it
      for (const k of this.stack.slice(at)) this.cycles.add(k.slice(2))
      return OPAQUE
    }
    this.stack.push(key)
    let v: Value
    try {
      v = evaluate(expr, this.scope(undefined, konst))
    } finally {
      this.stack.pop()
    }
    if (this.cycles.has(name)) v = OPAQUE
    cache.set(name, v)
    return v
  }

  /** count / for_each of a module call, evaluated once */
  expansion(callName: string): Expansion {
    let e = this.expansions.get(callName)
    if (!e) {
      const b = this.calls.get(callName)
      e = b ? expandMeta(attrExpr(b, 'count'), attrExpr(b, 'for_each'), this.scope()) : { kind: 'single' }
      this.expansions.set(callName, e)
    }
    return e
  }

  child(callName: string, ik?: InstKey): ModEnv | undefined {
    const k = callName + (ik?.key ?? '')
    if (!this.children.has(k)) {
      const b = this.calls.get(callName)
      this.children.set(k, b ? this.opts.child(this, b, ik) : undefined)
    }
    return this.children.get(k)
  }

  /** `module.<name>`: an object of outputs (a list / map of them for count / for_each) */
  moduleValue(callName: string): Value {
    if (!this.calls.has(callName)) return OPAQUE
    const e = this.expansion(callName)
    const outs = (ik?: InstKey): Value => this.child(callName, ik)?.outputsObject() ?? UNKNOWN
    if (e.kind === 'single') return outs()
    if (e.kind === 'unknown' || e.collapsed) return UNKNOWN
    if (e.kind === 'count') return e.keys.map((k) => outs(k))
    return mkMap(e.keys.map((k) => [k.inst.each!.key, outs(k)]))
  }

  outputsObject(): Value {
    if (this.outputValue !== undefined) return this.outputValue
    if (this.outputBusy) return OPAQUE
    this.outputBusy = true
    try {
      const m = mkMap()
      for (const [name, o] of this.outputs) m[name] = o.sensitive ? SENSITIVE : o.expr === undefined ? OPAQUE : evaluate(o.expr, this.scope())
      this.outputValue = m
    } finally {
      this.outputBusy = false
    }
    return this.outputValue
  }
}

// ------------------------------------------------------------------ UI / checks helpers

const META = new Set(['count', 'for_each', 'depends_on', 'provider', 'providers', 'source', 'version', 'description', 'type', 'sensitive', 'nullable', 'alias'])

/**
 * evaluated value per top-level attribute, for the details panel; only where it adds
 * something (not for plain literals, not when nothing could be evaluated)
 */
export function displayAttrs(attrs: HclAttribute[], scope: EvalScope, hide: (name: string) => boolean): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  for (const a of attrs) {
    if (META.has(a.name) || literalValue(a.expr) !== undefined) continue
    const shown = displayValue(evaluate(a.expr, scope), hide(a.name))
    if (shown !== undefined && shown !== a.expr.trim()) out[a.name] = shown
  }
  return Object.keys(out).length ? out : undefined
}

/** text for one evaluated value; undefined when nothing could be evaluated */
export function displayValue(v: Value, hidden: boolean): string | undefined {
  if (isUnknown(v) && v.kind === 'opaque') return undefined
  if (hidden && !isUnknown(v)) return '(hidden)'
  return showValue(v)
}

/**
 * copies of a block's attributes (and nested blocks) with `constValue` set where the
 * expression folds to a constant fixed by the code (see the const mode above)
 */
export function foldBody(attrs: HclAttribute[], blocks: HclBlock[], scope: EvalScope, depth = 0): { attributes: HclAttribute[]; blocks: HclBlock[] } {
  const attributes = attrs.map((a) => {
    if (literalValue(a.expr) !== undefined) return a
    const lit = hclLiteral(evaluate(a.expr, scope))
    return lit === undefined ? a : { ...a, constValue: lit }
  })
  const kids = depth > 8 ? blocks : blocks.map((b) => ({ ...b, ...foldBody(b.attributes, b.blocks, scope, depth + 1) }))
  return { attributes, blocks: kids }
}
