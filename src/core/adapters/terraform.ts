import { codeOnly, literalValue, parseHcl, type HclAttribute, type HclBlock, type HclFile } from '../parser/hcl'
import { typeInfo } from '../model/catalog'
import { looksSecret, type AdapterResult, type InfraNode, type NodeKind, type SourceFile } from '../model/build'
import { evaluate } from '../hcl/eval'
import { instanceKey, showValue } from '../hcl/value'
import { EMPTY_SCOPE, MAX_INSTANCES, ModEnv, displayAttrs, displayValue, expandMeta, foldBody, type Inst, type InstKey, type VarInput } from './terraformEval'

const IGNORED_ROOTS = new Set(['each', 'count', 'self', 'path', 'terraform', 'null', 'true', 'false', 'for', 'in', 'if'])

function dirOf(path: string) {
  const i = path.lastIndexOf('/')
  return i === -1 ? '' : path.slice(0, i)
}

function joinPath(dir: string, rel: string) {
  const parts = (dir ? dir.split('/') : []).concat(rel.split('/'))
  const out: string[] = []
  for (const p of parts) {
    if (!p || p === '.') continue
    if (p === '..') out.pop()
    else out.push(p)
  }
  return out.join('/')
}

interface RawRef {
  root: string
  parts: string[]
  /**
   * the instance selector right after the block address (`aws_subnet.x[<index>]`,
   * `data.t.n[<index>]`, `module.m[<index>]`) as source text; '*' for a splat
   */
  index?: string
}

const SEG = /\s*\.\s*([A-Za-z_][\w-]*|\*|\d+)|\s*\[([^[\]]*)\]/y

/** find traversals like aws_vpc.main.id, var.x, module.m.out, data.t.n.attr */
export function scanRefs(expr: string): RawRef[] {
  // codeOnly keeps every character position, so offsets map back onto `expr`
  const code = codeOnly(expr)
  const out: RawRef[] = []
  const re = /([A-Za-z_][\w-]*)((?:\s*\.\s*(?:[A-Za-z_][\w-]*|\*|\d+)|\s*\[[^[\]]*\])*)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(code))) {
    const prev = code[m.index - 1]
    if (prev && /[\w.\])]/.test(prev)) continue
    // skip function calls and object keys like `name = `
    const after = code.slice(re.lastIndex).match(/^\s*(\(|=(?!=)|:(?!:))/)
    if (after && !m[2]) continue
    const tail = m[2] || ''
    const parts = tail
      .replace(/\[[^[\]]*\]/g, '')
      .split('.')
      .map((s) => s.trim())
      .filter((s) => s && s !== '*' && !/^\d+$/.test(s))
    // segments in order, to find the instance selector after the address
    const tailAt = m.index + m[1].length
    const segs: { name?: string; index?: string }[] = []
    for (let pos = 0; pos < tail.length; ) {
      SEG.lastIndex = pos
      const sm = SEG.exec(tail)
      if (!sm) break
      if (sm[1] !== undefined) segs.push({ name: sm[1] })
      else {
        const open = tail.indexOf('[', pos)
        segs.push({ index: expr.slice(tailAt + open + 1, tailAt + SEG.lastIndex - 1) })
      }
      pos = SEG.lastIndex
    }
    const depth = m[1] === 'data' ? 2 : 1
    const sel = segs.slice(0, depth).every((s) => s.name && s.name !== '*') ? segs[depth] : undefined
    const index = sel?.index !== undefined ? (sel.index.trim() === '*' ? '*' : sel.index) : sel?.name === '*' ? '*' : sel?.name && /^\d+$/.test(sel.name) ? sel.name : undefined
    out.push({ root: m[1], parts, index })
    // nested refs inside index brackets: aws_subnet.x[var.i]
    const brackets = tail.match(/\[([^[\]]*)\]/g)
    if (brackets) for (const b of brackets) out.push(...scanRefs(b.slice(1, -1)))
  }
  return out
}

const KNOWN_PROVIDER_PREFIXES = new Set(['aws', 'azurerm', 'google', 'kubernetes', 'random'])

/** override.tf / *_override.tf: merged into the matching block instead of declaring a new one */
export const isOverrideFile = (p: string) => /(^|\/)([^/]*_)?override\.(tf|tofu)$/.test(p)

interface DirBlock {
  file: string
  block: HclBlock
}

const blockKey = (b: HclBlock) =>
  [b.type, ...b.labels, b.type === 'provider' ? (literalValue(b.attributes.find((a) => a.name === 'alias')?.expr ?? '') ?? '') : ''].join('\u0000')

/** apply Terraform override-file semantics: attributes replace by name, nested block types replace wholesale */
export function mergeOverrides(files: HclFile[]): DirBlock[] {
  const out: DirBlock[] = []
  const byKey = new Map<string, number>()
  const add = (file: string, block: HclBlock) => {
    if (block.type !== 'locals' && block.type !== 'terraform') byKey.set(blockKey(block), out.length)
    out.push({ file, block })
  }
  for (const f of files) if (!isOverrideFile(f.path)) for (const b of f.blocks) add(f.path, b)
  const ordered = files.filter((f) => isOverrideFile(f.path)).sort((a, b) => a.path.localeCompare(b.path))
  for (const f of ordered)
    for (const b of f.blocks) {
      if (b.type === 'locals') {
        // each local replaces the one with the same name, wherever it was declared
        const rest: HclAttribute[] = []
        for (const a of b.attributes) {
          const hit = out.find((x) => x.block.type === 'locals' && x.block.attributes.some((y) => y.name === a.name))
          if (hit) hit.block = { ...hit.block, attributes: hit.block.attributes.map((y) => (y.name === a.name ? a : y)) }
          else rest.push(a)
        }
        if (rest.length) add(f.path, { ...b, attributes: rest })
        continue
      }
      const i = byKey.get(blockKey(b))
      if (i === undefined) {
        add(f.path, b)
        continue
      }
      const base = out[i].block
      const names = new Set(b.attributes.map((a) => a.name))
      const types = new Set(b.blocks.map((x) => x.type))
      out[i] = {
        file: out[i].file,
        block: {
          ...base,
          attributes: [...base.attributes.filter((a) => !names.has(a.name)), ...b.attributes],
          blocks: [...base.blocks.filter((x) => !types.has(x.type)), ...b.blocks],
        },
      }
    }
  return out
}

interface Scope {
  prefix: string // '' or 'module.network.' / 'module.network["a"].'
  modulePath: string[]
  moduleId?: string
  dir: string
  resourceTypes: Set<string>
}

/** where an expression is evaluated: its module instance and, for a count / for_each copy, its count.index / each */
interface EvalCtx {
  env: ModEnv
  inst?: Inst
}

const MODULE_META = new Set(['source', 'version', 'count', 'for_each', 'providers', 'depends_on'])

const short = (s: string, n = 60) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n - 1) + '…' : t
}

/** note on one copy of a count / for_each block */
function instanceNote(total: number, ik: InstKey, count: string | undefined): string {
  if (ik.inst.count !== undefined) return `Copy ${ik.inst.count + 1} of ${total}, made by count = ${short(count ?? '')} (count.index = ${ik.inst.count}).`
  const each = ik.inst.each!
  const value = showValue(each.value, 80)
  return `One of ${total} copies made by for_each (each.key = ${JSON.stringify(each.key)}${typeof each.value === 'string' && each.value === each.key ? '' : `, each.value = ${value}`}).`
}

/** note on a counted block drawn once: none, or too many to draw */
function collapsedNote(total: number, count: string | undefined): string {
  const what = count !== undefined ? `count = ${short(count)}` : 'for_each'
  if (total === 0) return count !== undefined ? `${what} is 0: nothing is created.` : 'for_each is empty: nothing is created.'
  return `${what} makes ${total} copies; they are drawn as one block (more than ${MAX_INSTANCES}).`
}

export function terraformAdapter(files: SourceFile[], chosenRoot?: string): AdapterResult {
  const tfFiles = files.filter((f) => /\.(tf|tofu)$/.test(f.path))
  const tfvars = files.filter((f) => /\.tfvars$/.test(f.path) || /\.auto\.tfvars$/.test(f.path))
  const parsed = tfFiles.map((f) => parseHcl(f.content, f.path))
  const byDir = new Map<string, HclFile[]>()
  for (const p of parsed) {
    const d = dirOf(p.path)
    if (!byDir.has(d)) byDir.set(d, [])
    byDir.get(d)!.push(p)
  }
  const mergedByDir = new Map<string, DirBlock[]>()
  const dirBlocks = (dir: string) => {
    let m = mergedByDir.get(dir)
    if (!m) mergedByDir.set(dir, (m = mergeOverrides(byDir.get(dir) ?? [])))
    return m
  }

  // module dirs referenced from other dirs
  const usedAsModule = new Set<string>()
  for (const [dir, pf] of byDir) {
    for (const f of pf)
      for (const b of f.blocks)
        if (b.type === 'module') {
          const src = b.attributes.find((a) => a.name === 'source')
          const lit = src && literalValue(src.expr)
          if (lit && /^\.\.?\//.test(lit)) usedAsModule.add(joinPath(dir, lit))
        }
  }
  const candidates = [...byDir.keys()]
    .filter((d) => !usedAsModule.has(d))
    .sort((a, b) => {
      const da = a ? a.split('/').length : 0
      const db = b ? b.split('/').length : 0
      if (da !== db) return da - db
      const ca = byDir.get(a)!.reduce((s, f) => s + f.blocks.length, 0)
      const cb = byDir.get(b)!.reduce((s, f) => s + f.blocks.length, 0)
      return cb - ca
    })
  const rootDir = chosenRoot !== undefined && byDir.has(chosenRoot) ? chosenRoot : (candidates[0] ?? '')

  const nodes = new Map<string, InfraNode>()
  const errors: AdapterResult['errors'] = []
  for (const p of parsed) for (const e of p.errors) errors.push({ file: p.path, ...e })
  const unresolved: AdapterResult['unresolved'] = []
  // refs to resolve later: node id -> list of (attribute name, expr, scope)
  const pending: { node: InfraNode; scope: Scope; ctx: EvalCtx; via: string; expr: string; explicit?: boolean }[] = []
  // provider = aws.west: resolved after every file is read (the provider block may come later)
  const pendingProviders: { node: InfraNode; id: string }[] = []
  const providerSet = new Set<string>()
  // block address → its instance node ids, when count / for_each was expanded
  const instancesOf = new Map<string, string[]>()
  // evaluated after every node exists
  const varNodes: { node: InfraNode; env: ModEnv; name: string }[] = []
  const localNodes: { node: InfraNode; env: ModEnv; name: string }[] = []

  // .tfvars → root variable values (needed before anything is evaluated)
  const rootInputs = new Map<string, { expr: string; file: string }>()
  for (const f of tfvars) {
    if (dirOf(f.path) !== rootDir) continue
    const pf = parseHcl(f.content, f.path)
    for (const a of pf.attributes) rootInputs.set(a.name, { expr: a.expr, file: f.path.split('/').pop()! })
  }

  /** the uploaded folder a module call expands into, if any */
  const moduleDir = (dir: string, call: HclBlock, depth: number): string | undefined => {
    const src = literalValue(call.attributes.find((a) => a.name === 'source')?.expr ?? '') ?? ''
    if (!/^\.\.?\//.test(src)) return undefined
    const childDir = joinPath(dir, src)
    return byDir.has(childDir) && depth < 6 ? childDir : undefined
  }
  const relPath = (dir: string) => (dir === rootDir ? '.' : rootDir && dir.startsWith(rootDir + '/') ? dir.slice(rootDir.length + 1) : dir || '.')
  const makeEnv = (dir: string, prefix: string, depth: number, input: (name: string) => VarInput | undefined, isRoot: boolean): ModEnv =>
    new ModEnv({
      dir,
      prefix,
      depth,
      isRoot,
      pathModule: relPath(dir),
      pathRoot: '.',
      blocks: dirBlocks(dir).map((d) => d.block),
      input,
      child: (parent, call, ik) => {
        const cd = moduleDir(parent.opts.dir, call, parent.opts.depth)
        if (cd === undefined) return undefined
        // module arguments feed the child's variables, evaluated where the call is (with its count / each)
        return makeEnv(cd, `${parent.prefix}module.${call.labels[0]}${ik?.key ?? ''}.`, parent.opts.depth + 1, (v) => {
          if (MODULE_META.has(v)) return undefined
          const a = call.attributes.find((x) => x.name === v)
          return a ? { expr: a.expr, scope: parent.scope(ik?.inst), constScope: parent.scope(undefined, true) } : undefined
        }, false)
      },
    })
  const rootEnv = makeEnv(
    rootDir,
    '',
    0,
    (v) => {
      const i = rootInputs.get(v)
      return i ? { expr: i.expr, scope: EMPTY_SCOPE } : undefined
    },
    true,
  )

  const mkNode = (partial: Partial<InfraNode> & Pick<InfraNode, 'id' | 'kind' | 'type' | 'name' | 'file' | 'line' | 'endLine'>, scope: Scope): InfraNode => {
    const base: InfraNode = {
      format: 'terraform',
      modulePath: scope.modulePath,
      moduleId: scope.moduleId,
      attributes: [],
      blocks: [],
      deps: [],
      category: 'other',
      friendly: partial.type,
      description: '',
      icon: 'Box',
      provider: '',
      ...partial,
    }
    nodes.set(base.id, base)
    return base
  }

  const queueBody = (node: InfraNode, scope: Scope, ctx: EvalCtx, attrs: HclAttribute[], blocks: HclBlock[], path = '') => {
    for (const a of attrs) {
      const via = path ? `${path}.${a.name}` : a.name
      if (a.name === 'depends_on' && !path) pending.push({ node, scope, ctx, via: 'depends_on', expr: a.expr, explicit: true })
      else if ((a.name === 'provider' || a.name === 'providers') && !path) {
        // provider = aws.west
        const m = /^([A-Za-z][\w-]*)(?:\.([\w-]+))?$/.exec(a.expr.trim())
        if (m) {
          pendingProviders.push({ node, id: `provider.${m[1]}${m[2] ? '.' + m[2] : ''}` })
        }
      } else pending.push({ node, scope, ctx, via, expr: a.expr })
    }
    for (const b of blocks) {
      const name = b.type === 'dynamic' ? (b.labels[0] ?? 'dynamic') : b.type
      if (b.type === 'lifecycle' || b.type === 'provisioner' || b.type === 'connection') {
        // lifecycle.replace_triggered_by etc still create deps
        queueBody(node, scope, ctx, b.attributes, b.blocks, path ? `${path}.${b.type}` : b.type)
        continue
      }
      queueBody(node, scope, ctx, b.attributes, b.blocks, path ? `${path}.${name}` : name)
    }
  }

  const buildScope = (dir: string, scope: Scope, depth: number, env: ModEnv) => {
    const blocks = dirBlocks(dir)
    // collect resource types first so refs can be recognised
    for (const { block: b } of blocks) if (b.type === 'resource' && b.labels[0]) scope.resourceTypes.add(b.labels[0])

    for (const { file, block: b } of blocks) {
      const common = { file, line: b.line, endLine: b.endLine }
      if ((b.type === 'resource' || b.type === 'data') && b.labels.length >= 2) {
        const [type, name] = b.labels
        const ti = typeInfo(type)
        const id = `${scope.prefix}${b.type === 'data' ? 'data.' : ''}${type}.${name}`
        const count = b.attributes.find((a) => a.name === 'count')?.expr
        const forEach = b.attributes.find((a) => a.name === 'for_each')?.expr
        const exp = expandMeta(count, forEach, env.scope())
        // literal-folded copies for the security checks (same for every copy)
        const folded = foldBody(b.attributes, b.blocks, env.scope(undefined, true))
        const make = (ik?: InstKey) => {
          const n = mkNode(
            {
              id: id + (ik?.key ?? ''),
              kind: b.type as NodeKind,
              type,
              name: name + (ik?.key ?? ''),
              ...common,
              attributes: folded.attributes,
              blocks: folded.blocks,
              count: ik ? undefined : count,
              forEach: ik ? undefined : forEach,
              category: ti.category,
              friendly: ti.friendly,
              description: b.type === 'data' ? `Reads existing information (does not create anything): ${ti.description}` : ti.description,
              icon: b.type === 'data' ? 'Search' : ti.icon,
              provider: ti.provider,
              instanceOf: ik ? id : undefined,
              instanceKey: ik?.key,
              evaluated: displayAttrs(b.attributes, env.scope(ik?.inst), looksSecret),
            },
            scope,
          )
          queueBody(n, scope, { env, inst: ik?.inst }, b.attributes, b.blocks)
          return n
        }
        providerSet.add(ti.provider)
        if ((exp.kind === 'count' || exp.kind === 'each') && exp.keys.length) {
          instancesOf.set(
            id,
            exp.keys.map((ik) => {
              const n = make(ik)
              n.notes = [instanceNote(exp.total, ik, count)]
              return n.id
            }),
          )
        } else {
          const n = make()
          if (exp.kind === 'count' || exp.kind === 'each') {
            n.instances = exp.total
            n.notes = [collapsedNote(exp.total, count)]
            if (exp.total === 0) n.creatable = false
          }
        }
      } else if (b.type === 'variable' && b.labels[0]) {
        const desc = literalValue(b.attributes.find((a) => a.name === 'description')?.expr ?? '')
        const def = b.attributes.find((a) => a.name === 'default')?.expr
        const vtype = b.attributes.find((a) => a.name === 'type')?.expr
        const n = mkNode(
          {
            id: `${scope.prefix}var.${b.labels[0]}`,
            kind: 'variable',
            type: vtype ? `variable (${vtype.replace(/\s+/g, ' ').slice(0, 40)})` : 'variable',
            name: b.labels[0],
            ...common,
            attributes: b.attributes,
            blocks: b.blocks,
            category: 'other',
            friendly: 'Input variable',
            description: desc || 'An input value that can be set from the command line, a .tfvars file, environment variables or (for modules) by the caller.',
            icon: 'Variable',
            provider: '',
            value: def,
            valueFrom: def !== undefined ? 'default' : undefined,
            requiredHint: def === undefined ? `Must be provided (e.g. -var, a *.tfvars file or TF_VAR_${b.labels[0]}).` : undefined,
          },
          scope,
        )
        varNodes.push({ node: n, env, name: b.labels[0] })
      } else if (b.type === 'output' && b.labels[0]) {
        const desc = literalValue(b.attributes.find((a) => a.name === 'description')?.expr ?? '')
        const sensitive = literalValue(b.attributes.find((a) => a.name === 'sensitive')?.expr ?? '') === 'true'
        const n = mkNode(
          {
            id: `${scope.prefix}output.${b.labels[0]}`,
            kind: 'output',
            type: 'output',
            name: b.labels[0],
            ...common,
            attributes: b.attributes,
            blocks: b.blocks,
            friendly: 'Output',
            description: desc || 'A value exported after apply; shown in the CLI and readable by parent modules or other stacks.',
            icon: 'LogOut',
            value: b.attributes.find((a) => a.name === 'value')?.expr,
            evaluated: displayAttrs(b.attributes, env.scope(), (k) => sensitive || looksSecret(k)),
          },
          scope,
        )
        queueBody(n, scope, { env }, b.attributes.filter((a) => a.name !== 'description'), b.blocks)
      } else if (b.type === 'locals') {
        for (const a of b.attributes) {
          const n = mkNode(
            {
              id: `${scope.prefix}local.${a.name}`,
              kind: 'local',
              type: 'local',
              name: a.name,
              file,
              line: a.line,
              endLine: a.line + a.expr.split('\n').length - 1,
              attributes: [a],
              friendly: 'Local value',
              description: 'A named expression computed inside the module, used to avoid repeating logic.',
              icon: 'Braces',
              value: a.expr,
              evaluated: displayAttrs([a], env.scope(), looksSecret),
            },
            scope,
          )
          localNodes.push({ node: n, env, name: a.name })
          pending.push({ node: n, scope, ctx: { env }, via: 'value', expr: a.expr })
        }
      } else if (b.type === 'provider' && b.labels[0] && depth === 0) {
        const alias = literalValue(b.attributes.find((a) => a.name === 'alias')?.expr ?? '')
        const pname = b.labels[0]
        const n = mkNode(
          {
            id: `provider.${pname}${alias ? '.' + alias : ''}`,
            kind: 'provider',
            type: 'provider',
            name: alias ? `${pname}.${alias}` : pname,
            ...common,
            attributes: b.attributes,
            blocks: b.blocks,
            friendly: 'Provider',
            description: `Configures the ${pname} plugin (credentials, region, …) that talks to the cloud API.`,
            icon: 'Plug',
            provider: pname,
            evaluated: displayAttrs(b.attributes, env.scope(), looksSecret),
          },
          scope,
        )
        queueBody(n, scope, { env }, b.attributes.filter((a) => a.name !== 'alias'), b.blocks)
      } else if (b.type === 'module' && b.labels[0]) {
        const name = b.labels[0]
        const id = `${scope.prefix}module.${name}`
        const src = literalValue(b.attributes.find((a) => a.name === 'source')?.expr ?? '') ?? ''
        const version = literalValue(b.attributes.find((a) => a.name === 'version')?.expr ?? '')
        const count = b.attributes.find((a) => a.name === 'count')?.expr
        const forEach = b.attributes.find((a) => a.name === 'for_each')?.expr
        const childDir = moduleDir(dir, b, depth)
        const exp = env.expansion(name)
        const counted = exp.kind === 'count' || exp.kind === 'each'
        const none = counted && exp.total === 0
        const canExpand = childDir !== undefined && !none
        const keys: (InstKey | undefined)[] = counted && exp.keys.length ? exp.keys : [undefined]
        const ids: string[] = []
        for (const ik of keys) {
          const mid = id + (ik?.key ?? '')
          const ctx: EvalCtx = { env, inst: ik?.inst }
          const n = mkNode(
            {
              id: mid,
              kind: 'module',
              type: 'module',
              name: name + (ik?.key ?? ''),
              ...common,
              attributes: b.attributes,
              blocks: b.blocks,
              count: ik ? undefined : count,
              forEach: ik ? undefined : forEach,
              category: 'other',
              friendly: canExpand ? 'Local module' : 'Module',
              description: canExpand
                ? `A reusable group of resources loaded from ${src}. Everything inside the box is created by this module.`
                : `A reusable group of resources from ${src || 'an external source'}${version ? ` (version ${version})` : ''}. Its internals are not included in the upload, so it is shown as a single block.`,
              icon: 'Package',
              source: src,
              version,
              expanded: canExpand,
              instanceOf: ik ? id : undefined,
              instanceKey: ik?.key,
              evaluated: displayAttrs(b.attributes, env.scope(ik?.inst), looksSecret),
            },
            scope,
          )
          ids.push(mid)
          if (ik && counted) n.notes = [instanceNote(exp.total, ik, count)]
          else if (counted) {
            n.instances = exp.total
            n.notes = [collapsedNote(exp.total, count)]
            if (none) n.creatable = false
          }
          if (!canExpand) {
            queueBody(n, scope, ctx, b.attributes.filter((a) => !MODULE_META.has(a.name) || a.name === 'depends_on'), b.blocks)
            continue
          }
          queueBody(n, scope, ctx, b.attributes.filter((a) => a.name === 'depends_on' || a.name === 'count' || a.name === 'for_each'), [])
          const child: Scope = {
            prefix: `${mid}.`,
            modulePath: [...scope.modulePath, mid],
            moduleId: mid,
            dir: childDir,
            resourceTypes: new Set(),
          }
          buildScope(childDir, child, depth + 1, env.child(name, ik)!)
          // wire module arguments into the child's variables
          for (const a of b.attributes) {
            if (MODULE_META.has(a.name)) continue
            const v = nodes.get(`${child.prefix}var.${a.name}`)
            if (v) {
              v.value = a.expr
              v.valueFrom = `module "${name}" argument`
              v.requiredHint = undefined
              pending.push({ node: v, scope, ctx, via: a.name, expr: a.expr })
            }
          }
        }
        if (counted && exp.keys.length) instancesOf.set(id, ids)
      }
    }
  }

  // provider blocks are resolved after all files are read (see pendingProviders)
  const rootScope: Scope = { prefix: '', modulePath: [], dir: rootDir, resourceTypes: new Set() }
  buildScope(rootDir, rootScope, 0, rootEnv)

  // tfvars -> root variables
  for (const [name, { expr, file }] of rootInputs) {
    const v = nodes.get(`var.${name}`)
    if (v) {
      v.value = expr
      v.valueFrom = file
      v.requiredHint = undefined
    }
  }

  // evaluated values of variables set by an expression (module arguments), local cycles
  for (const { node, env, name } of varNodes) {
    if (node.value === undefined || literalValue(node.value) !== undefined) continue
    const shown = displayValue(env.variable(name), looksSecret(name))
    if (shown !== undefined && shown !== node.value.trim()) node.resolved = shown
  }
  for (const { node, env, name } of localNodes)
    if (env.cycles.has(name)) (node.notes ??= []).push('This local refers back to itself through other locals (a cycle). Terraform rejects that, so its value is not evaluated.')

  for (const { node, id } of pendingProviders) {
    if (nodes.has(id) && !node.deps.some((d) => d.target === id && d.via === 'provider')) node.deps.push({ target: id, via: 'provider', explicit: false })
  }

  /** instance key picked by `x.y[<index>]`, when it evaluates (count.index / each.key are known per copy) */
  const selectKey = (raw: string | undefined, ctx: EvalCtx): string | undefined => {
    if (raw === undefined || raw === '*') return undefined
    const v = evaluate(raw, ctx.env.scope(ctx.inst))
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return instanceKey(v)
    if (typeof v === 'string') return instanceKey(v)
    return undefined
  }
  /** a block address → the node(s) a reference to it means: one copy, or every copy */
  const pick = (base: string, key: string | undefined): string[] => {
    const ids = instancesOf.get(base)
    if (!ids) return [base]
    if (key !== undefined && ids.includes(base + key)) return [base + key]
    return ids
  }

  // resolve references
  for (const { node, scope, ctx, via, expr, explicit } of pending) {
    const seen = new Set(node.deps.map((d) => d.target + '|' + d.via))
    for (const r of scanRefs(expr)) {
      if (IGNORED_ROOTS.has(r.root)) continue
      let targets: string[] = []
      let attr: string | undefined
      const p = r.parts
      if (r.root === 'var' && p[0]) targets = [`${scope.prefix}var.${p[0]}`]
      else if (r.root === 'local' && p[0]) targets = [`${scope.prefix}local.${p[0]}`]
      else if (r.root === 'module' && p[0]) {
        targets = pick(`${scope.prefix}module.${p[0]}`, selectKey(r.index, ctx)).map((mid) =>
          nodes.get(mid)?.expanded && p[1] && nodes.has(`${mid}.output.${p[1]}`) ? `${mid}.output.${p[1]}` : mid,
        )
        attr = p[1]
      } else if (r.root === 'data' && p[0] && p[1]) {
        targets = pick(`${scope.prefix}data.${p[0]}.${p[1]}`, selectKey(r.index, ctx))
        attr = p[2]
      } else if (p[0] && scope.resourceTypes.has(r.root)) {
        targets = pick(`${scope.prefix}${r.root}.${p[0]}`, selectKey(r.index, ctx))
        attr = p[1]
      } else if (p[0] && /_/.test(r.root) && /^[a-z0-9]+_[a-z0-9_]+$/.test(r.root) && !nodes.has(`${scope.prefix}${r.root}.${p[0]}`)) {
        // looks like a resource ref but type isn't declared here
        if (KNOWN_PROVIDER_PREFIXES.has(r.root.split('_')[0])) unresolved.push({ from: node.id, ref: `${r.root}.${p[0]}` })
        continue
      } else continue
      for (const target of targets) {
        if (!nodes.has(target)) {
          unresolved.push({ from: node.id, ref: target })
          continue
        }
        if (target === node.id) continue
        const key = target + '|' + via
        if (seen.has(key)) continue
        seen.add(key)
        node.deps.push({ target, via, attr, explicit: !!explicit })
      }
    }
  }

  return {
    nodes: [...nodes.values()],
    errors,
    unresolved,
    providers: [...providerSet],
    rootDir,
    rootCandidates: candidates,
  }
}
