/**
 * Values produced by the HCL evaluator. Lists, tuples and sets are arrays; maps and
 * objects are null-prototype records. `Unknown` stands for a value we can't show; it
 * propagates through every operation that needs the value. Three flavours:
 * - `apply`: only known during apply (resource attributes, data sources) → UNKNOWN
 * - `sensitive`: exists but must never be shown (sensitive variables / outputs) → SENSITIVE
 * - `opaque`: not evaluated here (unset variable, file(), an error …) → OPAQUE
 * When several meet, sensitive wins, then apply.
 */

export type UnknownKind = 'apply' | 'sensitive' | 'opaque'

export class Unknown {
  readonly kind: UnknownKind
  constructor(kind: UnknownKind) {
    this.kind = kind
  }
  get sensitive() {
    return this.kind === 'sensitive'
  }
}

export const UNKNOWN = new Unknown('apply')
/** a value that exists but must never be shown (sensitive variables / outputs) */
export const SENSITIVE = new Unknown('sensitive')
/** a value this evaluator can't produce (unset input, unsupported function, an error) */
export const OPAQUE = new Unknown('opaque')

export type VMap = { [k: string]: Value }
export type Value = null | boolean | number | string | Value[] | VMap | Unknown

/** limits that keep evaluation bounded */
export const LIMITS = { list: 10_000, string: 1_000_000 }

/** a failed evaluation (type error, missing key, limit hit…); `try()` / `can()` catch it */
export class EvalError extends Error {}

export const isUnknown = (v: Value): v is Unknown => v instanceof Unknown
export const isList = (v: Value): v is Value[] => Array.isArray(v)
export const isMap = (v: Value): v is VMap => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Unknown)

export function mkMap(entries?: Iterable<[string, Value]>): VMap {
  const m = Object.create(null) as VMap
  if (entries) for (const [k, v] of entries) m[k] = v
  return m
}

/** map keys in the order Terraform iterates them (lexical) */
export const sortedKeys = (m: VMap) => Object.keys(m).sort(cmpStr)

/** byte-wise string order like Go (not locale order) */
export const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const RANK: Record<UnknownKind, number> = { sensitive: 2, apply: 1, opaque: 0 }

/** the strongest unknown nested anywhere in `vals` (sensitive > apply > opaque), else undefined */
export function findUnknown(...vals: Value[]): Unknown | undefined {
  let found: Unknown | undefined
  const stack = [...vals]
  let guard = 0
  while (stack.length) {
    if (++guard > 200_000) return found ?? OPAQUE
    const v = stack.pop()!
    if (v instanceof Unknown) {
      if (v.sensitive) return v
      if (!found || RANK[v.kind] > RANK[found.kind]) found = v
    } else if (Array.isArray(v)) stack.push(...v)
    else if (isMap(v)) for (const k in v) stack.push(v[k])
  }
  return found
}

/** whole value known (no unknown anywhere inside) */
export const isKnown = (v: Value) => !findUnknown(v)

/** unknown result of an operation on `vals`: the strongest unknown among them */
export const unknownOf = (...vals: Value[]): Unknown => findUnknown(...vals) ?? OPAQUE

export function typeName(v: Value): string {
  if (v === null) return 'null'
  if (typeof v === 'boolean') return 'bool'
  if (typeof v === 'number') return 'number'
  if (typeof v === 'string') return 'string'
  if (Array.isArray(v)) return 'list'
  if (v instanceof Unknown) return 'unknown'
  return 'object'
}

export const numStr = (n: number) => (Number.isInteger(n) && Math.abs(n) < 1e21 ? n.toFixed(0) : String(n))

/** primitive → string the way HCL converts it (templates, tostring, join …) */
export function toStr(v: Value, what = 'value'): string {
  if (typeof v === 'string') return v
  if (typeof v === 'number') return numStr(v)
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  if (v === null) throw new EvalError(`${what} is null`)
  throw new EvalError(`${what} must be a string, got ${typeName(v)}`)
}

export function toNum(v: Value, what = 'value'): number {
  if (typeof v === 'number') return v
  if (typeof v === 'string' && /^\s*-?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/.test(v)) return Number(v)
  throw new EvalError(`${what} must be a number, got ${typeName(v)}`)
}

export function toBool(v: Value, what = 'value'): boolean {
  if (typeof v === 'boolean') return v
  if (v === 'true') return true
  if (v === 'false') return false
  throw new EvalError(`${what} must be a bool, got ${typeName(v)}`)
}

export function deepEqual(a: Value, b: Value): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]))
  if (isMap(a) && isMap(b)) {
    const ka = Object.keys(a)
    return ka.length === Object.keys(b).length && ka.every((k) => k in b && deepEqual(a[k], b[k]))
  }
  return false
}

export function checkList(n: number) {
  if (n > LIMITS.list) throw new EvalError(`collection too large (more than ${LIMITS.list} elements)`)
}

export function checkStr(s: string) {
  if (s.length > LIMITS.string) throw new EvalError('string too long')
  return s
}

const quote = (s: string) => JSON.stringify(s)

export const UNKNOWN_TEXT: Record<UnknownKind, string> = { apply: '(known after apply)', sensitive: '(sensitive)', opaque: '(not evaluated)' }

/**
 * Short readable text for the UI: strings unquoted at the top level, collections in HCL
 * syntax, unknowns as "(known after apply)" / "(sensitive)".
 */
export function showValue(v: Value, max = 160): string {
  let out = ''
  const stop = () => out.length > max
  const walk = (x: Value, top: boolean) => {
    if (stop()) return
    if (x instanceof Unknown) out += UNKNOWN_TEXT[x.kind]
    else if (x === null) out += 'null'
    else if (typeof x === 'string') out += top ? x : quote(x)
    else if (typeof x === 'number') out += numStr(x)
    else if (typeof x === 'boolean') out += String(x)
    else if (Array.isArray(x)) {
      out += '['
      x.forEach((y, i) => {
        if (i) out += ', '
        walk(y, false)
      })
      out += ']'
    } else {
      const keys = sortedKeys(x)
      if (!keys.length) {
        out += '{}'
        return
      }
      out += '{ '
      keys.forEach((k, i) => {
        if (i) out += ', '
        out += (/^[A-Za-z_][\w-]*$/.test(k) ? k : quote(k)) + ' = '
        walk(x[k], false)
      })
      out += ' }'
    }
  }
  walk(v, true)
  return out.length > max ? out.slice(0, max - 1) + '…' : out
}

/** the value written back as an HCL literal expression (only for fully known values) */
export function hclLiteral(v: Value, max = 4000): string | undefined {
  if (!isKnown(v)) return undefined
  let out = ''
  const walk = (x: Value) => {
    if (out.length > max) return
    if (x === null) out += 'null'
    else if (typeof x === 'string') out += quote(x)
    else if (typeof x === 'number') out += numStr(x)
    else if (typeof x === 'boolean') out += String(x)
    else if (Array.isArray(x)) {
      out += '['
      x.forEach((y, i) => {
        if (i) out += ', '
        walk(y)
      })
      out += ']'
    } else if (isMap(x)) {
      out += '{'
      sortedKeys(x).forEach((k, i) => {
        out += `${i ? ',' : ''} ${quote(k)} = `
        walk(x[k])
      })
      out += ' }'
    }
  }
  walk(v)
  return out.length > max ? undefined : out
}

/** instance key in Terraform address syntax: [0] / ["a"] */
export const instanceKey = (k: number | string) => (typeof k === 'number' ? `[${k}]` : `[${quote(k)}]`)
