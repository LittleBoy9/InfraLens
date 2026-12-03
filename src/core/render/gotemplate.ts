/**
 * A small Go `text/template` engine with the Sprig / Helm functions charts use most.
 * Best effort: enough to render typical charts in the browser, never a crash —
 * every problem is a `TemplateError` with the file and line it happened at.
 *
 * Syntax: `{{ }}` actions with `{{-` / `-}}` trim markers, `{{/* comments *\/}}`,
 * fields (`.Values.a.b`), `$` and variables (`$x :=`, `$x =`), pipelines,
 * parenthesised sub-pipelines (with `.field` chains), `if / else if / else / end`,
 * `range` (lists, maps in key order, ints; `$i, $v :=`; `break` / `continue`),
 * `with / else with`, `define` / `template` / `block`.
 */
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { b64decode, b64encode, isObj, sha256, type Obj } from './common'

export class TemplateError extends Error {
  file: string
  line: number
  constructor(message: string, file: string, line: number) {
    super(message)
    this.file = file
    this.line = line
  }
}

// ------------------------------------------------------------------ AST

type Arg =
  | { t: 'field'; path: string[] }
  | { t: 'var'; name: string; path: string[] }
  | { t: 'ident'; name: string }
  | { t: 'lit'; value: unknown }
  | { t: 'pipe'; pipe: Pipe; path: string[] }
interface Cmd {
  args: Arg[]
}
interface Pipe {
  decl: string[]
  assign: boolean
  cmds: Cmd[]
}
interface BlockNode {
  t: 'if' | 'with' | 'range'
  pipe: Pipe
  list: Node[]
  elseList?: Node[]
  line: number
}
type Node =
  | { t: 'text'; text: string }
  | { t: 'action'; pipe: Pipe; line: number }
  | BlockNode
  | { t: 'template'; name: string; pipe?: Pipe; line: number }
  | { t: 'break' | 'continue'; line: number }

export interface Define {
  nodes: Node[]
  file: string
}

/** parsed template: its top-level nodes and the `define`s it contains */
export interface Parsed {
  file: string
  nodes: Node[]
  defines: Map<string, Define>
}

// ------------------------------------------------------------------ lexer

interface Item {
  kind: 'text' | 'action'
  text: string
  line: number
}

/** split into text and actions; applies trim markers; drops comments */
function lex(src: string, file: string): Item[] {
  const items: Item[] = []
  let i = 0
  let line = 1
  const lineAt = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (src.charCodeAt(k) === 10) line++
  }
  let trimNext = false
  while (i < src.length) {
    const open = src.indexOf('{{', i)
    let text = src.slice(i, open < 0 ? src.length : open)
    if (trimNext) text = text.replace(/^\s+/, '')
    trimNext = false
    if (open < 0) {
      if (text) items.push({ kind: 'text', text, line })
      break
    }
    const startLine = line
    lineAt(i, open)
    let j = open + 2
    const trimLeft = src[j] === '-' && /[\s]/.test(src[j + 1] ?? '')
    if (trimLeft) {
      text = text.replace(/\s+$/, '')
      j += 1
    }
    if (text) items.push({ kind: 'text', text, line: startLine })
    // find the closing }} outside strings and comments
    let k = j
    let close = -1
    while (k < src.length) {
      const c = src[k]
      if (c === '"' || c === "'") {
        k++
        while (k < src.length && src[k] !== c) {
          if (src[k] === '\\') k++
          if (src[k] === '\n') break
          k++
        }
        k++
      } else if (c === '`') {
        const end = src.indexOf('`', k + 1)
        k = end < 0 ? src.length : end + 1
      } else if (c === '/' && src[k + 1] === '*') {
        const end = src.indexOf('*/', k + 2)
        k = end < 0 ? src.length : end + 2
      } else if (c === '}' && src[k + 1] === '}') {
        close = k
        break
      } else k++
    }
    const actionLine = line
    if (close < 0) throw new TemplateError('unclosed action: "{{" without "}}"', file, actionLine)
    let body = src.slice(j, close)
    const trimRight = /\s-$/.test(body)
    if (trimRight) body = body.slice(0, -1)
    lineAt(open, close + 2)
    i = close + 2
    trimNext = trimRight
    const inner = body.trim()
    if (inner.startsWith('/*')) {
      if (!inner.endsWith('*/')) throw new TemplateError('unclosed comment', file, actionLine)
      continue
    }
    items.push({ kind: 'action', text: body, line: actionLine })
  }
  return items
}

type TokKind = 'str' | 'num' | 'bool' | 'nil' | 'field' | 'var' | 'ident' | '(' | ')' | '|' | ':=' | '=' | ','
interface Tok {
  k: TokKind
  v?: unknown
  path?: string[]
  /** whitespace before this token */
  sp: boolean
}

function unquote(s: string, file: string, line: number): string {
  // Go string escapes are close enough to JSON's; \x.. and \' need help
  const fixed = s
    .slice(1, -1)
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => `\\u00${h}`)
    .replace(/\\'/g, "'")
    .replace(/\\a/g, '\\u0007')
    .replace(/\\v/g, '\\u000b')
  try {
    return JSON.parse(`"${fixed}"`) as string
  } catch {
    throw new TemplateError(`bad string literal ${s}`, file, line)
  }
}

function tokenize(src: string, file: string, line: number): Tok[] {
  const out: Tok[] = []
  let i = 0
  let sp = true
  const fieldPath = (from: number): [string[], number] => {
    const path: string[] = []
    let k = from
    while (src[k] === '.' && /[A-Za-z_]/.test(src[k + 1] ?? '')) {
      const m = /^[A-Za-z_]\w*/.exec(src.slice(k + 1))!
      path.push(m[0])
      k += 1 + m[0].length
    }
    return [path, k]
  }
  while (i < src.length) {
    const c = src[i]
    if (/\s/.test(c)) {
      i++
      sp = true
      continue
    }
    const push = (t: Omit<Tok, 'sp'>) => {
      out.push({ ...t, sp })
      sp = false
    }
    if (c === '"') {
      let k = i + 1
      while (k < src.length && src[k] !== '"') k += src[k] === '\\' ? 2 : 1
      push({ k: 'str', v: unquote(src.slice(i, k + 1), file, line) })
      i = k + 1
    } else if (c === '`') {
      const k = src.indexOf('`', i + 1)
      if (k < 0) throw new TemplateError('unterminated raw string', file, line)
      push({ k: 'str', v: src.slice(i + 1, k) })
      i = k + 1
    } else if (c === "'") {
      const m = /^'(\\.|[^'\\])'/.exec(src.slice(i))
      if (!m) throw new TemplateError('bad character literal', file, line)
      push({ k: 'num', v: unquote(`"${m[1]}"`, file, line).codePointAt(0) })
      i += m[0].length
    } else if (c === '(' || c === ')' || c === '|' || c === ',') {
      push({ k: c })
      i++
    } else if (c === ':' && src[i + 1] === '=') {
      push({ k: ':=' })
      i += 2
    } else if (c === '=') {
      push({ k: '=' })
      i++
    } else if (c === '$') {
      const m = /^\$\w*/.exec(src.slice(i))!
      const [path, k] = fieldPath(i + m[0].length)
      push({ k: 'var', v: m[0], path })
      i = k
    } else if (c === '.') {
      const [path, k] = fieldPath(i)
      if (!path.length && /[\w]/.test(src[i + 1] ?? '')) {
        const num = /^\.\d+([eE][+-]?\d+)?/.exec(src.slice(i))
        if (num) {
          push({ k: 'num', v: Number(num[0]) })
          i += num[0].length
          continue
        }
      }
      push({ k: 'field', path })
      i = path.length ? k : i + 1
    } else {
      const num = /^[+-]?(0[xX][0-9a-fA-F_]+|0[oO]?[0-7_]+(?![\d.eE])|\d[\d_]*(\.\d*)?([eE][+-]?\d+)?)/.exec(src.slice(i))
      if (num && (/\d/.test(c) || ((c === '-' || c === '+') && /\d/.test(src[i + 1] ?? '')))) {
        const t = num[0].replace(/_/g, '')
        const v = /^[+-]?0[xX]/.test(t) ? parseInt(t, 16) : /^[+-]?0[oO]?[0-7]+$/.test(t) && t.replace(/^[+-]/, '').length > 1 ? parseInt(t.replace(/[oO]/, ''), 8) : Number(t)
        push({ k: 'num', v })
        i += num[0].length
        continue
      }
      const id = /^[A-Za-z_]\w*/.exec(src.slice(i))
      if (!id) throw new TemplateError(`unexpected "${c}" in action`, file, line)
      const w = id[0]
      if (w === 'true' || w === 'false') push({ k: 'bool', v: w === 'true' })
      else if (w === 'nil') push({ k: 'nil' })
      else push({ k: 'ident', v: w })
      i += w.length
    }
  }
  return out
}

// ------------------------------------------------------------------ parser

function parsePipe(toks: Tok[], file: string, line: number, allowDecl: boolean): Pipe {
  let pos = 0
  const decl: string[] = []
  let assign = false
  if (allowDecl) {
    // $x :=   $x =   $i, $v :=
    let k = 0
    const names: string[] = []
    while (toks[k]?.k === 'var' && !toks[k].path!.length) {
      names.push(toks[k].v as string)
      if (toks[k + 1]?.k === ',') k += 2
      else {
        k++
        break
      }
    }
    if (names.length && (toks[k]?.k === ':=' || toks[k]?.k === '=')) {
      decl.push(...names)
      assign = toks[k].k === '='
      pos = k + 1
    }
  }
  const err = (m: string) => new TemplateError(m, file, line)

  const operand = (): Arg => {
    const t = toks[pos++]
    switch (t.k) {
      case 'str':
      case 'num':
      case 'bool':
        return { t: 'lit', value: t.v }
      case 'nil':
        return { t: 'lit', value: null }
      case 'field':
        return { t: 'field', path: t.path! }
      case 'var':
        return { t: 'var', name: t.v as string, path: t.path! }
      case 'ident':
        return { t: 'ident', name: t.v as string }
      case '(': {
        let depth = 1
        const start = pos
        while (pos < toks.length && depth) {
          if (toks[pos].k === '(') depth++
          else if (toks[pos].k === ')') depth--
          pos++
        }
        if (depth) throw err('unclosed "("')
        const inner = parsePipe(toks.slice(start, pos - 1), file, line, true)
        // (expr).Field.Chain
        let path: string[] = []
        if (toks[pos]?.k === 'field' && !toks[pos].sp && toks[pos].path!.length) path = toks[pos++].path!
        return { t: 'pipe', pipe: inner, path }
      }
      default:
        throw err(`unexpected "${t.k}" in pipeline`)
    }
  }

  const cmds: Cmd[] = []
  let args: Arg[] = []
  while (pos < toks.length) {
    if (toks[pos].k === '|') {
      if (!args.length) throw err('missing command before "|"')
      cmds.push({ args })
      args = []
      pos++
      continue
    }
    args.push(operand())
  }
  if (args.length) cmds.push({ args })
  else if (cmds.length) throw err('missing command after "|"')
  if (!cmds.length && !decl.length) throw err('empty pipeline')
  return { decl, assign, cmds }
}

/** parse a template file; `define` blocks are collected separately */
export function parseTemplate(src: string, file: string): Parsed {
  const items = lex(src, file)
  const defines = new Map<string, Define>()
  const root: Node[] = []
  interface Open {
    node: BlockNode | { t: 'define'; name: string; list: Node[] } | { t: 'block'; name: string; pipe?: Pipe; list: Node[] }
    inElse: boolean
    /** opened by `else if` / `else with`: closed by the same `end` as its parent */
    chained: boolean
    line: number
  }
  const stack: Open[] = []
  const target = (): Node[] => {
    const top = stack[stack.length - 1]
    if (!top) return root
    const n = top.node
    if (top.inElse && (n.t === 'if' || n.t === 'with' || n.t === 'range')) return (n.elseList ??= [])
    return n.list
  }
  for (const it of items) {
    if (it.kind === 'text') {
      target().push({ t: 'text', text: it.text })
      continue
    }
    const toks = tokenize(it.text, file, it.line)
    if (!toks.length) throw new TemplateError('empty action "{{ }}"', file, it.line)
    const head = toks[0].k === 'ident' ? (toks[0].v as string) : ''
    const rest = toks.slice(1)
    const line = it.line
    const nameArg = () => {
      if (rest[0]?.k !== 'str') throw new TemplateError(`${head} needs a quoted template name`, file, line)
      return rest[0].v as string
    }
    switch (head) {
      case 'if':
      case 'with':
      case 'range': {
        const node: BlockNode = { t: head, pipe: parsePipe(rest, file, line, true), list: [], line }
        target().push(node)
        stack.push({ node, inElse: false, chained: false, line })
        break
      }
      case 'else': {
        const top = stack[stack.length - 1]
        if (!top || !(top.node.t === 'if' || top.node.t === 'with' || top.node.t === 'range') || top.inElse)
          throw new TemplateError('unexpected {{else}}', file, line)
        top.inElse = true
        if (rest[0]?.k === 'ident' && (rest[0].v === 'if' || rest[0].v === 'with')) {
          const kind = rest[0].v as 'if' | 'with'
          const node: BlockNode = { t: kind, pipe: parsePipe(rest.slice(1), file, line, true), list: [], line }
          target().push(node)
          stack.push({ node, inElse: false, chained: true, line })
        }
        break
      }
      case 'end': {
        if (!stack.length) throw new TemplateError('unexpected {{end}}', file, line)
        while (stack.length && stack[stack.length - 1].chained) stack.pop()
        const top = stack.pop()!
        if (top.node.t === 'define') defines.set(top.node.name, { nodes: top.node.list, file })
        if (top.node.t === 'block') {
          if (!defines.has(top.node.name)) defines.set(top.node.name, { nodes: top.node.list, file })
          target().push({ t: 'template', name: top.node.name, pipe: top.node.pipe, line: top.line })
        }
        break
      }
      case 'define': {
        if (stack.length) throw new TemplateError('{{define}} must be at the top level', file, line)
        stack.push({ node: { t: 'define', name: nameArg(), list: [] }, inElse: false, chained: false, line })
        break
      }
      case 'block': {
        const name = nameArg()
        stack.push({ node: { t: 'block', name, pipe: rest.length > 1 ? parsePipe(rest.slice(1), file, line, false) : undefined, list: [] }, inElse: false, chained: false, line })
        break
      }
      case 'template':
        target().push({ t: 'template', name: nameArg(), pipe: rest.length > 1 ? parsePipe(rest.slice(1), file, line, false) : undefined, line })
        break
      case 'break':
      case 'continue':
        if (!stack.some((s) => s.node.t === 'range')) throw new TemplateError(`{{${head}}} outside {{range}}`, file, line)
        target().push({ t: head, line })
        break
      default:
        target().push({ t: 'action', pipe: parsePipe(toks, file, line, true), line })
    }
  }
  if (stack.length) {
    const top = stack[stack.length - 1]
    throw new TemplateError(`unexpected end of file: {{${top.node.t}}} at line ${top.line} has no {{end}}`, file, top.line)
  }
  return { file, nodes: root, defines }
}

// ------------------------------------------------------------------ values

/** Go template truthiness: false, 0, nil, "", empty list/map are false */
export function truthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === '') return false
  if (Array.isArray(v)) return v.length > 0
  if (isObj(v)) return Object.keys(v).length > 0
  return true
}

const fmtNum = (n: number) => (Number.isInteger(n) && Math.abs(n) < 1e21 ? String(n) : String(n))

/** Go's %v */
export function fmtValue(v: unknown, top = true): string {
  if (v === null || v === undefined) return top ? '' : '<nil>'
  if (typeof v === 'string') return v
  if (typeof v === 'number') return fmtNum(v)
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  if (Array.isArray(v)) return `[${v.map((x) => fmtValue(x, false)).join(' ')}]`
  if (isObj(v))
    return `map[${Object.keys(v)
      .sort()
      .map((k) => `${k}:${fmtValue(v[k], false)}`)
      .join(' ')}]`
  return String(v)
}

const strval = (v: unknown) => (typeof v === 'string' ? v : fmtValue(v))
const num = (v: unknown): number => {
  if (typeof v === 'number') return v
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'string') {
    const n = Number(v.trim())
    return Number.isFinite(n) ? n : 0
  }
  return 0
}
const toInt = (v: unknown) => Math.trunc(num(v))

const sortKeys = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sortKeys) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v

export function toYaml(v: unknown): string {
  if (v === undefined) return 'null'
  return stringifyYaml(sortKeys(v), { lineWidth: 0, aliasDuplicateObjects: false }).replace(/\n$/, '')
}

const toJson = (v: unknown, indent?: number) => JSON.stringify(sortKeys(v ?? null), null, indent) ?? 'null'

function deepMerge(dst: Obj, src: Obj, overwrite: boolean): Obj {
  for (const [k, v] of Object.entries(src)) {
    if (isObj(dst[k]) && isObj(v)) deepMerge(dst[k] as Obj, v, overwrite)
    else if (overwrite ? v !== undefined : dst[k] === undefined || dst[k] === null) dst[k] = isObj(v) ? deepMerge({}, v, true) : v
  }
  return dst
}

const kindOf = (v: unknown) =>
  v === null || v === undefined ? 'invalid' : Array.isArray(v) ? 'slice' : isObj(v) ? 'map' : typeof v === 'string' ? 'string' : typeof v === 'boolean' ? 'bool' : typeof v === 'number' ? (Number.isInteger(v) ? 'int' : 'float64') : 'func'
const typeOf = (v: unknown) =>
  ({ invalid: '<nil>', slice: '[]interface {}', map: 'map[string]interface {}', string: 'string', bool: 'bool', int: 'int', float64: 'float64', func: 'func' })[kindOf(v)]

function eqVals(a: unknown, b: unknown): boolean {
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true
  if (typeof a === 'number' && typeof b === 'number') return a === b
  if (Array.isArray(a) || isObj(a) || Array.isArray(b) || isObj(b)) throw new Error('non-comparable type in eq')
  return a === b
}
function cmp(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0
  throw new Error(`incompatible types for comparison: ${typeOf(a)} and ${typeOf(b)}`)
}

/** Go fmt verbs used in charts: %s %v %d %q %f %t %x %X %o %b %e %g %c %T %% with flags / width / precision */
export function sprintf(format: string, args: unknown[]): string {
  let n = 0
  return format.replace(/%([-+# 0]*)(\d+|\*)?(?:\.(\d+|\*))?([a-zA-Z%])/g, (_m, flags: string, w: string | undefined, p: string | undefined, verb: string) => {
    if (verb === '%') return '%'
    const width = w === '*' ? toInt(args[n++]) : w ? Number(w) : 0
    const prec = p === '*' ? toInt(args[n++]) : p !== undefined ? Number(p) : undefined
    if (n >= args.length) return `%!${verb}(MISSING)`
    const a = args[n++]
    let s: string
    switch (verb) {
      case 'd':
        s = typeof a === 'number' ? String(Math.trunc(a)) : `%!d(${typeOf(a)}=${fmtValue(a)})`
        if (flags.includes('+') && typeof a === 'number' && a >= 0) s = `+${s}`
        break
      case 'f':
      case 'F':
        s = num(a).toFixed(prec ?? 6)
        break
      case 'e':
        s = num(a).toExponential(prec ?? 6).replace(/e([+-])(\d)$/, 'e$10$2')
        break
      case 'g':
        s = prec !== undefined ? String(Number(num(a).toPrecision(prec))) : String(num(a))
        break
      case 'q':
        s = typeof a === 'number' ? `'${String.fromCodePoint(a)}'` : JSON.stringify(strval(a))
        break
      case 't':
        s = typeof a === 'boolean' ? String(a) : `%!t(${typeOf(a)}=${fmtValue(a)})`
        break
      case 'x':
      case 'X':
        s = typeof a === 'number' ? Math.trunc(a).toString(16) : [...new TextEncoder().encode(strval(a))].map((b) => b.toString(16).padStart(2, '0')).join('')
        if (verb === 'X') s = s.toUpperCase()
        break
      case 'o':
        s = Math.trunc(num(a)).toString(8)
        break
      case 'b':
        s = Math.trunc(num(a)).toString(2)
        break
      case 'c':
        s = String.fromCodePoint(toInt(a))
        break
      case 'T':
        s = typeOf(a)
        break
      default: // s, v
        s = a === null || a === undefined ? (verb === 's' ? '%!s(<nil>)' : '<nil>') : fmtValue(a)
        if (prec !== undefined && verb === 's') s = s.slice(0, prec)
    }
    if (width > s.length) s = flags.includes('-') ? s.padEnd(width) : s.padStart(width, flags.includes('0') && verb !== 's' ? '0' : ' ')
    return s
  })
}

// ------------------------------------------------------------------ semver (best effort, for semverCompare)

const parseVer = (v: string): number[] | undefined => {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(v.trim())
  return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : undefined
}
const cmpVer = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
export function semverCompare(constraint: string, version: string): boolean {
  const v = parseVer(version)
  if (!v) throw new Error(`invalid semantic version "${version}"`)
  return constraint.split('||').some((alt) =>
    alt
      .trim()
      .split(/\s*,\s*|\s+(?=[<>=!~^])/)
      .filter(Boolean)
      .every((c) => {
        const m = /^(>=|<=|!=|=>|=<|>|<|=|~|\^)?\s*(v?[\dxX*]+(?:\.[\dxX*]+)?(?:\.[\dxX*]+)?)(?:-[\w.]+)?$/.exec(c.trim())
        if (!m) throw new Error(`improper constraint "${c}"`)
        const op = m[1] ?? '='
        const parts = m[2].replace(/^v/, '').split('.')
        const wild = parts.findIndex((p) => /^[xX*]$/.test(p))
        const t = parseVer(parts.map((p) => (/^[xX*]$/.test(p) ? '0' : p)).join('.'))!
        const d = cmpVer(v, t)
        if (wild >= 0 || (op === '=' && parts.length < 3)) {
          // 1.2.x / 1.2 → same major(.minor)
          const fixed = wild >= 0 ? wild : parts.length
          const same = v.slice(0, fixed).every((x, i) => x === t[i])
          return op === '!=' ? !same : op === '=' ? same : op === '>=' || op === '=>' ? d >= 0 : op === '<' ? d < 0 : same
        }
        switch (op) {
          case '>=':
          case '=>':
            return d >= 0
          case '<=':
          case '=<':
            return d <= 0
          case '>':
            return d > 0
          case '<':
            return d < 0
          case '!=':
            return d !== 0
          case '~':
            return d >= 0 && v[0] === t[0] && (parts.length < 2 || v[1] === t[1])
          case '^':
            return d >= 0 && v[0] === t[0]
          default:
            return d === 0
        }
      }),
  )
}

// ------------------------------------------------------------------ evaluation

class Jump {
  kind: 'break' | 'continue'
  constructor(kind: 'break' | 'continue') {
    this.kind = kind
  }
}

type Fn = (...args: unknown[]) => unknown

export interface EngineOptions {
  /** `{{ include "x" . }}` / `{{ template "x" . }}` targets */
  defines: Map<string, Define>
  /** extra functions (Helm's include / tpl / required … are built in) */
  funcs?: Record<string, Fn>
}

interface Frame {
  name: string
  value: unknown
}

const MAX_DEPTH = 100

export class Engine {
  defines: Map<string, Define>
  funcs: Record<string, Fn>
  private depth = 0
  private file = ''
  private line = 0
  private rnd = 0

  constructor(opts: EngineOptions) {
    this.defines = opts.defines
    this.funcs = { ...this.builtins(), ...opts.funcs }
  }

  /** render parsed nodes with `dot` as the data */
  render(p: Parsed, dot: unknown): string {
    const out: string[] = []
    this.file = p.file
    this.exec(p.nodes, dot, [{ name: '$', value: dot }], out)
    return out.join('')
  }

  private fail(message: string): never {
    throw new TemplateError(message, this.file, this.line)
  }

  private exec(nodes: Node[], dot: unknown, vars: Frame[], out: string[]) {
    for (const n of nodes) {
      switch (n.t) {
        case 'text':
          out.push(n.text)
          break
        case 'action': {
          this.line = n.line
          const v = this.pipe(n.pipe, dot, vars)
          if (!n.pipe.decl.length) out.push(fmtValue(v))
          break
        }
        case 'if':
        case 'with': {
          this.line = n.line
          const mark = vars.length
          const v = this.pipe(n.pipe, dot, vars)
          if (truthy(v)) this.exec(n.list, n.t === 'with' ? v : dot, vars, out)
          else if (n.elseList) this.exec(n.elseList, dot, vars, out)
          vars.length = mark
          break
        }
        case 'range':
          this.range(n, dot, vars, out)
          break
        case 'template': {
          this.line = n.line
          const data = n.pipe ? this.pipe(n.pipe, dot, vars) : null
          out.push(this.callDefine(n.name, data))
          break
        }
        case 'break':
        case 'continue':
          throw new Jump(n.t)
      }
    }
  }

  private range(n: BlockNode, dot: unknown, vars: Frame[], out: string[]) {
    this.line = n.line
    const mark = vars.length
    // the declared variables get the key/index and the element, not the whole value
    const { decl } = n.pipe
    const v = this.pipe({ ...n.pipe, decl: [] }, dot, vars)
    let entries: [unknown, unknown][]
    if (Array.isArray(v)) entries = v.map((x, i) => [i, x])
    else if (isObj(v))
      entries = Object.keys(v)
        .sort()
        .map((k) => [k, v[k]])
    else if (typeof v === 'number' && Number.isInteger(v)) entries = Array.from({ length: Math.max(0, v) }, (_, i) => [i, i])
    else if (v === null || v === undefined) entries = []
    else this.fail(`range can't iterate over ${fmtValue(v)}`)
    if (!entries.length) {
      if (n.elseList) this.exec(n.elseList, dot, vars, out)
      vars.length = mark
      return
    }
    for (const [k, x] of entries) {
      vars.length = mark
      if (decl.length === 1) vars.push({ name: decl[0], value: x })
      else if (decl.length >= 2) vars.push({ name: decl[0], value: k }, { name: decl[1], value: x })
      try {
        this.exec(n.list, x, vars, out)
      } catch (e) {
        if (e instanceof Jump) {
          if (e.kind === 'break') break
          continue
        }
        throw e
      }
    }
    vars.length = mark
  }

  /** run a `define` by name and return its output */
  callDefine(name: string, data: unknown): string {
    const d = this.defines.get(name)
    if (!d) this.fail(`no template "${name}" is defined`)
    if (this.depth >= MAX_DEPTH) this.fail(`template "${name}": too much nesting (recursive include?)`)
    const saved = [this.file, this.line] as const
    this.depth++
    this.file = d.file
    const out: string[] = []
    try {
      this.exec(d.nodes, data, [{ name: '$', value: data }], out)
    } finally {
      this.depth--
      ;[this.file, this.line] = saved
    }
    return out.join('')
  }

  /** render a string as a template (Helm's `tpl`) with the shared defines */
  renderString(text: string, dot: unknown): string {
    const saved = [this.file, this.line] as const
    let p: Parsed
    try {
      p = parseTemplate(text, this.file)
    } catch (e) {
      this.fail(`tpl: ${(e as Error).message}`)
    }
    for (const [k, v] of p.defines) this.defines.set(k, v)
    if (this.depth >= MAX_DEPTH) this.fail('tpl: too much nesting')
    this.depth++
    const out: string[] = []
    try {
      this.exec(p.nodes, dot, [{ name: '$', value: dot }], out)
    } finally {
      this.depth--
      ;[this.file, this.line] = saved
    }
    return out.join('')
  }

  private pipe(p: Pipe, dot: unknown, vars: Frame[]): unknown {
    let v: unknown = undefined
    for (const [i, c] of p.cmds.entries()) v = this.cmd(c, dot, vars, i > 0, v)
    if (p.decl.length) {
      if (p.assign) {
        for (const name of p.decl) {
          const f = [...vars].reverse().find((x) => x.name === name)
          if (!f) this.fail(`undefined variable: ${name}`)
          f.value = v
        }
      } else for (const name of p.decl) vars.push({ name, value: v })
    }
    return v
  }

  private walk(v: unknown, path: string[], callArgs: unknown[] = []): unknown {
    let cur = v
    for (const [i, key] of path.entries()) {
      // only own keys: `.Values.constructor` must not reach the prototype
      if (!(isObj(cur) || Array.isArray(cur)) || !Object.hasOwn(cur, key)) return undefined
      const next = (cur as Record<string, unknown>)[key]
      // methods (`.Files.Get`, `.Capabilities.APIVersions.Has`) are own, non-enumerable functions
      cur = typeof next === 'function' ? (next as Fn).apply(cur, i === path.length - 1 ? callArgs : []) : next
    }
    return cur
  }

  private arg(a: Arg, dot: unknown, vars: Frame[]): unknown {
    switch (a.t) {
      case 'lit':
        return a.value
      case 'field':
        return this.walk(dot, a.path)
      case 'var': {
        const f = [...vars].reverse().find((x) => x.name === a.name)
        if (!f) this.fail(`undefined variable: ${a.name}`)
        return this.walk(f.value, a.path)
      }
      case 'pipe':
        return this.walk(this.pipe(a.pipe, dot, vars), a.path)
      case 'ident': {
        if (!Object.hasOwn(this.funcs, a.name) && a.name !== 'and' && a.name !== 'or') this.fail(`function "${a.name}" not defined`)
        return this.call(a.name, [], dot, vars)
      }
    }
  }

  private cmd(c: Cmd, dot: unknown, vars: Frame[], piped: boolean, prev: unknown): unknown {
    const [first, ...rest] = c.args
    if (first.t === 'ident') {
      if (!Object.hasOwn(this.funcs, first.name) && first.name !== 'and' && first.name !== 'or')
        this.fail(`function "${first.name}" not defined (not supported by InfraLens' Helm renderer)`)
      return this.call(first.name, rest, dot, vars, piped ? [prev] : [])
    }
    // a method call: .Capabilities.APIVersions.Has "apps/v1"
    if ((first.t === 'field' || first.t === 'var') && (rest.length || piped)) {
      const args = [...rest.map((a) => this.arg(a, dot, vars)), ...(piped ? [prev] : [])]
      const base = first.t === 'field' ? dot : [...vars].reverse().find((x) => x.name === first.name)?.value
      const owner = this.walk(base, first.path.slice(0, -1))
      const key = first.path[first.path.length - 1]
      const m = key !== undefined && (isObj(owner) || Array.isArray(owner)) && Object.hasOwn(owner, key) ? (owner as Record<string, unknown>)[key] : undefined
      if (typeof m === 'function') return (m as Fn).apply(owner, args)
      this.fail(`can't give arguments to non-function ${first.t === 'field' ? `.${first.path.join('.')}` : first.name}`)
    }
    if (rest.length || piped) this.fail(`can't give arguments to a ${first.t === 'lit' ? 'constant' : 'value'}`)
    return this.arg(first, dot, vars)
  }

  private call(name: string, argNodes: Arg[], dot: unknown, vars: Frame[], tail: unknown[] = []): unknown {
    // and / or evaluate lazily and return the deciding value, like Go
    if (name === 'and' || name === 'or') {
      const thunks = [...argNodes.map((a) => () => this.arg(a, dot, vars)), ...tail.map((t) => () => t)]
      if (!thunks.length) this.fail(`${name}: wrong number of args`)
      let v: unknown
      for (const t of thunks) {
        v = t()
        if (name === 'and' ? !truthy(v) : truthy(v)) return v
      }
      return v
    }
    const args = [...argNodes.map((a) => this.arg(a, dot, vars)), ...tail]
    try {
      return this.funcs[name](...args)
    } catch (e) {
      if (e instanceof TemplateError || e instanceof Jump) throw e
      this.fail(`error calling ${name}: ${(e as Error).message}`)
    }
  }

  private builtins(): Record<string, Fn> {
    const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === null || v === undefined ? [] : this.fail(`expected a list, got ${typeOf(v)}`))
    const dict = (v: unknown): Obj => (isObj(v) ? v : v === null || v === undefined ? {} : this.fail(`expected a dict, got ${typeOf(v)}`))
    const empty = (v: unknown) => !truthy(v)
    const indent = (n: unknown, s: unknown) => {
      const pad = ' '.repeat(Math.max(0, toInt(n)))
      return pad + strval(s).replace(/\n/g, `\n${pad}`)
    }
    const caseWords = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[\s_\-.]+/).filter(Boolean)
    return {
      // ---- Go builtins
      not: (v) => !truthy(v),
      eq: (a, ...bs) => {
        if (!bs.length) throw new Error('missing argument for comparison')
        return bs.some((b) => eqVals(a, b))
      },
      ne: (a, b) => !eqVals(a, b),
      lt: (a, b) => cmp(a, b) < 0,
      le: (a, b) => cmp(a, b) <= 0,
      gt: (a, b) => cmp(a, b) > 0,
      ge: (a, b) => cmp(a, b) >= 0,
      len: (v) => (typeof v === 'string' ? new TextEncoder().encode(v).length : Array.isArray(v) ? v.length : isObj(v) ? Object.keys(v).length : v === null || v === undefined ? 0 : this.fail(`len of ${typeOf(v)}`)),
      index: (v, ...keys) => {
        let cur = v
        for (const k of keys) {
          if (Array.isArray(cur)) {
            const i = toInt(k)
            if (i < 0 || i >= cur.length) throw new Error(`index out of range: ${i}`)
            cur = cur[i]
          } else if (isObj(cur)) cur = Object.hasOwn(cur, String(k)) ? cur[String(k)] : undefined
          else if (cur === null || cur === undefined) return undefined
          else throw new Error(`can't index item of type ${typeOf(cur)}`)
        }
        return cur
      },
      slice: (v, ...ix) => (typeof v === 'string' ? v.slice(toInt(ix[0] ?? 0), ix[1] === undefined ? undefined : toInt(ix[1])) : list(v).slice(toInt(ix[0] ?? 0), ix[1] === undefined ? undefined : toInt(ix[1]))),
      print: (...a) => a.map((x, i) => (i > 0 && typeof x !== 'string' && typeof a[i - 1] !== 'string' ? ' ' : '') + fmtValue(x)).join(''),
      println: (...a) => `${a.map((x) => fmtValue(x)).join(' ')}\n`,
      printf: (f, ...a) => sprintf(strval(f), a),
      html: (s) => strval(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&#34;', "'": '&#39;' })[c]!),
      urlquery: (...a) => encodeURIComponent(a.map((x) => fmtValue(x)).join('')),
      // ---- Sprig: defaults and flow
      default: (d, ...given) => (!given.length || empty(given[0]) ? d : given[0]),
      empty,
      coalesce: (...a) => a.find(truthy) ?? null,
      ternary: (a, b, c) => (truthy(c) ? a : b),
      fail: (msg) => this.fail(strval(msg)),
      required: (msg, v) => (v === null || v === undefined || v === '' ? this.fail(strval(msg)) : v),
      // ---- strings
      quote: (...a) => a.filter((x) => x !== null && x !== undefined).map((x) => JSON.stringify(strval(x))).join(' '),
      squote: (...a) => a.filter((x) => x !== null && x !== undefined).map((x) => `'${strval(x)}'`).join(' '),
      upper: (s) => strval(s).toUpperCase(),
      lower: (s) => strval(s).toLowerCase(),
      title: (s) => strval(s).replace(/(^|[^\p{L}\p{N}'])(\p{L})/gu, (_m, a: string, b: string) => a + b.toUpperCase()),
      untitle: (s) => strval(s).replace(/(^|\s)(\p{L})/gu, (_m, a: string, b: string) => a + b.toLowerCase()),
      trim: (s) => strval(s).trim(),
      trimAll: (cut, s) => {
        const set = new Set(strval(cut))
        const str = strval(s)
        let a = 0
        let b = str.length
        while (a < b && set.has(str[a])) a++
        while (b > a && set.has(str[b - 1])) b--
        return str.slice(a, b)
      },
      trimSuffix: (suf, s) => (strval(s).endsWith(strval(suf)) && strval(suf) ? strval(s).slice(0, -strval(suf).length) : strval(s)),
      trimPrefix: (pre, s) => (strval(s).startsWith(strval(pre)) ? strval(s).slice(strval(pre).length) : strval(s)),
      replace: (old, nu, s) => strval(s).split(strval(old)).join(strval(nu)),
      contains: (sub, s) => strval(s).includes(strval(sub)),
      hasPrefix: (pre, s) => strval(s).startsWith(strval(pre)),
      hasSuffix: (suf, s) => strval(s).endsWith(strval(suf)),
      trunc: (n, s) => {
        const i = toInt(n)
        const str = strval(s)
        return i >= 0 ? str.slice(0, i) : str.slice(Math.max(0, str.length + i))
      },
      substr: (a, b, s) => {
        const str = strval(s)
        const start = toInt(a)
        const end = toInt(b)
        return start < 0 ? str.slice(0, end < 0 ? undefined : end) : str.slice(start, end < 0 || end > str.length ? undefined : end)
      },
      repeat: (n, s) => strval(s).repeat(Math.max(0, toInt(n))),
      nospace: (s) => strval(s).replace(/\s+/g, ''),
      cat: (...a) => a.filter((x) => x !== null && x !== undefined).map((x) => fmtValue(x)).join(' '),
      abbrev: (n, s) => {
        const str = strval(s)
        const w = toInt(n)
        return str.length <= w ? str : w <= 3 ? str.slice(0, w) : `${str.slice(0, w - 3)}...`
      },
      indent,
      nindent: (n, s) => `\n${indent(n, s)}`,
      snakecase: (s) => caseWords(strval(s)).map((w) => w.toLowerCase()).join('_'),
      kebabcase: (s) => caseWords(strval(s)).map((w) => w.toLowerCase()).join('-'),
      camelcase: (s) => caseWords(strval(s)).map((w) => w[0].toUpperCase() + w.slice(1)).join(''),
      split: (sep, s) => Object.fromEntries(strval(s).split(strval(sep)).map((x, i) => [`_${i}`, x])),
      splitList: (sep, s) => strval(s).split(strval(sep)),
      join: (sep, l) => (typeof l === 'string' ? l : list(l).map((x) => fmtValue(x)).join(strval(sep))),
      toString: (v: unknown) => strval(v),
      toStrings: (l) => list(l).map((x) => strval(x)),
      regexMatch: (re, s) => new RegExp(strval(re)).test(strval(s)),
      regexFind: (re, s) => new RegExp(strval(re)).exec(strval(s))?.[0] ?? '',
      regexFindAll: (re, s, n) => {
        const all = [...strval(s).matchAll(new RegExp(strval(re), 'g'))].map((m) => m[0])
        return toInt(n) < 0 ? all : all.slice(0, toInt(n))
      },
      regexReplaceAll: (re, s, repl) => strval(s).replace(new RegExp(strval(re), 'g'), strval(repl).replace(/\$\{(\w+)\}/g, '$$$1')),
      regexReplaceAllLiteral: (re, s, repl) => strval(s).replace(new RegExp(strval(re), 'g'), () => strval(repl)),
      regexSplit: (re, s, n) => {
        const parts = strval(s).split(new RegExp(strval(re)))
        return toInt(n) < 0 ? parts : parts.slice(0, toInt(n))
      },
      // ---- numbers
      int: toInt,
      int64: toInt,
      atoi: toInt,
      float64: num,
      add: (...a) => a.reduce<number>((s, x) => s + num(x), 0),
      add1: (a) => num(a) + 1,
      sub: (a, b) => num(a) - num(b),
      mul: (...a) => a.reduce<number>((s, x) => s * num(x), 1),
      div: (a, b) => {
        if (!num(b)) throw new Error('integer divide by zero')
        return Math.trunc(num(a) / num(b))
      },
      mod: (a, b) => {
        if (!num(b)) throw new Error('integer divide by zero')
        return num(a) % num(b)
      },
      max: (...a) => Math.max(...a.map(num)),
      min: (...a) => Math.min(...a.map(num)),
      floor: (a) => Math.floor(num(a)),
      ceil: (a) => Math.ceil(num(a)),
      round: (a, p) => {
        const f = 10 ** toInt(p ?? 0)
        return Math.round(num(a) * f) / f
      },
      until: (n) => Array.from({ length: Math.max(0, toInt(n)) }, (_, i) => i),
      untilStep: (start, stop, step) => {
        const out: number[] = []
        const s = toInt(step)
        if (!s) return out
        for (let i = toInt(start); s > 0 ? i < toInt(stop) : i > toInt(stop); i += s) out.push(i)
        return out
      },
      // ---- lists
      list: (...a) => a,
      first: (l) => list(l)[0] ?? null,
      last: (l) => list(l)[list(l).length - 1] ?? null,
      rest: (l) => list(l).slice(1),
      initial: (l) => list(l).slice(0, -1),
      append: (l, v) => [...list(l), v],
      push: (l, v) => [...list(l), v],
      prepend: (l, v) => [v, ...list(l)],
      concat: (...ls) => ls.flatMap((l) => list(l)),
      reverse: (l) => [...list(l)].reverse(),
      uniq: (l) => list(l).filter((x, i, a) => a.findIndex((y) => toJson(y) === toJson(x)) === i),
      compact: (l) => list(l).filter(truthy),
      has: (needle, l) => list(l).some((x) => toJson(x) === toJson(needle)),
      without: (l, ...omit) => list(l).filter((x) => !omit.some((o) => toJson(o) === toJson(x))),
      sortAlpha: (l) => list(l).map((x) => strval(x)).sort(),
      // ---- dicts
      dict: (...kv) => {
        const o: Obj = {}
        for (let i = 0; i < kv.length; i += 2) o[strval(kv[i])] = kv[i + 1] ?? null
        return o
      },
      get: (d, k) => (Object.hasOwn(dict(d), strval(k)) ? dict(d)[strval(k)] : ''),
      set: (d, k, v) => {
        const o = dict(d)
        o[strval(k)] = v
        return o
      },
      unset: (d, k) => {
        const o = dict(d)
        delete o[strval(k)]
        return o
      },
      hasKey: (d, k) => Object.hasOwn(dict(d), strval(k)),
      keys: (...ds) => ds.flatMap((d) => Object.keys(dict(d))),
      values: (d) => Object.values(dict(d)),
      pick: (d, ...ks) => Object.fromEntries(ks.map(strval).filter((k) => Object.hasOwn(dict(d), k)).map((k) => [k, dict(d)[k]])),
      omit: (d, ...ks) => Object.fromEntries(Object.entries(dict(d)).filter(([k]) => !ks.map(strval).includes(k))),
      pluck: (k, ...ds) => ds.map((d) => dict(d)[strval(k)]).filter((v) => v !== undefined),
      dig: (...a) => {
        const d = a.pop()
        const def = a.pop()
        let cur: unknown = d
        for (const k of a) {
          if (!isObj(cur) || !Object.hasOwn(cur, strval(k))) return def
          cur = cur[strval(k)]
        }
        return cur
      },
      merge: (dst, ...srcs) => srcs.reduce<Obj>((o, s) => deepMerge(o, dict(s), false), dict(dst)),
      mergeOverwrite: (dst, ...srcs) => srcs.reduce<Obj>((o, s) => deepMerge(o, dict(s), true), dict(dst)),
      deepCopy: (v) => structuredClone(v),
      // ---- types
      kindOf,
      kindIs: (k, v) => kindOf(v) === strval(k),
      typeOf,
      typeIs: (t, v) => typeOf(v) === strval(t),
      // ---- encoding
      toYaml,
      toJson: (v) => toJson(v),
      toRawJson: (v) => toJson(v),
      toPrettyJson: (v) => toJson(v, 2),
      fromYaml: (s) => {
        try {
          const v = parseYaml(strval(s)) as unknown
          return isObj(v) ? v : {}
        } catch (e) {
          return { Error: (e as Error).message }
        }
      },
      fromYamlArray: (s) => {
        try {
          const v = parseYaml(strval(s)) as unknown
          return Array.isArray(v) ? v : []
        } catch (e) {
          return [(e as Error).message]
        }
      },
      fromJson: (s) => {
        try {
          const v = JSON.parse(strval(s)) as unknown
          return isObj(v) ? v : {}
        } catch (e) {
          return { Error: (e as Error).message }
        }
      },
      fromJsonArray: (s) => {
        try {
          const v = JSON.parse(strval(s)) as unknown
          return Array.isArray(v) ? v : []
        } catch (e) {
          return [(e as Error).message]
        }
      },
      b64enc: (s) => b64encode(strval(s)),
      b64dec: (s) => b64decode(strval(s)),
      sha256sum: (s) => sha256(strval(s)),
      // stable stand-ins (a render must not change on every keystroke)
      randAlphaNum: (n) => {
        const h = sha256(`rand:${this.rnd++}`)
        return Array.from({ length: Math.max(0, toInt(n)) }, (_, i) => 'abcdefghijklmnopqrstuvwxyz0123456789'[parseInt(h[i % 64], 16) + ((i * 7) % 20)]).join('')
      },
      uuidv4: () => {
        const h = sha256(`uuid:${this.rnd++}`)
        return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
      },
      semverCompare: (c, v) => semverCompare(strval(c), strval(v)),
      // ---- Helm
      include: (name, data) => this.callDefine(strval(name), data),
      tpl: (text, data) => this.renderString(strval(text), data),
      // no cluster to look into: always empty, like `helm template`
      lookup: () => ({}),
    }
  }
}
