/**
 * Best-effort, side-effect-free evaluator for HCL expressions (Terraform / OpenTofu).
 *
 * `evaluate(src, scope)` never throws and never runs away: syntax errors, type errors,
 * missing keys and unknown functions give an unknown value; evaluation is capped by a
 * step budget, nesting depth and collection/string size limits (`LIMITS`).
 *
 * Names are resolved through an `EvalScope` supplied by the caller (the Terraform
 * adapter): `ref("var", "region")`, `ref("count", "index")`, `ref("aws_vpc", "main")` …
 * `undefined` means "no such name" and evaluates to OPAQUE (not evaluated); a scope
 * returns UNKNOWN for things only known after apply (resources, data sources).
 */
import { parseExpr, type Expr, type TmplPart, type TraversalOp } from './expr'
import { FUNCTIONS } from './functions'
import {
  EvalError,
  OPAQUE,
  checkList,
  checkStr,
  deepEqual,
  findUnknown,
  isMap,
  isUnknown,
  mkMap,
  sortedKeys,
  toBool,
  toNum,
  toStr,
  typeName,
  unknownOf,
  type Unknown,
  type Value,
} from './value'

export interface EvalScope {
  /** value of `root.attr` (or of a bare `root` when attr is undefined); undefined = no such name */
  ref(root: string, attr: string | undefined): Value | undefined
}

export interface EvalResult {
  value: Value
  /** why the value is unknown when evaluation failed (syntax/type error, limit) */
  error?: string
}

const MAX_STEPS = 200_000
const MAX_NESTED_EVALS = 100

type Bindings = Map<string, Value>

interface State {
  scope: EvalScope
  steps: number
}

// parsed expressions, keyed by source text (instances re-evaluate the same attributes)
const cache = new Map<string, Expr | Error>()

function parsed(src: string): Expr {
  let e = cache.get(src)
  if (!e) {
    try {
      e = parseExpr(src)
    } catch (err) {
      e = err instanceof Error ? err : new Error(String(err))
    }
    if (cache.size > 5000) cache.clear()
    cache.set(src, e)
  }
  if (e instanceof Error) throw new EvalError(e.message)
  return e
}

let nested = 0

/** evaluate an expression; unknown (never an exception) when anything goes wrong */
export function evaluate(src: string | Expr, scope: EvalScope): Value {
  return evaluateDetailed(src, scope).value
}

export function evaluateDetailed(src: string | Expr, scope: EvalScope): EvalResult {
  if (nested >= MAX_NESTED_EVALS) return { value: OPAQUE, error: 'references nested too deeply' }
  nested++
  try {
    const e = typeof src === 'string' ? parsed(src) : src
    return { value: ev(e, { scope, steps: 0 }, undefined) }
  } catch (err) {
    // RangeError = stack overflow: treat like any other failure
    return { value: OPAQUE, error: err instanceof Error ? err.message : String(err) }
  } finally {
    nested--
  }
}

/** parse only (for callers that evaluate the same text many times) */
export function tryParse(src: string): Expr | undefined {
  try {
    return parsed(src)
  } catch {
    return undefined
  }
}

function lookup(name: string, st: State, b: Bindings | undefined, attr?: string): Value {
  if (b?.has(name)) {
    const v = b.get(name)!
    return attr === undefined ? v : getAttr(v, attr)
  }
  const v = st.scope.ref(name, attr)
  return v === undefined ? OPAQUE : v
}

function getAttr(v: Value, name: string): Value {
  if (isUnknown(v)) return v
  if (isMap(v)) {
    if (Object.hasOwn(v, name)) return v[name]
    throw new EvalError(`no attribute "${name}"`)
  }
  throw new EvalError(`cannot read .${name} of a ${typeName(v)}`)
}

function getIndex(v: Value, k: Value): Value {
  if (isUnknown(v)) return v
  if (isUnknown(k)) return unknownOf(k)
  if (Array.isArray(v)) {
    const i = toNum(k, 'index')
    if (!Number.isInteger(i) || i < 0 || i >= v.length) throw new EvalError(`index ${i} out of range (${v.length} elements)`)
    return v[i]
  }
  if (isMap(v)) {
    const key = toStr(k, 'key')
    if (Object.hasOwn(v, key)) return v[key]
    throw new EvalError(`no key "${key}"`)
  }
  throw new EvalError(`cannot index a ${typeName(v)}`)
}

function applyOps(v: Value, ops: TraversalOp[], st: State, b: Bindings | undefined): Value {
  for (const op of ops) v = op.k === 'attr' ? getAttr(v, op.name) : getIndex(v, ev(op.key, st, b))
  return v
}

/** iterate a collection the way `for` does: lists by index, maps by sorted key */
function entries(coll: Value): [Value, Value][] {
  if (Array.isArray(coll)) return coll.map((v, i) => [i, v])
  if (isMap(coll)) return sortedKeys(coll).map((k) => [k, coll[k]])
  throw new EvalError(`cannot iterate over a ${typeName(coll)}`)
}

function ev(e: Expr, st: State, b: Bindings | undefined): Value {
  if (++st.steps > MAX_STEPS) throw new EvalError('expression too complex to evaluate')
  switch (e.t) {
    case 'lit':
      return e.v
    case 'tmpl':
      return renderTemplate(e.parts, st, b)
    case 'ref':
      return lookup(e.name, st, b)
    case 'attr':
      if (e.obj.t === 'ref') return lookup(e.obj.name, st, b, e.name)
      return getAttr(ev(e.obj, st, b), e.name)
    case 'index':
      return getIndex(ev(e.obj, st, b), ev(e.key, st, b))
    case 'splat': {
      const src = ev(e.obj, st, b)
      if (isUnknown(src)) return src
      if (src === null) return []
      const list = Array.isArray(src) ? src : [src]
      return list.map((x) => (isUnknown(x) ? x : applyOps(x, e.ops, st, b)))
    }
    case 'call':
      return call(e, st, b)
    case 'unary': {
      const x = ev(e.x, st, b)
      if (isUnknown(x)) return x
      return e.op === '!' ? !toBool(x, 'operand of !') : -toNum(x, 'operand of -')
    }
    case 'bin':
      return binary(e.op, e.a, e.b, st, b)
    case 'cond': {
      const c = ev(e.c, st, b)
      if (isUnknown(c)) return c
      return toBool(c, 'condition') ? ev(e.a, st, b) : ev(e.b, st, b)
    }
    case 'tuple': {
      checkList(e.items.length)
      return e.items.map((x) => ev(x, st, b))
    }
    case 'object': {
      const m = mkMap()
      for (const it of e.items) {
        const k = ev(it.key, st, b)
        if (isUnknown(k)) return k
        m[toStr(k, 'object key')] = ev(it.value, st, b)
      }
      return m
    }
    case 'for':
      return forExpr(e, st, b)
  }
}

function binary(op: string, ea: Expr, eb: Expr, st: State, b: Bindings | undefined): Value {
  const a = ev(ea, st, b)
  if (op === '&&' || op === '||') {
    // short-circuit on a known left side
    if (!isUnknown(a)) {
      const ab = toBool(a, `left side of ${op}`)
      if (op === '&&' && !ab) return false
      if (op === '||' && ab) return true
    }
    const bv = ev(eb, st, b)
    if (isUnknown(a)) {
      if (!isUnknown(bv) && toBool(bv, `right side of ${op}`) === (op === '||')) return op === '||'
      return unknownOf(a, bv)
    }
    if (isUnknown(bv)) return bv
    return toBool(bv, `right side of ${op}`)
  }
  const bv = ev(eb, st, b)
  if (op === '==' || op === '!=') {
    if (findUnknown(a, bv)) return unknownOf(a, bv)
    const eq = deepEqual(a, bv)
    return op === '==' ? eq : !eq
  }
  if (isUnknown(a) || isUnknown(bv)) return unknownOf(a, bv)
  const x = toNum(a, `left side of ${op}`)
  const y = toNum(bv, `right side of ${op}`)
  switch (op) {
    case '<':
      return x < y
    case '<=':
      return x <= y
    case '>':
      return x > y
    case '>=':
      return x >= y
    case '+':
      return x + y
    case '-':
      return x - y
    case '*':
      return x * y
    case '/':
      if (y === 0) throw new EvalError('division by zero')
      return x / y
    case '%':
      if (y === 0) throw new EvalError('division by zero')
      return x % y
  }
  throw new EvalError(`unknown operator ${op}`)
}

function forExpr(e: Extract<Expr, { t: 'for' }>, st: State, b: Bindings | undefined): Value {
  const coll = ev(e.coll, st, b)
  if (isUnknown(coll)) return coll
  const items = entries(coll)
  const list: Value[] = []
  const obj = mkMap()
  let size = 0
  for (const [k, v] of items) {
    const inner: Bindings = new Map(b)
    if (e.k) inner.set(e.k, k)
    inner.set(e.v, v)
    if (e.cond) {
      const c = ev(e.cond, st, inner)
      if (isUnknown(c)) return c
      if (!toBool(c, 'for condition')) continue
    }
    if (e.kind === 'tuple') {
      list.push(ev(e.value, st, inner))
      checkList(list.length)
      continue
    }
    const kv = ev(e.key!, st, inner)
    if (isUnknown(kv)) return kv
    const key = toStr(kv, 'for key')
    const val = ev(e.value, st, inner)
    if (e.group) {
      const cur = obj[key]
      if (Array.isArray(cur)) cur.push(val)
      else obj[key] = [val]
    } else {
      if (Object.hasOwn(obj, key)) throw new EvalError(`duplicate key "${key}" in for expression (use ... to group)`)
      obj[key] = val
    }
    checkList(++size)
  }
  return e.kind === 'tuple' ? list : obj
}

function renderTemplate(parts: TmplPart[], st: State, b: Bindings | undefined): Value {
  let out = ''
  // keep going after an unknown part so the strongest kind wins (sensitive > apply > opaque)
  let unknown: Unknown | undefined
  const mark = (u: Value) => (unknown = unknown === undefined ? unknownOf(u) : unknownOf(unknown, u))
  const walk = (ps: TmplPart[], bb: Bindings | undefined) => {
    for (const p of ps) {
      if (unknown?.sensitive) return
      if (typeof p === 'string') out += p
      else if (p.t === 'interp') {
        const v = ev(p.e, st, bb)
        if (findUnknown(v)) mark(v)
        else if (unknown === undefined) out += toStr(v, 'interpolated value')
      } else if (p.t === 'if') {
        const c = ev(p.c, st, bb)
        if (isUnknown(c)) mark(c)
        else walk(toBool(c, 'template condition') ? p.then : p.else, bb)
      } else {
        const coll = ev(p.coll, st, bb)
        if (isUnknown(coll)) {
          mark(coll)
          continue
        }
        for (const [k, v] of entries(coll)) {
          const inner: Bindings = new Map(bb)
          if (p.k) inner.set(p.k, k)
          inner.set(p.v, v)
          walk(p.body, inner)
        }
      }
      checkStr(out)
    }
  }
  walk(parts, b)
  return unknown ?? out
}

function call(e: Extract<Expr, { t: 'call' }>, st: State, b: Bindings | undefined): Value {
  // try / can see errors of their arguments, so they evaluate them themselves
  if (e.name === 'try') {
    for (const a of e.args) {
      try {
        return ev(a, st, b)
      } catch (err) {
        if (!(err instanceof EvalError) || st.steps > MAX_STEPS) throw err
      }
    }
    throw new EvalError('no argument of try() could be evaluated')
  }
  if (e.name === 'can') {
    if (e.args.length !== 1) throw new EvalError('can() takes one argument')
    try {
      const v = ev(e.args[0], st, b)
      return isUnknown(v) ? v : true
    } catch (err) {
      if (!(err instanceof EvalError) || st.steps > MAX_STEPS) throw err
      return false
    }
  }
  let args = e.args.map((a) => ev(a, st, b))
  if (e.expand) {
    const last = args[args.length - 1]
    if (isUnknown(last)) return last
    if (!Array.isArray(last)) throw new EvalError('only a list can be expanded with ...')
    args = [...args.slice(0, -1), ...last]
  }
  // unknown function (provider functions, file(), timestamp() …): unknown, never an error
  if (!Object.hasOwn(FUNCTIONS, e.name)) return OPAQUE
  const f = FUNCTIONS[e.name]
  if (args.length < f.min || (f.max !== undefined && args.length > f.max)) throw new EvalError(`${e.name}() takes ${f.max === f.min ? f.min : `${f.min}…${f.max ?? 'n'}`} arguments, got ${args.length}`)
  // a function only sees fully-known top-level arguments unless it handles unknowns itself
  if (!f.unknownOk) {
    const u = args.find(isUnknown)
    if (u) return unknownOf(...args.filter(isUnknown))
  }
  const r = f.fn(args)
  if (typeof r === 'string') checkStr(r)
  else if (Array.isArray(r)) checkList(r.length)
  return r
}
