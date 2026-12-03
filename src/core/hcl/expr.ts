/**
 * HCL expression parser (the part of HCL the structural parser in `parser/hcl.ts`
 * leaves as raw text): literals, templates with `${}` / `%{ if }` / `%{ for }`,
 * heredocs, tuples/objects, `for` expressions, operators, conditionals, function
 * calls, attribute/index access and splats.
 *
 * Pure and bounded: nesting deeper than MAX_NEST is a parse error, never a stack
 * overflow. Errors are thrown as `HclSyntaxError`; `evaluate()` turns them into an
 * unknown value.
 */

export type Expr =
  | { t: 'lit'; v: null | boolean | number | string }
  | { t: 'tmpl'; parts: TmplPart[] }
  | { t: 'ref'; name: string }
  | { t: 'attr'; obj: Expr; name: string }
  | { t: 'index'; obj: Expr; key: Expr }
  /** `src[*].a.b` / `src.*.a`: `ops` are applied to each element */
  | { t: 'splat'; obj: Expr; ops: TraversalOp[] }
  | { t: 'call'; name: string; args: Expr[]; expand: boolean }
  | { t: 'unary'; op: '!' | '-'; x: Expr }
  | { t: 'bin'; op: BinOp; a: Expr; b: Expr }
  | { t: 'cond'; c: Expr; a: Expr; b: Expr }
  | { t: 'tuple'; items: Expr[] }
  | { t: 'object'; items: { key: Expr; value: Expr }[] }
  | { t: 'for'; kind: 'tuple' | 'object'; k?: string; v: string; coll: Expr; key?: Expr; value: Expr; cond?: Expr; group: boolean }

export type TraversalOp = { k: 'attr'; name: string } | { k: 'index'; key: Expr }

export type BinOp = '||' | '&&' | '==' | '!=' | '<' | '<=' | '>' | '>=' | '+' | '-' | '*' | '/' | '%'

export type TmplPart =
  | string
  | { t: 'interp'; e: Expr }
  | { t: 'if'; c: Expr; then: TmplPart[]; else: TmplPart[] }
  | { t: 'for'; k?: string; v: string; coll: Expr; body: TmplPart[] }

export class HclSyntaxError extends Error {}

const MAX_NEST = 120

const isIdStart = (c: string) => /[A-Za-z_]/.test(c)
const isId = (c: string) => /[A-Za-z0-9_-]/.test(c)
const isDigit = (c: string) => c >= '0' && c <= '9'

const PREC: Record<BinOp, number> = { '||': 1, '&&': 2, '==': 3, '!=': 3, '<': 4, '<=': 4, '>': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6, '%': 6 }
const BIN_OPS: BinOp[] = ['||', '&&', '==', '!=', '<=', '>=', '<', '>', '+', '-', '*', '/', '%']

class P {
  s: string
  i = 0
  nest = 0

  constructor(s: string) {
    this.s = s
  }

  fail(msg: string): never {
    throw new HclSyntaxError(`${msg} at offset ${this.i}`)
  }

  enter() {
    if (++this.nest > MAX_NEST) this.fail('expression nested too deeply')
  }

  leave() {
    this.nest--
  }

  peek(n = 0) {
    return this.s[this.i + n] ?? ''
  }

  /** whitespace, newlines and comments */
  ws() {
    while (this.i < this.s.length) {
      const c = this.s[this.i]
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') this.i++
      else if (c === '#' || (c === '/' && this.peek(1) === '/')) {
        while (this.i < this.s.length && this.s[this.i] !== '\n') this.i++
      } else if (c === '/' && this.peek(1) === '*') {
        const e = this.s.indexOf('*/', this.i + 2)
        this.i = e === -1 ? this.s.length : e + 2
      } else break
    }
  }

  eat(tok: string) {
    this.ws()
    if (this.s.startsWith(tok, this.i)) {
      this.i += tok.length
      return true
    }
    return false
  }

  expect(tok: string) {
    if (!this.eat(tok)) this.fail(`expected "${tok}"`)
  }

  /** keyword: identifier not followed by more identifier characters */
  kw(word: string) {
    this.ws()
    if (this.s.startsWith(word, this.i) && !isId(this.peek(word.length))) {
      this.i += word.length
      return true
    }
    return false
  }

  ident(): string {
    this.ws()
    const st = this.i
    if (!isIdStart(this.peek())) this.fail('expected a name')
    while (this.i < this.s.length && isId(this.s[this.i])) this.i++
    return this.s.slice(st, this.i)
  }

  expr(): Expr {
    this.enter()
    const c = this.binary(0)
    let out = c
    if (this.eat('?')) {
      const a = this.expr()
      this.expect(':')
      const b = this.expr()
      out = { t: 'cond', c, a, b }
    }
    this.leave()
    return out
  }

  binary(minPrec: number): Expr {
    let left = this.unary()
    while (true) {
      this.ws()
      const op = BIN_OPS.find((o) => this.s.startsWith(o, this.i))
      // `=` / `=>` are not operators (object items, for-objects); `==` is matched before `=`-free ops
      if (!op || PREC[op] <= minPrec) break
      this.i += op.length
      this.enter()
      const right = this.binary(PREC[op])
      this.leave()
      left = { t: 'bin', op, a: left, b: right }
    }
    return left
  }

  unary(): Expr {
    this.ws()
    const c = this.peek()
    if (c === '!' && this.peek(1) !== '=') {
      this.i++
      this.enter()
      const x = this.unary()
      this.leave()
      return { t: 'unary', op: '!', x }
    }
    if (c === '-' && !isDigit(this.peek(1))) {
      this.i++
      this.enter()
      const x = this.unary()
      this.leave()
      return { t: 'unary', op: '-', x }
    }
    return this.postfix(this.primary())
  }

  postfix(e: Expr): Expr {
    while (true) {
      const save = this.i
      this.ws()
      const c = this.peek()
      if (c === '.' && this.peek(1) === '*') {
        this.i += 2
        // legacy attribute-only splat: only .name traversals belong to it
        const ops: TraversalOp[] = []
        while (true) {
          const s2 = this.i
          this.ws()
          if (this.peek() === '.' && isIdStart(this.peek(1))) {
            this.i++
            ops.push({ k: 'attr', name: this.ident() })
          } else {
            this.i = s2
            break
          }
        }
        e = { t: 'splat', obj: e, ops }
      } else if (c === '.' && (isIdStart(this.peek(1)) || isDigit(this.peek(1)))) {
        this.i++
        if (isDigit(this.peek())) {
          // legacy index: list.0
          const st = this.i
          while (isDigit(this.peek())) this.i++
          e = { t: 'index', obj: e, key: { t: 'lit', v: Number(this.s.slice(st, this.i)) } }
        } else e = { t: 'attr', obj: e, name: this.ident() }
      } else if (c === '[') {
        this.i++
        this.ws()
        if (this.peek() === '*') {
          this.i++
          this.expect(']')
          const ops: TraversalOp[] = []
          while (true) {
            const s2 = this.i
            this.ws()
            if (this.peek() === '.' && isIdStart(this.peek(1))) {
              this.i++
              ops.push({ k: 'attr', name: this.ident() })
            } else if (this.peek() === '[') {
              this.i++
              const key = this.expr()
              this.expect(']')
              ops.push({ k: 'index', key })
            } else {
              this.i = s2
              break
            }
          }
          e = { t: 'splat', obj: e, ops }
        } else {
          const key = this.expr()
          this.expect(']')
          e = { t: 'index', obj: e, key }
        }
      } else {
        this.i = save
        return e
      }
    }
  }

  number(): Expr {
    const m = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(this.s.slice(this.i, this.i + 400))
    if (!m) this.fail('bad number')
    this.i += m[0].length
    return { t: 'lit', v: Number(m[0]) }
  }

  primary(): Expr {
    this.ws()
    const c = this.peek()
    if (!c) this.fail('unexpected end of expression')
    if (isDigit(c) || (c === '-' && isDigit(this.peek(1)))) return this.number()
    if (c === '"') return this.quoted()
    if (c === '<' && this.peek(1) === '<') return this.heredoc()
    if (c === '(') {
      this.i++
      const e = this.expr()
      this.expect(')')
      return e
    }
    if (c === '[') return this.tupleOrFor()
    if (c === '{') return this.objectOrFor()
    if (isIdStart(c)) {
      const name = this.ident()
      if (name === 'true') return { t: 'lit', v: true }
      if (name === 'false') return { t: 'lit', v: false }
      if (name === 'null') return { t: 'lit', v: null }
      // provider::aws::fn(…)
      let fn = name
      while (this.peek() === ':' && this.peek(1) === ':') {
        this.i += 2
        fn += '::' + this.ident()
      }
      if (this.peek() === '(') {
        this.i++
        this.enter()
        const args: Expr[] = []
        let expand = false
        if (!this.eat(')')) {
          while (true) {
            args.push(this.expr())
            if (this.eat('...')) expand = true
            if (this.eat(',')) {
              if (this.eat(')')) break
              continue
            }
            this.expect(')')
            break
          }
        }
        this.leave()
        return { t: 'call', name: fn, args, expand }
      }
      if (fn !== name) this.fail('expected "(" after a provider function name')
      return { t: 'ref', name }
    }
    this.fail(`unexpected "${c}"`)
  }

  forHead(): { k?: string; v: string; coll: Expr } {
    const a = this.ident()
    let k: string | undefined
    let v = a
    if (this.eat(',')) {
      k = a
      v = this.ident()
    }
    if (!this.kw('in')) this.fail('expected "in"')
    const coll = this.expr()
    this.expect(':')
    return { k, v, coll }
  }

  tupleOrFor(): Expr {
    this.i++ // [
    this.enter()
    if (this.kw('for')) {
      const h = this.forHead()
      const value = this.expr()
      const cond = this.kw('if') ? this.expr() : undefined
      this.expect(']')
      this.leave()
      return { t: 'for', kind: 'tuple', ...h, value, cond, group: false }
    }
    const items: Expr[] = []
    while (!this.eat(']')) {
      items.push(this.expr())
      if (!this.eat(',')) {
        this.expect(']')
        break
      }
    }
    this.leave()
    return { t: 'tuple', items }
  }

  objectOrFor(): Expr {
    this.i++ // {
    this.enter()
    if (this.kw('for')) {
      const h = this.forHead()
      const key = this.expr()
      this.expect('=>')
      const value = this.expr()
      const group = this.eat('...')
      const cond = this.kw('if') ? this.expr() : undefined
      this.expect('}')
      this.leave()
      return { t: 'for', kind: 'object', ...h, key, value, cond, group }
    }
    const items: { key: Expr; value: Expr }[] = []
    while (!this.eat('}')) {
      this.ws()
      let key: Expr
      // a bare name is a literal key; anything else (string, (expr)) is an expression
      if (isIdStart(this.peek())) {
        const st = this.i
        const name = this.ident()
        this.ws()
        if (this.peek() === '=' || this.peek() === ':') key = { t: 'lit', v: name }
        else {
          this.i = st
          key = this.expr()
        }
      } else key = this.expr()
      this.ws()
      if (this.peek() === '=' && this.peek(1) !== '=' && this.peek(1) !== '>') this.i++
      else if (this.peek() === ':') this.i++
      else this.fail('expected "=" in object')
      const value = this.expr()
      items.push({ key, value })
      this.eat(',')
    }
    this.leave()
    return { t: 'object', items }
  }

  quoted(): Expr {
    this.i++ // "
    const parts = this.templateBody((p) => p.peek() === '"', true)
    if (this.peek() !== '"') this.fail('unterminated string')
    this.i++
    return tmplExpr(parts)
  }

  heredoc(): Expr {
    const m = /^<<(-?)([A-Za-z_][A-Za-z0-9_-]*)[ \t]*\r?\n/.exec(this.s.slice(this.i, this.i + 300))
    if (!m) this.fail('bad heredoc')
    this.i += m[0].length
    const marker = m[2]
    // the closing marker is a line of its own (indentation allowed)
    let pos = this.i
    let end = -1
    let after = -1
    while (pos <= this.s.length) {
      const nl = this.s.indexOf('\n', pos)
      const le = nl === -1 ? this.s.length : nl
      if (this.s.slice(pos, le).trim() === marker) {
        end = pos
        after = le
        break
      }
      if (nl === -1) break
      pos = nl + 1
    }
    let body = this.s.slice(this.i, end)
    if (m[1] === '-') {
      const lines = body.split('\n')
      const content = lines.slice(0, lines.length - 1)
      const indents = content.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0].length)
      const cut = indents.length ? Math.min(...indents) : 0
      body = lines.map((l) => l.slice(Math.min(cut, /^[ \t]*/.exec(l)![0].length))).join('\n')
    }
    this.i = after
    const sub = new P(body)
    sub.nest = this.nest
    const parts = sub.templateBody(() => false, false)
    return tmplExpr(parts)
  }

  /** template text up to `stop` (exclusive); quoted strings process escapes */
  templateBody(stop: (p: P) => boolean, quoted: boolean): TmplPart[] {
    type Tok = { k: 'text'; s: string } | { k: 'interp'; e: Expr; ls: boolean; rs: boolean } | { k: 'dir'; d: Directive; ls: boolean; rs: boolean }
    const toks: Tok[] = []
    let text = ''
    const flush = () => {
      if (text) toks.push({ k: 'text', s: text })
      text = ''
    }
    while (this.i < this.s.length && !stop(this)) {
      const c = this.s[this.i]
      if (quoted && c === '\n') break
      if (quoted && c === '\\') {
        const n = this.peek(1)
        this.i += 2
        if (n === 'n') text += '\n'
        else if (n === 't') text += '\t'
        else if (n === 'r') text += '\r'
        else if (n === '"' || n === '\\') text += n
        else if (n === 'u' || n === 'U') {
          const len = n === 'u' ? 4 : 8
          const hex = this.s.slice(this.i, this.i + len)
          if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== len) this.fail('bad unicode escape')
          const cp = parseInt(hex, 16)
          if (cp > 0x10ffff) this.fail('bad unicode escape')
          text += String.fromCodePoint(cp)
          this.i += len
        } else this.fail(`bad escape "\\${n}"`)
        continue
      }
      if ((c === '$' || c === '%') && this.peek(1) === c && this.peek(2) === '{') {
        text += c + '{'
        this.i += 3
        continue
      }
      if ((c === '$' || c === '%') && this.peek(1) === '{') {
        flush()
        this.i += 2
        const ls = this.peek() === '~'
        if (ls) this.i++
        this.enter()
        if (c === '$') {
          const e = this.expr()
          this.ws()
          const rs = this.peek() === '~'
          if (rs) this.i++
          this.expect('}')
          toks.push({ k: 'interp', e, ls, rs })
        } else {
          const d = this.directive()
          this.ws()
          const rs = this.peek() === '~'
          if (rs) this.i++
          this.expect('}')
          toks.push({ k: 'dir', d, ls, rs })
        }
        this.leave()
        continue
      }
      text += c
      this.i++
    }
    flush()
    // strip markers trim the whitespace of the neighbouring literal text
    for (let j = 0; j < toks.length; j++) {
      const t = toks[j]
      if (t.k === 'text') continue
      const prev = toks[j - 1]
      const next = toks[j + 1]
      if (t.ls && prev?.k === 'text') prev.s = prev.s.replace(/\s+$/, '')
      if (t.rs && next?.k === 'text') next.s = next.s.replace(/^\s+/, '')
    }
    // build the directive tree
    let pos = 0
    const seq = (ends: string[]): { parts: TmplPart[]; end?: string } => {
      const parts: TmplPart[] = []
      while (pos < toks.length) {
        const t = toks[pos++]
        if (t.k === 'text') parts.push(t.s)
        else if (t.k === 'interp') parts.push({ t: 'interp', e: t.e })
        else if (ends.includes(t.d.k)) return { parts, end: t.d.k }
        else if (t.d.k === 'if') {
          const a = seq(['else', 'endif'])
          let b: TmplPart[] = []
          if (a.end === 'else') {
            const r = seq(['endif'])
            if (r.end !== 'endif') this.fail('missing %{ endif }')
            b = r.parts
          } else if (a.end !== 'endif') this.fail('missing %{ endif }')
          parts.push({ t: 'if', c: t.d.c, then: a.parts, else: b })
        } else if (t.d.k === 'for') {
          const r = seq(['endfor'])
          if (r.end !== 'endfor') this.fail('missing %{ endfor }')
          parts.push({ t: 'for', k: t.d.h.k, v: t.d.h.v, coll: t.d.h.coll, body: r.parts })
        } else this.fail(`unexpected %{ ${t.d.k} }`)
      }
      return { parts }
    }
    const out = seq([])
    return out.parts
  }

  directive(): Directive {
    if (this.kw('if')) return { k: 'if', c: this.expr() }
    if (this.kw('else')) return { k: 'else' }
    if (this.kw('endif')) return { k: 'endif' }
    if (this.kw('endfor')) return { k: 'endfor' }
    if (this.kw('for')) {
      const a = this.ident()
      let k: string | undefined
      let v = a
      if (this.eat(',')) {
        k = a
        v = this.ident()
      }
      if (!this.kw('in')) this.fail('expected "in"')
      return { k: 'for', h: { k, v, coll: this.expr() } }
    }
    this.fail('unknown template directive')
  }
}

type Directive = { k: 'if'; c: Expr } | { k: 'else' } | { k: 'endif' } | { k: 'endfor' } | { k: 'for'; h: { k?: string; v: string; coll: Expr } }

/** a template that is exactly one `${expr}` keeps the expression's own type (HCL rule) */
function tmplExpr(parts: TmplPart[]): Expr {
  if (parts.length === 0) return { t: 'lit', v: '' }
  if (parts.length === 1 && typeof parts[0] === 'string') return { t: 'lit', v: parts[0] }
  if (parts.length === 1 && typeof parts[0] !== 'string' && parts[0].t === 'interp') return parts[0].e
  return { t: 'tmpl', parts }
}

/** parse one whole expression (an attribute's right-hand side) */
export function parseExpr(src: string): Expr {
  const p = new P(src)
  const e = p.expr()
  p.ws()
  if (p.i < p.s.length) p.fail(`unexpected "${p.peek()}"`)
  return e
}
