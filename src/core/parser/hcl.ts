/**
 * A tolerant HCL (Terraform / OpenTofu) structural parser.
 *
 * It does not evaluate expressions. It splits a file into blocks and
 * attributes, keeping each attribute's raw expression text plus line numbers,
 * which is all we need to build a dependency graph. It understands quoted
 * strings with ${...} / %{...} templates, heredocs, comments, and nested
 * brackets, and recovers from syntax errors line by line.
 */

export interface HclAttribute {
  name: string
  expr: string
  line: number
  /**
   * set by the Terraform adapter: the value as an HCL literal when `expr` folds to a
   * constant the code itself fixes (locals, literals, module arguments — never root
   * variables, count/each or resources). The security checks read this.
   */
  constValue?: string
}

export interface HclBlock {
  type: string
  labels: string[]
  attributes: HclAttribute[]
  blocks: HclBlock[]
  line: number
  endLine: number
  file: string
}

export interface HclFile {
  path: string
  blocks: HclBlock[]
  /** top-level attributes, used by .tfvars files */
  attributes: HclAttribute[]
  errors: { line: number; message: string }[]
}

const isIdentStart = (c: string) => /[A-Za-z_]/.test(c)
const isIdentChar = (c: string) => /[A-Za-z0-9_-]/.test(c)

class Parser {
  src: string
  pos = 0
  file: string
  lineStarts: number[] = [0]
  errors: { line: number; message: string }[] = []

  constructor(src: string, file: string) {
    // drop a UTF-8 BOM so the first block parses (line numbers are unaffected)
    this.src = src.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
    this.file = file
    for (let i = 0; i < this.src.length; i++) if (this.src[i] === '\n') this.lineStarts.push(i + 1)
  }

  lineAt(offset: number): number {
    let lo = 0
    let hi = this.lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.lineStarts[mid] <= offset) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }

  peek(n = 0) {
    return this.src[this.pos + n] ?? ''
  }

  eof() {
    return this.pos >= this.src.length
  }

  /** skip spaces/tabs and comments; newlines too when `newlines` */
  skipTrivia(newlines: boolean) {
    while (!this.eof()) {
      const c = this.peek()
      if (c === ' ' || c === '\t' || (newlines && c === '\n')) {
        this.pos++
      } else if (c === '#' || (c === '/' && this.peek(1) === '/')) {
        while (!this.eof() && this.peek() !== '\n') this.pos++
      } else if (c === '/' && this.peek(1) === '*') {
        const end = this.src.indexOf('*/', this.pos + 2)
        this.pos = end === -1 ? this.src.length : end + 2
      } else break
    }
  }

  readIdent(): string {
    const start = this.pos
    if (!isIdentStart(this.peek())) return ''
    while (!this.eof() && isIdentChar(this.peek())) this.pos++
    return this.src.slice(start, this.pos)
  }

  /** pos at opening quote; returns decoded-ish label text (no template eval) */
  readQuoted(): string {
    const start = this.pos
    this.skipString()
    return this.src.slice(start + 1, this.pos - 1).replace(/\\"/g, '"')
  }

  /** pos at opening quote; moves past the closing quote */
  skipString() {
    this.pos++ // opening "
    while (!this.eof()) {
      const c = this.peek()
      if (c === '\\') {
        this.pos += 2
      } else if (c === '"') {
        this.pos++
        return
      } else if ((c === '$' || c === '%') && this.peek(1) === c && this.peek(2) === '{') {
        this.pos += 3 // $${ / %%{ are escapes for a literal ${ / %{
      } else if ((c === '$' || c === '%') && this.peek(1) === '{') {
        this.pos += 2
        this.skipTemplateExpr()
      } else if (c === '\n') {
        // unterminated string; stop at line end
        return
      } else this.pos++
    }
  }

  /** inside ${ ... }, move past the matching } */
  skipTemplateExpr() {
    let depth = 1
    while (!this.eof()) {
      const c = this.peek()
      if (c === '"') this.skipString()
      else if (c === '{') {
        depth++
        this.pos++
      } else if (c === '}') {
        depth--
        this.pos++
        if (depth === 0) return
      } else this.pos++
    }
  }

  /** pos at `<<`; returns true if a heredoc was consumed */
  trySkipHeredoc(): boolean {
    const m = /^<<-?([A-Za-z_][A-Za-z0-9_]*)[ \t]*\n/.exec(this.src.slice(this.pos, this.pos + 200))
    if (!m) return false
    const marker = m[1]
    this.pos += m[0].length
    while (!this.eof()) {
      const nl = this.src.indexOf('\n', this.pos)
      const lineEnd = nl === -1 ? this.src.length : nl
      const text = this.src.slice(this.pos, lineEnd).trim()
      this.pos = lineEnd
      if (text === marker) return true
      if (nl === -1) break
      this.pos++ // past \n
    }
    return true
  }

  /** read an expression up to the end of the attribute (newline / closing } at depth 0) */
  readExpression(): string {
    const start = this.pos
    let depth = 0
    let lastSignificant = this.pos
    while (!this.eof()) {
      const c = this.peek()
      if (c === '"') {
        this.skipString()
      } else if (c === '<' && this.peek(1) === '<' && this.trySkipHeredoc()) {
        // consumed
      } else if (c === '#' || (c === '/' && this.peek(1) === '/')) {
        if (depth === 0) break
        while (!this.eof() && this.peek() !== '\n') this.pos++
        continue
      } else if (c === '/' && this.peek(1) === '*') {
        const end = this.src.indexOf('*/', this.pos + 2)
        this.pos = end === -1 ? this.src.length : end + 2
        continue
      } else if (c === '(' || c === '[' || c === '{') {
        depth++
        this.pos++
      } else if (c === ')' || c === ']' || c === '}') {
        if (depth === 0) break
        depth--
        this.pos++
      } else if (c === '\n') {
        if (depth === 0) break
        this.pos++
        continue
      } else {
        this.pos++
        if (c === ' ' || c === '\t') continue
      }
      lastSignificant = this.pos
    }
    return this.src.slice(start, Math.max(start, lastSignificant)).trim()
  }

  skipLine() {
    while (!this.eof() && this.peek() !== '\n') this.pos++
  }

  parseBody(inBlock: boolean): { attributes: HclAttribute[]; blocks: HclBlock[] } {
    const attributes: HclAttribute[] = []
    const blocks: HclBlock[] = []
    while (true) {
      this.skipTrivia(true)
      if (this.eof()) {
        if (inBlock) this.errors.push({ line: this.lineAt(this.pos), message: 'Unexpected end of file: missing "}"' })
        break
      }
      const c = this.peek()
      if (c === '}') {
        if (inBlock) {
          this.pos++
          break
        }
        this.errors.push({ line: this.lineAt(this.pos), message: 'Unexpected "}"' })
        this.pos++
        continue
      }
      if (c === ',' || c === ';') {
        this.pos++
        continue
      }
      const startPos = this.pos
      let name = ''
      if (c === '"') name = this.readQuoted()
      else name = this.readIdent()
      if (!name) {
        this.errors.push({ line: this.lineAt(this.pos), message: `Unexpected character "${c}"` })
        this.skipLine()
        continue
      }
      this.skipTrivia(false)
      if ((this.peek() === '=' && this.peek(1) !== '=') || this.peek() === ':') {
        this.pos++
        this.skipTrivia(false)
        const expr = this.readExpression()
        attributes.push({ name, expr, line: this.lineAt(startPos) })
        continue
      }
      // block: labels then {
      const labels: string[] = []
      let ok = true
      while (!this.eof()) {
        this.skipTrivia(false)
        const ch = this.peek()
        if (ch === '{') break
        if (ch === '"') labels.push(this.readQuoted())
        else if (isIdentStart(ch)) labels.push(this.readIdent())
        else {
          ok = false
          break
        }
      }
      if (!ok || this.peek() !== '{') {
        this.errors.push({ line: this.lineAt(startPos), message: `Could not parse "${name}"` })
        this.skipLine()
        continue
      }
      this.pos++ // {
      const body = this.parseBody(true)
      blocks.push({
        type: name,
        labels,
        attributes: body.attributes,
        blocks: body.blocks,
        line: this.lineAt(startPos),
        endLine: this.lineAt(Math.max(startPos, this.pos - 1)),
        file: this.file,
      })
    }
    return { attributes, blocks }
  }
}

export function parseHcl(src: string, path: string): HclFile {
  const p = new Parser(src, path)
  let body: { attributes: HclAttribute[]; blocks: HclBlock[] } = { attributes: [], blocks: [] }
  try {
    body = p.parseBody(false)
  } catch (e) {
    p.errors.push({ line: 1, message: `Parser crashed: ${(e as Error).message}` })
  }
  return { path, blocks: body.blocks, attributes: body.attributes, errors: p.errors }
}

/* ------------------------------------------------------------------ */
/* Expression helpers                                                  */
/* ------------------------------------------------------------------ */

/**
 * Replace literal text inside strings/heredocs with spaces, keeping the code
 * inside ${...} interpolations, so reference scanning only sees real code.
 */
export function codeOnly(expr: string): string {
  let out = ''
  let i = 0
  const n = expr.length

  const template = (end: (i: number) => boolean) => {
    // inside a string or heredoc body
    while (i < n && !end(i)) {
      if (expr[i] === '\\') {
        out += '  '
        i += 2
      } else if ((expr[i] === '$' || expr[i] === '%') && expr[i + 1] === expr[i] && expr[i + 2] === '{') {
        // $${ / %%{ are literal text, not an interpolation
        out += '   '
        i += 3
      } else if ((expr[i] === '$' || expr[i] === '%') && expr[i + 1] === '{') {
        out += '  '
        i += 2
        code(true)
      } else {
        out += expr[i] === '\n' ? '\n' : ' '
        i++
      }
    }
  }

  const code = (inInterp: boolean) => {
    let depth = 0
    while (i < n) {
      const c = expr[i]
      if (c === '"') {
        out += ' '
        i++
        template((j) => expr[j] === '"')
        if (i < n) {
          out += ' '
          i++
        }
      } else if (c === '<' && expr[i + 1] === '<') {
        const m = /^<<-?([A-Za-z_][A-Za-z0-9_]*)[ \t]*\n/.exec(expr.slice(i))
        if (!m) {
          out += c
          i++
          continue
        }
        out += ' '.repeat(m[0].length - 1) + '\n'
        i += m[0].length
        const marker = m[1]
        const re = new RegExp(`\\n[ \\t]*${marker}[ \\t]*(\\n|$)`, 'g')
        re.lastIndex = i - 1
        const em = re.exec(expr)
        const stop = em ? em.index : n
        template((j) => j >= stop)
        if (em) {
          out += ' '.repeat(em[0].length)
          i = em.index + em[0].length
        }
      } else if (inInterp && c === '{') {
        depth++
        out += c
        i++
      } else if (inInterp && c === '}') {
        if (depth === 0) {
          out += ' '
          i++
          return
        }
        depth--
        out += c
        i++
      } else {
        out += c
        i++
      }
    }
  }

  code(false)
  return out
}

/** Returns a plain literal value when the expression is a simple constant */
export function literalValue(expr: string): string | undefined {
  const t = expr.trim()
  if (/^-?\d+(\.\d+)?$/.test(t) || t === 'true' || t === 'false' || t === 'null') return t
  const m = /^"((?:[^"\\$%]|\\.|\$(?!\{)|%(?!\{))*)"$/.exec(t)
  if (m) return m[1].replace(/\\"/g, '"').replace(/\\n/g, '\n')
  return undefined
}
