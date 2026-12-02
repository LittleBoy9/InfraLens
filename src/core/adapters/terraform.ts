import { codeOnly, literalValue, parseHcl, type HclAttribute, type HclBlock, type HclFile } from '../parser/hcl'
import { typeInfo } from '../model/catalog'
import type { AdapterResult, InfraNode, NodeKind, SourceFile } from '../model/build'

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
}

/** find traversals like aws_vpc.main.id, var.x, module.m.out, data.t.n.attr */
export function scanRefs(expr: string): RawRef[] {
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
    const parts = (m[2] || '')
      .replace(/\[[^[\]]*\]/g, '')
      .split('.')
      .map((s) => s.trim())
      .filter((s) => s && s !== '*' && !/^\d+$/.test(s))
    out.push({ root: m[1], parts })
    // nested refs inside index brackets: aws_subnet.x[var.i]
    const brackets = (m[2] || '').match(/\[([^[\]]*)\]/g)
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
  prefix: string // '' or 'module.network.'
  modulePath: string[]
  moduleId?: string
  dir: string
  resourceTypes: Set<string>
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
  const pending: { node: InfraNode; scope: Scope; via: string; expr: string; explicit?: boolean }[] = []
  // provider = aws.west: resolved after every file is read (the provider block may come later)
  const pendingProviders: { node: InfraNode; id: string }[] = []
  const providerSet = new Set<string>()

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

  const queueBody = (node: InfraNode, scope: Scope, attrs: HclAttribute[], blocks: HclBlock[], path = '') => {
    for (const a of attrs) {
      const via = path ? `${path}.${a.name}` : a.name
      if (a.name === 'depends_on' && !path) pending.push({ node, scope, via: 'depends_on', expr: a.expr, explicit: true })
      else if ((a.name === 'provider' || a.name === 'providers') && !path) {
        // provider = aws.west
        const m = /^([A-Za-z][\w-]*)(?:\.([\w-]+))?$/.exec(a.expr.trim())
        if (m) {
          pendingProviders.push({ node, id: `provider.${m[1]}${m[2] ? '.' + m[2] : ''}` })
        }
      } else pending.push({ node, scope, via, expr: a.expr })
    }
    for (const b of blocks) {
      const name = b.type === 'dynamic' ? (b.labels[0] ?? 'dynamic') : b.type
      if (b.type === 'lifecycle' || b.type === 'provisioner' || b.type === 'connection') {
        // lifecycle.replace_triggered_by etc still create deps
        queueBody(node, scope, b.attributes, b.blocks, path ? `${path}.${b.type}` : b.type)
        continue
      }
      queueBody(node, scope, b.attributes, b.blocks, path ? `${path}.${name}` : name)
    }
  }

  const buildScope = (dir: string, scope: Scope, depth: number) => {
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
        const n = mkNode(
          {
            id,
            kind: b.type as NodeKind,
            type,
            name,
            ...common,
            attributes: b.attributes,
            blocks: b.blocks,
            count,
            forEach,
            category: ti.category,
            friendly: ti.friendly,
            description: b.type === 'data' ? `Reads existing information (does not create anything): ${ti.description}` : ti.description,
            icon: b.type === 'data' ? 'Search' : ti.icon,
            provider: ti.provider,
          },
          scope,
        )
        providerSet.add(ti.provider)
        queueBody(n, scope, b.attributes, b.blocks)
      } else if (b.type === 'variable' && b.labels[0]) {
        const desc = literalValue(b.attributes.find((a) => a.name === 'description')?.expr ?? '')
        const def = b.attributes.find((a) => a.name === 'default')?.expr
        const vtype = b.attributes.find((a) => a.name === 'type')?.expr
        mkNode(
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
      } else if (b.type === 'output' && b.labels[0]) {
        const desc = literalValue(b.attributes.find((a) => a.name === 'description')?.expr ?? '')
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
          },
          scope,
        )
        queueBody(n, scope, b.attributes.filter((a) => a.name !== 'description'), b.blocks)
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
            },
            scope,
          )
          pending.push({ node: n, scope, via: 'value', expr: a.expr })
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
          },
          scope,
        )
        queueBody(n, scope, b.attributes.filter((a) => a.name !== 'alias'), b.blocks)
      } else if (b.type === 'module' && b.labels[0]) {
        const name = b.labels[0]
        const id = `${scope.prefix}module.${name}`
        const src = literalValue(b.attributes.find((a) => a.name === 'source')?.expr ?? '') ?? ''
        const version = literalValue(b.attributes.find((a) => a.name === 'version')?.expr ?? '')
        const local = /^\.\.?\//.test(src)
        const childDir = local ? joinPath(dir, src) : ''
        const canExpand = local && byDir.has(childDir) && depth < 6
        const n = mkNode(
          {
            id,
            kind: 'module',
            type: 'module',
            name,
            ...common,
            attributes: b.attributes,
            blocks: b.blocks,
            count: b.attributes.find((a) => a.name === 'count')?.expr,
            forEach: b.attributes.find((a) => a.name === 'for_each')?.expr,
            category: 'other',
            friendly: canExpand ? 'Local module' : 'Module',
            description: canExpand
              ? `A reusable group of resources loaded from ${src}. Everything inside the box is created by this module.`
              : `A reusable group of resources from ${src || 'an external source'}${version ? ` (version ${version})` : ''}. Its internals are not included in the upload, so it is shown as a single block.`,
            icon: 'Package',
            source: src,
            version,
            expanded: canExpand,
          },
          scope,
        )
        const meta = new Set(['source', 'version', 'count', 'for_each', 'providers', 'depends_on'])
        if (!canExpand) queueBody(n, scope, b.attributes.filter((a) => !meta.has(a.name) || a.name === 'depends_on'), b.blocks)
        else {
          queueBody(n, scope, b.attributes.filter((a) => a.name === 'depends_on' || a.name === 'count' || a.name === 'for_each'), [])
          const child: Scope = {
            prefix: `${id}.`,
            modulePath: [...scope.modulePath, id],
            moduleId: id,
            dir: childDir,
            resourceTypes: new Set(),
          }
          buildScope(childDir, child, depth + 1)
          // wire module arguments into the child's variables
          for (const a of b.attributes) {
            if (meta.has(a.name)) continue
            const vid = `${child.prefix}var.${a.name}`
            const v = nodes.get(vid)
            if (v) {
              v.value = a.expr
              v.valueFrom = `module "${name}" argument`
              v.requiredHint = undefined
              pending.push({ node: v, scope, via: a.name, expr: a.expr })
            }
          }
        }
      }
    }
  }

  // provider blocks are resolved after all files are read (see pendingProviders)
  const rootScope: Scope = { prefix: '', modulePath: [], dir: rootDir, resourceTypes: new Set() }
  buildScope(rootDir, rootScope, 0)

  // tfvars -> root variables
  for (const f of tfvars) {
    if (dirOf(f.path) !== rootDir) continue
    const pf = parseHcl(f.content, f.path)
    for (const a of pf.attributes) {
      const v = nodes.get(`var.${a.name}`)
      if (v) {
        v.value = a.expr
        v.valueFrom = f.path.split('/').pop()
        v.requiredHint = undefined
      }
    }
  }

  for (const { node, id } of pendingProviders) {
    if (nodes.has(id) && !node.deps.some((d) => d.target === id && d.via === 'provider')) node.deps.push({ target: id, via: 'provider', explicit: false })
  }

  // resolve references
  for (const { node, scope, via, expr, explicit } of pending) {
    const seen = new Set(node.deps.map((d) => d.target + '|' + d.via))
    for (const r of scanRefs(expr)) {
      if (IGNORED_ROOTS.has(r.root)) continue
      let target: string | undefined
      let attr: string | undefined
      const p = r.parts
      if (r.root === 'var' && p[0]) target = `${scope.prefix}var.${p[0]}`
      else if (r.root === 'local' && p[0]) target = `${scope.prefix}local.${p[0]}`
      else if (r.root === 'module' && p[0]) {
        const mid = `${scope.prefix}module.${p[0]}`
        const m = nodes.get(mid)
        if (m?.expanded && p[1] && nodes.has(`${mid}.output.${p[1]}`)) target = `${mid}.output.${p[1]}`
        else target = mid
        attr = p[1]
      } else if (r.root === 'data' && p[0] && p[1]) {
        target = `${scope.prefix}data.${p[0]}.${p[1]}`
        attr = p[2]
      } else if (p[0] && scope.resourceTypes.has(r.root)) {
        target = `${scope.prefix}${r.root}.${p[0]}`
        attr = p[1]
      } else if (p[0] && /_/.test(r.root) && /^[a-z0-9]+_[a-z0-9_]+$/.test(r.root) && !nodes.has(`${scope.prefix}${r.root}.${p[0]}`)) {
        // looks like a resource ref but type isn't declared here
        if (KNOWN_PROVIDER_PREFIXES.has(r.root.split('_')[0])) unresolved.push({ from: node.id, ref: `${r.root}.${p[0]}` })
        continue
      } else continue
      if (!target) continue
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

  return {
    nodes: [...nodes.values()],
    errors,
    unresolved,
    providers: [...providerSet],
    rootDir,
    rootCandidates: candidates,
  }
}
