/**
 * The Terraform / OpenTofu built-in functions the evaluator understands. Anything not
 * listed here (file(), templatefile(), timestamp(), uuid(), provider functions …)
 * evaluates to unknown. Every function is pure; inputs and outputs are size-capped.
 */
import {
  EvalError,
  LIMITS,
  OPAQUE,
  SENSITIVE,
  checkList,
  cmpStr,
  deepEqual,
  findUnknown,
  isMap,
  isUnknown,
  mkMap,
  numStr,
  sortedKeys,
  toBool,
  toNum,
  toStr,
  typeName,
  unknownOf,
  type VMap,
  type Value,
} from './value'

export interface Fn {
  min: number
  max?: number
  /** the function deals with unknown arguments itself (otherwise any unknown argument → unknown) */
  unknownOk?: boolean
  fn: (args: Value[]) => Value
}

const list = (v: Value, what: string): Value[] => {
  if (Array.isArray(v)) return v
  throw new EvalError(`${what} must be a list, got ${typeName(v)}`)
}
const map = (v: Value, what: string): VMap => {
  if (isMap(v)) return v
  throw new EvalError(`${what} must be a map, got ${typeName(v)}`)
}
const int = (v: Value, what: string) => {
  const n = toNum(v, what)
  if (!Number.isInteger(n)) throw new EvalError(`${what} must be a whole number`)
  return n
}
/** throws the unknown (caught below) when a collection holds unknown elements we'd need to read */
class HasUnknown {
  v: Value
  constructor(v: Value) {
    this.v = v
  }
}
const known = <T extends Value>(v: T): T => {
  const u = findUnknown(v)
  if (u) throw new HasUnknown(u)
  return v
}
const codePoints = (s: string) => Array.from(s)

// ------------------------------------------------------------------ IP / CIDR

interface Cidr {
  ip: bigint
  bits: 32 | 128
  prefix: number
}

function parseIp(s: string): { ip: bigint; bits: 32 | 128 } {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) {
    const p = s.split('.').map(Number)
    if (p.some((x) => x > 255)) throw new EvalError(`invalid IP address "${s}"`)
    return { ip: p.reduce((a, x) => (a << 8n) | BigInt(x), 0n), bits: 32 }
  }
  if (/^[0-9a-fA-F:]+$/.test(s) && s.includes(':')) {
    const halves = s.split('::')
    if (halves.length > 2) throw new EvalError(`invalid IP address "${s}"`)
    const head = halves[0] ? halves[0].split(':') : []
    const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
    const fill = halves.length === 2 ? 8 - head.length - tail.length : 0
    const groups = [...head, ...Array(Math.max(0, fill)).fill('0'), ...tail]
    if (groups.length !== 8 || groups.some((g) => !/^[0-9a-fA-F]{1,4}$/.test(g))) throw new EvalError(`invalid IP address "${s}"`)
    return { ip: groups.reduce((a, g) => (a << 16n) | BigInt(parseInt(g, 16)), 0n), bits: 128 }
  }
  throw new EvalError(`invalid IP address "${s}"`)
}

function parseCidr(s: string): Cidr {
  const m = /^([^/]+)\/(\d{1,3})$/.exec(s.trim())
  if (!m) throw new EvalError(`invalid CIDR "${s}"`)
  const { ip, bits } = parseIp(m[1])
  const prefix = Number(m[2])
  if (prefix > bits) throw new EvalError(`invalid CIDR "${s}"`)
  return { ip, bits, prefix }
}

function formatIp(ip: bigint, bits: 32 | 128): string {
  if (bits === 32) return [24n, 16n, 8n, 0n].map((sh) => String((ip >> sh) & 255n)).join('.')
  const g: number[] = []
  for (let i = 7; i >= 0; i--) g.push(Number((ip >> BigInt(i * 16)) & 0xffffn))
  // RFC 5952: compress the longest run (≥ 2) of zero groups
  let best = -1
  let bestLen = 1
  for (let i = 0; i < 8; ) {
    if (g[i] !== 0) {
      i++
      continue
    }
    let j = i
    while (j < 8 && g[j] === 0) j++
    if (j - i > bestLen) {
      best = i
      bestLen = j - i
    }
    i = j
  }
  const hex = g.map((x) => x.toString(16))
  if (best === -1) return hex.join(':')
  return `${hex.slice(0, best).join(':')}::${hex.slice(best + bestLen).join(':')}`
}

const network = (c: Cidr) => {
  const host = BigInt(c.bits - c.prefix)
  return (c.ip >> host) << host
}

function cidrsubnet(prefix: string, newbits: number, netnum: number): string {
  const c = parseCidr(prefix)
  const np = c.prefix + newbits
  if (newbits < 0 || np > c.bits) throw new EvalError(`cannot add ${newbits} bits to /${c.prefix}`)
  if (netnum < 0 || BigInt(netnum) >= 1n << BigInt(newbits)) throw new EvalError(`netnum ${netnum} does not fit in ${newbits} bits`)
  const ip = network(c) | (BigInt(netnum) << BigInt(c.bits - np))
  return `${formatIp(ip, c.bits)}/${np}`
}

function cidrhost(prefix: string, hostnum: number): string {
  const c = parseCidr(prefix)
  const hostBits = BigInt(c.bits - c.prefix)
  const size = 1n << hostBits
  let h = BigInt(hostnum)
  if (h < 0n) h += size
  if (h < 0n || h >= size) throw new EvalError(`host number ${hostnum} does not fit in /${c.prefix}`)
  return formatIp(network(c) | h, c.bits)
}

function cidrnetmask(prefix: string): string {
  const c = parseCidr(prefix)
  if (c.bits !== 32) throw new EvalError('cidrnetmask only supports IPv4')
  const mask = ((1n << 32n) - 1n) ^ ((1n << BigInt(32 - c.prefix)) - 1n)
  return formatIp(mask, 32)
}

// ------------------------------------------------------------------ format / json

function jsonText(v: Value): string {
  known(v)
  const walk = (x: Value): string => {
    if (x === null) return 'null'
    if (typeof x === 'string') return JSON.stringify(x).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
    if (typeof x === 'number') return numStr(x)
    if (typeof x === 'boolean') return String(x)
    if (Array.isArray(x)) return `[${x.map(walk).join(',')}]`
    if (isMap(x)) return `{${sortedKeys(x).map((k) => `${walk(k)}:${walk(x[k])}`).join(',')}}`
    return 'null'
  }
  return walk(v)
}

function fromJson(x: unknown, depth = 0): Value {
  if (depth > 100) throw new EvalError('JSON nested too deeply')
  if (x === null || typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean') return x
  if (Array.isArray(x)) {
    checkList(x.length)
    return x.map((y) => fromJson(y, depth + 1))
  }
  if (typeof x === 'object') return mkMap(Object.entries(x as Record<string, unknown>).map(([k, y]) => [k, fromJson(y, depth + 1)]))
  return null
}

function format(fmt: string, args: Value[]): string {
  let next = 0
  return fmt.replace(/%(?:\[(\d+)\])?([-+# 0]*)(\d+)?(?:\.(\d+))?([a-zA-Z%])/g, (_m, idx: string | undefined, flags: string, width: string | undefined, prec: string | undefined, verb: string) => {
    if (verb === '%') return '%'
    const i = idx ? Number(idx) - 1 : next
    next = i + 1
    if (i < 0 || i >= args.length) throw new EvalError(`format: not enough arguments for "${fmt}"`)
    const a = known(args[i])
    let s: string
    switch (verb) {
      case 'v':
        s = typeof a === 'string' ? a : a === null ? 'null' : Array.isArray(a) || isMap(a) ? jsonText(a) : toStr(a)
        break
      case 's':
        s = toStr(a, 'format argument')
        break
      case 'q':
        s = JSON.stringify(toStr(a, 'format argument'))
        break
      case 't':
        s = String(toBool(a, 'format argument'))
        break
      case 'd':
        s = numStr(int(a, 'format argument'))
        if (flags.includes('+') && !s.startsWith('-')) s = '+' + s
        break
      case 'f':
      case 'F':
        s = toNum(a, 'format argument').toFixed(prec !== undefined ? Number(prec) : 6)
        break
      case 'e':
      case 'E':
        s = toNum(a, 'format argument').toExponential(prec !== undefined ? Number(prec) : 6)
        if (verb === 'E') s = s.toUpperCase()
        break
      case 'g':
      case 'G':
        s = numStr(toNum(a, 'format argument'))
        break
      case 'x':
      case 'X':
      case 'o':
      case 'b':
        s = int(a, 'format argument').toString(verb === 'o' ? 8 : verb === 'b' ? 2 : 16)
        if (verb === 'X') s = s.toUpperCase()
        break
      default:
        throw new EvalError(`format: unsupported verb %${verb}`)
    }
    const w = width ? Number(width) : 0
    if (s.length < w) {
      if (flags.includes('-')) s = s.padEnd(w)
      else if (flags.includes('0') && /[dfFeExXob]/.test(verb)) s = s.startsWith('-') ? '-' + s.slice(1).padStart(w - 1, '0') : s.padStart(w, '0')
      else s = s.padStart(w)
    }
    return s
  })
}

function toSetLike(v: Value[]): Value[] {
  known(v)
  const allNum = v.every((x) => typeof x === 'number')
  const conv = allNum ? v : v.map((x) => (typeof x === 'number' || typeof x === 'boolean' ? toStr(x) : x))
  const out: Value[] = []
  for (const x of conv) if (!out.some((y) => deepEqual(x, y))) out.push(x)
  if (allNum) out.sort((a, b) => (a as number) - (b as number))
  else if (out.every((x) => typeof x === 'string')) out.sort((a, b) => cmpStr(a as string, b as string))
  return out
}

function utf8Base64(s: string) {
  const bytes = new TextEncoder().encode(s)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

// ------------------------------------------------------------------ table

const F: Record<string, Fn> = {
  length: {
    min: 1,
    max: 1,
    fn: ([v]) => {
      if (typeof v === 'string') return codePoints(v).length
      if (Array.isArray(v)) return v.length
      if (isMap(v)) return Object.keys(v).length
      throw new EvalError(`length() of a ${typeName(v)}`)
    },
  },
  lookup: {
    min: 2,
    max: 3,
    unknownOk: true,
    fn: ([m, k, d]) => {
      if (isUnknown(m) || isUnknown(k)) return unknownOf(m, k)
      const key = toStr(k, 'key')
      const mm = map(m, 'lookup() map')
      if (Object.hasOwn(mm, key)) return mm[key]
      if (d !== undefined) return d
      throw new EvalError(`lookup(): no key "${key}"`)
    },
  },
  element: {
    min: 2,
    max: 2,
    fn: ([l, i]) => {
      const xs = list(l, 'element() list')
      const n = int(i, 'element() index')
      if (!xs.length) throw new EvalError('element() of an empty list')
      if (n < 0) throw new EvalError('element() index must not be negative')
      return xs[n % xs.length]
    },
  },
  concat: { min: 0, fn: (args) => args.flatMap((a, i) => list(a, `concat() argument ${i + 1}`)) },
  merge: {
    min: 0,
    fn: (args) => {
      const out = mkMap()
      for (const a of args) {
        if (a === null) continue
        for (const [k, v] of Object.entries(map(a, 'merge() argument'))) out[k] = v
      }
      return out
    },
  },
  keys: { min: 1, max: 1, fn: ([m]) => sortedKeys(map(m, 'keys() argument')) },
  values: {
    min: 1,
    max: 1,
    fn: ([m]) => {
      const mm = map(m, 'values() argument')
      return sortedKeys(mm).map((k) => mm[k])
    },
  },
  contains: {
    min: 2,
    max: 2,
    fn: ([l, v]) => {
      const xs = list(l, 'contains() list')
      if (xs.some((x) => deepEqual(x, v))) return true
      return findUnknown(xs, v) ? unknownOf(xs, v) : false
    },
  },
  coalesce: {
    min: 1,
    unknownOk: true,
    fn: (args) => {
      for (const a of args) {
        if (isUnknown(a)) return a
        if (a === null || a === '') continue
        return a
      }
      throw new EvalError('coalesce(): no non-null, non-empty argument')
    },
  },
  coalescelist: {
    min: 1,
    unknownOk: true,
    fn: (args) => {
      for (const a of args) {
        if (isUnknown(a)) return a
        if (list(a, 'coalescelist() argument').length) return a
      }
      throw new EvalError('coalescelist(): every list is empty')
    },
  },
  compact: { min: 1, max: 1, fn: ([l]) => known(list(l, 'compact() list')).filter((x) => x !== null && x !== '').map((x) => toStr(x)) },
  distinct: {
    min: 1,
    max: 1,
    fn: ([l]) => {
      const out: Value[] = []
      for (const x of known(list(l, 'distinct() list'))) if (!out.some((y) => deepEqual(x, y))) out.push(x)
      return out
    },
  },
  flatten: {
    min: 1,
    max: 1,
    fn: ([l]) => {
      const out: Value[] = []
      const walk = (xs: Value[], depth: number) => {
        if (depth > 100) throw new EvalError('flatten(): nested too deeply')
        for (const x of xs) {
          if (isUnknown(x)) throw new HasUnknown(x)
          if (Array.isArray(x)) walk(x, depth + 1)
          else out.push(x)
          checkList(out.length)
        }
      }
      walk(list(l, 'flatten() list'), 0)
      return out
    },
  },
  join: {
    min: 2,
    fn: ([sep, ...ls]) => {
      const parts = ls.flatMap((l) => known(list(l, 'join() list')).map((x) => toStr(x, 'join() element')))
      return parts.join(toStr(sep, 'join() separator'))
    },
  },
  split: { min: 2, max: 2, fn: ([sep, s]) => toStr(s, 'split() string').split(toStr(sep, 'split() separator')) },
  format: { min: 1, fn: ([f, ...rest]) => format(toStr(f, 'format string'), rest) },
  formatlist: {
    min: 1,
    fn: ([f, ...rest]) => {
      const fmt = toStr(f, 'format string')
      const lens = rest.filter(Array.isArray).map((x) => x.length)
      if (!lens.length) return [format(fmt, rest)]
      if (lens.some((n) => n !== lens[0])) throw new EvalError('formatlist(): lists must have the same length')
      return Array.from({ length: lens[0] }, (_, i) => format(fmt, rest.map((x) => (Array.isArray(x) ? x[i] : x))))
    },
  },
  lower: { min: 1, max: 1, fn: ([s]) => toStr(s).toLowerCase() },
  upper: { min: 1, max: 1, fn: ([s]) => toStr(s).toUpperCase() },
  title: { min: 1, max: 1, fn: ([s]) => toStr(s).replace(/(^|[^\p{L}\p{N}])(\p{L})/gu, (_m, a: string, b: string) => a + b.toUpperCase()) },
  trimspace: { min: 1, max: 1, fn: ([s]) => toStr(s).trim() },
  chomp: { min: 1, max: 1, fn: ([s]) => toStr(s).replace(/(\r\n|\n|\r)+$/, '') },
  trim: {
    min: 2,
    max: 2,
    fn: ([s, cut]) => {
      const set = new Set(codePoints(toStr(cut)))
      const cs = codePoints(toStr(s))
      let a = 0
      let b = cs.length
      while (a < b && set.has(cs[a])) a++
      while (b > a && set.has(cs[b - 1])) b--
      return cs.slice(a, b).join('')
    },
  },
  trimprefix: { min: 2, max: 2, fn: ([s, p]) => (toStr(s).startsWith(toStr(p)) ? toStr(s).slice(toStr(p).length) : toStr(s)) },
  trimsuffix: { min: 2, max: 2, fn: ([s, p]) => (toStr(p) && toStr(s).endsWith(toStr(p)) ? toStr(s).slice(0, -toStr(p).length) : toStr(s)) },
  replace: {
    min: 3,
    max: 3,
    fn: ([s, sub, rep]) => {
      const needle = toStr(sub)
      // /regex/ replacement uses RE2 syntax in Terraform; not evaluated here
      if (needle.length > 1 && needle.startsWith('/') && needle.endsWith('/')) return OPAQUE
      if (!needle) return toStr(s)
      return toStr(s).split(needle).join(toStr(rep))
    },
  },
  substr: {
    min: 3,
    max: 3,
    fn: ([s, off, len]) => {
      const cs = codePoints(toStr(s))
      let o = int(off, 'substr() offset')
      let n = int(len, 'substr() length')
      if (o < 0) o = Math.max(0, cs.length + o)
      if (o > cs.length) throw new EvalError('substr(): offset beyond the end of the string')
      if (n < 0) n = cs.length - o
      return cs.slice(o, o + n).join('')
    },
  },
  strrev: { min: 1, max: 1, fn: ([s]) => codePoints(toStr(s)).reverse().join('') },
  startswith: { min: 2, max: 2, fn: ([s, p]) => toStr(s).startsWith(toStr(p)) },
  endswith: { min: 2, max: 2, fn: ([s, p]) => toStr(s).endsWith(toStr(p)) },
  min: { min: 1, fn: (args) => Math.min(...args.map((a) => toNum(a, 'min() argument'))) },
  max: { min: 1, fn: (args) => Math.max(...args.map((a) => toNum(a, 'max() argument'))) },
  sum: {
    min: 1,
    max: 1,
    fn: ([l]) => {
      const xs = known(list(l, 'sum() list'))
      if (!xs.length) throw new EvalError('sum() of an empty list')
      return xs.reduce<number>((a, x) => a + toNum(x, 'sum() element'), 0)
    },
  },
  abs: { min: 1, max: 1, fn: ([n]) => Math.abs(toNum(n)) },
  ceil: { min: 1, max: 1, fn: ([n]) => Math.ceil(toNum(n)) },
  floor: { min: 1, max: 1, fn: ([n]) => Math.floor(toNum(n)) },
  signum: { min: 1, max: 1, fn: ([n]) => Math.sign(toNum(n)) },
  pow: { min: 2, max: 2, fn: ([a, b]) => Math.pow(toNum(a), toNum(b)) },
  parseint: {
    min: 2,
    max: 2,
    fn: ([s, base]) => {
      const b = int(base, 'parseint() base')
      const t = toStr(s)
      if (b < 2 || b > 62 || !/^-?[0-9a-zA-Z]+$/.test(t)) throw new EvalError('parseint(): invalid number')
      const n = parseInt(t, b)
      if (Number.isNaN(n)) throw new EvalError('parseint(): invalid number')
      return n
    },
  },
  range: {
    min: 1,
    max: 3,
    fn: (args) => {
      const ns = args.map((a) => toNum(a, 'range() argument'))
      const [start, limit, step] = ns.length === 1 ? [0, ns[0], 1] : [ns[0], ns[1], ns[2] ?? (ns[1] >= ns[0] ? 1 : -1)]
      if (step === 0) throw new EvalError('range(): step must not be 0')
      const count = Math.max(0, Math.ceil((limit - start) / step))
      if (count > LIMITS.list) throw new EvalError(`range(): more than ${LIMITS.list} elements`)
      return Array.from({ length: count }, (_, i) => start + i * step)
    },
  },
  toset: { min: 1, max: 1, fn: ([l]) => toSetLike(list(l, 'toset() argument')) },
  tolist: { min: 1, max: 1, fn: ([l]) => list(l, 'tolist() argument') },
  tomap: { min: 1, max: 1, fn: ([m]) => map(m, 'tomap() argument') },
  tonumber: { min: 1, max: 1, fn: ([v]) => (v === null ? null : toNum(v)) },
  tostring: { min: 1, max: 1, fn: ([v]) => (v === null ? null : toStr(v)) },
  tobool: { min: 1, max: 1, fn: ([v]) => (v === null ? null : toBool(v)) },
  jsonencode: { min: 1, max: 1, unknownOk: true, fn: ([v]) => jsonText(v) },
  jsondecode: {
    min: 1,
    max: 1,
    fn: ([s]) => {
      try {
        return fromJson(JSON.parse(toStr(s)))
      } catch (e) {
        if (e instanceof EvalError) throw e
        throw new EvalError('jsondecode(): invalid JSON')
      }
    },
  },
  base64encode: { min: 1, max: 1, fn: ([s]) => utf8Base64(toStr(s)) },
  cidrsubnet: { min: 3, max: 3, fn: ([p, nb, nn]) => cidrsubnet(toStr(p), int(nb, 'newbits'), int(nn, 'netnum')) },
  cidrhost: { min: 2, max: 2, fn: ([p, h]) => cidrhost(toStr(p), int(h, 'hostnum')) },
  cidrnetmask: { min: 1, max: 1, fn: ([p]) => cidrnetmask(toStr(p)) },
  zipmap: {
    min: 2,
    max: 2,
    fn: ([k, v]) => {
      const ks = known(list(k, 'zipmap() keys'))
      const vs = list(v, 'zipmap() values')
      if (ks.length !== vs.length) throw new EvalError('zipmap(): keys and values must have the same length')
      return mkMap(ks.map((x, i) => [toStr(x, 'zipmap() key'), vs[i]]))
    },
  },
  slice: {
    min: 3,
    max: 3,
    fn: ([l, s, e]) => {
      const xs = list(l, 'slice() list')
      const a = int(s, 'slice() start')
      const b = int(e, 'slice() end')
      if (a < 0 || b > xs.length || a > b) throw new EvalError(`slice(): invalid range ${a}..${b} of ${xs.length} elements`)
      return xs.slice(a, b)
    },
  },
  sort: { min: 1, max: 1, fn: ([l]) => known(list(l, 'sort() list')).map((x) => toStr(x, 'sort() element')).sort(cmpStr) },
  reverse: { min: 1, max: 1, fn: ([l]) => [...list(l, 'reverse() list')].reverse() },
  index: {
    min: 2,
    max: 2,
    fn: ([l, v]) => {
      const i = known(list(l, 'index() list')).findIndex((x) => deepEqual(x, v))
      if (i === -1) throw new EvalError('index(): value not in list')
      return i
    },
  },
  one: {
    min: 1,
    max: 1,
    fn: ([l]) => {
      const xs = list(l, 'one() argument')
      if (xs.length > 1) throw new EvalError('one(): more than one element')
      return xs.length ? xs[0] : null
    },
  },
  chunklist: {
    min: 2,
    max: 2,
    fn: ([l, n]) => {
      const xs = list(l, 'chunklist() list')
      const size = int(n, 'chunklist() size')
      if (size < 0) throw new EvalError('chunklist(): size must not be negative')
      if (size === 0) return [xs]
      const out: Value[] = []
      for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size))
      return out
    },
  },
  alltrue: { min: 1, max: 1, fn: ([l]) => known(list(l, 'alltrue() list')).every((x) => toBool(x)) },
  anytrue: { min: 1, max: 1, fn: ([l]) => known(list(l, 'anytrue() list')).some((x) => toBool(x)) },
  sensitive: { min: 1, max: 1, unknownOk: true, fn: () => SENSITIVE },
  // the real value of a sensitive input is never available here
  nonsensitive: { min: 1, max: 1, unknownOk: true, fn: ([v]) => (isUnknown(v) ? (v.sensitive ? OPAQUE : v) : v) },
}

/** wrap every function: a collection with an unknown element that must be read → unknown result */
export const FUNCTIONS: Record<string, Fn> = Object.fromEntries(
  Object.entries(F).map(([name, f]) => [
    name,
    {
      ...f,
      fn: (args: Value[]) => {
        try {
          return f.fn(args)
        } catch (e) {
          if (e instanceof HasUnknown) return unknownOf(e.v)
          throw e
        }
      },
    },
  ]),
)
