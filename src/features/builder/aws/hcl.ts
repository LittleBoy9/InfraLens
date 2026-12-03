/**
 * A tiny HCL writer for the Terraform builder. Output follows `terraform fmt`:
 * two-space indents and `=` aligned across consecutive single-line attributes
 * (a multi-line value, a nested block or a blank line ends the group).
 */

/** a raw HCL expression (`aws_vpc.main.id`, `true`, `"text"`) or a structured value */
export type Val = string | HclObject | HclList | HclCall
export interface HclObject {
  obj: [string, Val][]
}
export interface HclList {
  list: Val[]
}
export interface HclCall {
  fn: string
  arg: Val
}

export interface Block {
  /** header without the brace: `resource "aws_vpc" "main"`, `ingress`, `lifecycle` */
  head: string
  body: Item[]
}
/** `[name, value]` attribute, nested block, `''` blank line or `{ comment }` */
export type Item = [string, Val | undefined] | Block | '' | { comment: string }

const isBlock = (i: Item): i is Block => typeof i === 'object' && !Array.isArray(i) && 'head' in i

/** a quoted HCL string; `${` and `%{` are escaped so the text stays literal */
export function q(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t').replace(/\$\{/g, '$$$${').replace(/%\{/g, '%%{')}"`
}

/** a number literal (falls back when the value is missing or not finite) */
export const n = (v: unknown, fallback: number): string => {
  const x = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return String(Number.isFinite(x) ? x : fallback)
}

export const obj = (entries: [string, Val | undefined][]): HclObject => ({ obj: entries.filter((e): e is [string, Val] => e[1] !== undefined) })
export const list = (items: Val[]): HclList => ({ list: items })
export const call = (fn: string, arg: Val): HclCall => ({ fn, arg })
export const block = (head: string, body: Item[]): Block => ({ head, body })

/** bare object keys: no `-`, which would read like a subtraction to humans (`"awslogs-group" = …`) */
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/
const key = (k: string) => (IDENT.test(k) ? k : q(k))

function render(v: Val, indent: string): string {
  if (typeof v === 'string') return v
  if ('fn' in v) return `${v.fn}(${render(v.arg, indent)})`
  if ('list' in v) {
    const parts = v.list.map((x) => render(x, indent + '  '))
    const flat = `[${parts.join(', ')}]`
    if (!parts.some((p) => p.includes('\n')) && flat.length <= 100) return flat
    return `[\n${parts.map((p) => `${indent}  ${p},`).join('\n')}\n${indent}]`
  }
  if (!v.obj.length) return '{}'
  return `{\n${attrs(v.obj.map(([k, x]) => [key(k), x] as [string, Val]), indent + '  ').join('\n')}\n${indent}}`
}

/** attribute lines with `=` aligned over runs of single-line values */
function attrs(items: [string, Val][], indent: string): string[] {
  const rendered = items.map(([k, v]) => [k, render(v, indent)] as const)
  const out: string[] = []
  let i = 0
  while (i < rendered.length) {
    let j = i
    while (j < rendered.length && !rendered[j][1].includes('\n')) j++
    const width = Math.max(0, ...rendered.slice(i, j).map(([k]) => k.length))
    for (let x = i; x < j; x++) out.push(`${indent}${rendered[x][0].padEnd(width)} = ${rendered[x][1]}`)
    if (j < rendered.length) out.push(`${indent}${rendered[j][0]} = ${rendered[j][1]}`)
    i = j + 1
  }
  return out
}

function body(items: Item[], indent: string): string[] {
  const out: string[] = []
  let run: [string, Val][] = []
  const flush = () => {
    if (run.length) out.push(...attrs(run, indent))
    run = []
  }
  for (const it of items) {
    if (Array.isArray(it)) {
      if (it[1] !== undefined) run.push([it[0], it[1]])
      continue
    }
    flush()
    if (it === '') out.push('')
    else if (isBlock(it)) out.push(...blockLines(it, indent))
    else out.push(...it.comment.split('\n').map((c) => `${indent}# ${c}`))
  }
  flush()
  // no blank lines at the edges, never two in a row
  const clean = out.filter((l, k) => l !== '' || (k > 0 && out[k - 1] !== ''))
  while (clean[0] === '') clean.shift()
  while (clean[clean.length - 1] === '') clean.pop()
  return clean
}

function blockLines(b: Block, indent: string): string[] {
  const inner = body(b.body, indent + '  ')
  return inner.length ? [`${indent}${b.head} {`, ...inner, `${indent}}`] : [`${indent}${b.head} {}`]
}

/** top-level blocks separated by one blank line; a `{ comment }` sticks to the block after it */
export function hclFile(items: Item[], header?: string): string {
  const parts: string[] = []
  let pending: string[] = []
  for (const it of items) {
    if (it === '') continue
    if (!Array.isArray(it) && !isBlock(it)) {
      pending.push(...it.comment.split('\n').map((c) => `# ${c}`))
      continue
    }
    const lines = isBlock(it) ? blockLines(it, '') : attrs([[it[0], it[1]!]], '')
    parts.push([...pending, ...lines].join('\n'))
    pending = []
  }
  if (pending.length) parts.push(pending.join('\n'))
  return `${header ? header.split('\n').map((l) => `# ${l}`).join('\n') + '\n\n' : ''}${parts.join('\n\n')}\n`
}

/** `name = value` lines for a .tfvars file, aligned */
export function tfvars(entries: [string, string][]): string {
  return attrs(entries, '').join('\n')
}
