/**
 * Patch engines used by the Kustomize renderer:
 * - strategic merge (the common subset of `kubectl patch --type strategic`)
 * - JSON patch (RFC 6902: add / remove / replace / copy / move / test)
 */
import { clone, isObj, type Obj } from './common'

/** returned by `strategicMerge` when the patch deletes the whole object (`$patch: delete`) */
export const DELETED = Symbol('deleted')

/**
 * Merge keys for lists of maps, as in the Kubernetes API (patchMergeKey). Other lists are replaced.
 * `ports` is keyed by `containerPort` in containers and by `port` in a Service.
 */
const MERGE_KEYS: Record<string, string[]> = {
  containers: ['name'],
  initContainers: ['name'],
  ephemeralContainers: ['name'],
  env: ['name'],
  volumes: ['name'],
  volumeMounts: ['mountPath'],
  volumeDevices: ['devicePath'],
  imagePullSecrets: ['name'],
  ports: ['containerPort', 'port'],
  hostAliases: ['ip'],
  topologySpreadConstraints: ['topologyKey'],
  conditions: ['type'],
  ownerReferences: ['uid'],
}

const mergeKeyFor = (field: string | undefined, base: unknown[], patch: unknown[]): string | undefined => {
  const keys = field ? MERGE_KEYS[field] : undefined
  if (!keys) return undefined
  const items = [...base, ...patch].filter(isObj)
  if (items.length !== base.length + patch.length) return undefined // a list of scalars: replaced
  return keys.find((k) => patch.every((p) => isObj(p) && (k in p || p.$patch === 'delete' || '$patch' in p)) && items.some((i) => k in i))
}

const stripDirectives = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.filter((x) => !(isObj(x) && x.$patch === 'delete')).map(stripDirectives)
  if (!isObj(v)) return v
  const out: Obj = {}
  for (const [k, x] of Object.entries(v)) if (!k.startsWith('$')) out[k] = stripDirectives(x)
  return out
}

/**
 * Strategic merge patch: maps merge recursively, `key: null` removes a key, lists of
 * containers/env/ports/volumes… merge by their key, other lists are replaced, and
 * `$patch: delete` / `$patch: replace` work on maps and list items.
 */
export function strategicMerge(base: unknown, patch: unknown, field?: string): unknown {
  if (isObj(patch)) {
    if (patch.$patch === 'delete') return DELETED
    if (patch.$patch === 'replace' || !isObj(base)) return stripDirectives(patch)
    const out: Obj = { ...base }
    for (const [k, v] of Object.entries(patch)) {
      if (k.startsWith('$')) continue
      if (v === null) {
        delete out[k]
        continue
      }
      const merged = strategicMerge(out[k], v, k)
      if (merged === DELETED) delete out[k]
      else out[k] = merged
    }
    return out
  }
  if (Array.isArray(patch)) {
    // `- $patch: replace` as an item replaces the whole list with the other items
    if (patch.some((p) => isObj(p) && p.$patch === 'replace' && Object.keys(p).length === 1))
      return stripDirectives(patch.filter((p) => !(isObj(p) && p.$patch === 'replace')))
    if (!Array.isArray(base)) return stripDirectives(patch)
    const key = mergeKeyFor(field, base, patch)
    if (!key) return stripDirectives(patch)
    const out = base.map((b) => clone(b))
    for (const p of patch as Obj[]) {
      const at = out.findIndex((b) => isObj(b) && p[key] !== undefined && b[key] === p[key])
      if (p.$patch === 'delete') {
        if (at >= 0) out.splice(at, 1)
        continue
      }
      if (at >= 0) {
        const merged = strategicMerge(out[at], p, undefined)
        if (merged === DELETED) out.splice(at, 1)
        else out[at] = merged
      } else out.push(stripDirectives(p))
    }
    return out
  }
  return patch
}

// ------------------------------------------------------------------ JSON patch (RFC 6902)

export interface JsonPatchOp {
  op: string
  path: string
  from?: string
  value?: unknown
}

const parsePointer = (p: unknown): string[] => {
  if (typeof p !== 'string') throw new Error('a JSON patch operation needs a "path" string')
  if (p === '') return []
  if (!p.startsWith('/')) throw new Error(`path "${p}" must start with "/"`)
  return p
    .slice(1)
    .split('/')
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
}

const deepEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]))
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a)
    return ka.length === Object.keys(b).length && ka.every((k) => k in b && deepEqual(a[k], b[k]))
  }
  return false
}

const arrayIndex = (arr: unknown[], tok: string, forAdd: boolean): number => {
  if (tok === '-' && forAdd) return arr.length
  if (!/^(0|[1-9]\d*)$/.test(tok)) throw new Error(`"${tok}" is not an array index`)
  const i = Number(tok)
  if (i > arr.length || (!forAdd && i === arr.length)) throw new Error(`index ${i} is out of range`)
  return i
}

function parentOf(doc: unknown, tokens: string[], path: string): unknown {
  let cur = doc
  for (const t of tokens.slice(0, -1)) {
    if (Array.isArray(cur)) cur = cur[arrayIndex(cur, t, false)]
    else if (isObj(cur) && t in cur) cur = cur[t]
    else throw new Error(`path "${path}" does not exist`)
  }
  if (!Array.isArray(cur) && !isObj(cur)) throw new Error(`path "${path}" does not exist`)
  return cur
}

function getAt(doc: unknown, path: string): unknown {
  let cur = doc
  for (const t of parsePointer(path)) {
    if (Array.isArray(cur)) cur = cur[arrayIndex(cur, t, false)]
    else if (isObj(cur) && t in cur) cur = cur[t]
    else throw new Error(`path "${path}" does not exist`)
  }
  return cur
}

function addAt(doc: unknown, path: string, value: unknown): unknown {
  const tokens = parsePointer(path)
  if (!tokens.length) return value
  const parent = parentOf(doc, tokens, path)
  const last = tokens[tokens.length - 1]
  if (Array.isArray(parent)) parent.splice(arrayIndex(parent, last, true), 0, value)
  else (parent as Obj)[last] = value
  return doc
}

function removeAt(doc: unknown, path: string): unknown {
  const tokens = parsePointer(path)
  if (!tokens.length) throw new Error('cannot remove the whole document')
  const parent = parentOf(doc, tokens, path)
  const last = tokens[tokens.length - 1]
  if (Array.isArray(parent)) parent.splice(arrayIndex(parent, last, false), 1)
  else if (last in (parent as Obj)) delete (parent as Obj)[last]
  else throw new Error(`path "${path}" does not exist`)
  return doc
}

/** apply RFC 6902 operations to a copy of `doc`; throws with a readable message on failure */
export function jsonPatch(doc: unknown, ops: unknown): unknown {
  if (!Array.isArray(ops)) throw new Error('a JSON patch must be a list of operations')
  let out = clone(doc)
  for (const [i, raw] of ops.entries()) {
    if (!isObj(raw)) throw new Error(`operation ${i + 1} is not a map`)
    const op = raw as unknown as JsonPatchOp
    try {
      switch (op.op) {
        case 'add':
          out = addAt(out, op.path, clone(op.value))
          break
        case 'remove':
          out = removeAt(out, op.path)
          break
        case 'replace':
          getAt(out, op.path) // must exist
          out = parsePointer(op.path).length ? addAt(removeAt(out, op.path), op.path, clone(op.value)) : clone(op.value)
          break
        case 'copy':
          out = addAt(out, op.path, clone(getAt(out, op.from ?? '')))
          break
        case 'move': {
          const v = getAt(out, op.from ?? '')
          out = addAt(removeAt(out, op.from ?? ''), op.path, v)
          break
        }
        case 'test':
          if (!deepEqual(getAt(out, op.path), op.value)) throw new Error(`test failed: "${op.path}" is not ${JSON.stringify(op.value)}`)
          break
        default:
          throw new Error(`unknown op "${String(op.op)}"`)
      }
    } catch (e) {
      throw new Error(`operation ${i + 1} (${String(op.op)} ${String(op.path)}): ${(e as Error).message}`)
    }
  }
  return out
}
