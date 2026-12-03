/**
 * Shared pieces of the pre-render step: Helm charts and Kustomize overlays are
 * turned into plain Kubernetes manifests (synthetic files) before the adapters run.
 */
import type { SourceFile } from '../model/build'

export type Obj = Record<string, unknown>

export interface RenderError {
  file: string
  line: number
  message: string
}

/** a manifest produced by a renderer; it goes through the Kubernetes adapter like an uploaded file */
export interface RenderedFile extends SourceFile {
  tool: 'helm' | 'kustomize'
  /** the uploaded file(s) it was made from (template, kustomization) */
  from: string
  /** one sentence for the code view, e.g. "Rendered from … with values.yaml" */
  note: string
}

export interface RenderOutput {
  files: RenderedFile[]
  /** uploaded files read by a renderer: they are inputs, not manifests to apply on their own */
  consumed: Set<string>
  errors: RenderError[]
  /** the selected variant (overlay folder / values file) when the user can pick one */
  rootDir?: string
  rootCandidates?: string[]
}

export const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
export const asObj = (v: unknown): Obj => (isObj(v) ? v : {})
export const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
export const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : undefined)

/** `a/b/c.yaml` → `a/b` ('' at the top) */
export const dirname = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
export const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1)

/** join + normalise (`.`, `..`, duplicate slashes); never climbs above the upload root */
export function joinPath(dir: string, rel: string): string {
  const out: string[] = []
  for (const part of `${rel.startsWith('/') ? '' : dir}/${rel}`.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return out.join('/')
}

/** a path for a synthetic file that doesn't collide with an uploaded one */
export function freePath(want: string, taken: Set<string>): string {
  let p = want
  for (let i = 2; taken.has(p); i++) p = want.replace(/(\.ya?ml)?$/, `-${i}$1`)
  taken.add(p)
  return p
}

/** kinds that are not inside a namespace (same list as the Kubernetes adapter) */
export const CLUSTER_SCOPED = new Set([
  'Namespace', 'Node', 'PersistentVolume', 'StorageClass', 'ClusterRole', 'ClusterRoleBinding', 'CustomResourceDefinition',
  'IngressClass', 'PriorityClass', 'RuntimeClass', 'CSIDriver', 'CSINode', 'VolumeSnapshotClass', 'APIService',
  'MutatingWebhookConfiguration', 'ValidatingWebhookConfiguration', 'ValidatingAdmissionPolicy', 'ClusterIssuer',
])

/** deep copy of plain YAML data */
export const clone = <T>(v: T): T => (v === undefined ? v : (structuredClone(v) as T))

/** UTF-8 safe base64 (Secret data) */
export function b64encode(s: string): string {
  let bin = ''
  for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b)
  return btoa(bin)
}

export function b64decode(s: string): string {
  try {
    const bin = atob(s.replace(/\s+/g, ''))
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
  } catch {
    return ''
  }
}

/** SHA-256 hex digest of a UTF-8 string (small, synchronous; used for kustomize name hashes and Helm's sha256sum) */
export function sha256(text: string): string {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
    0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
    0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
    0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
    0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
    0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]
  const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
  const bytes = new TextEncoder().encode(text)
  const len = bytes.length
  const total = Math.ceil((len + 9) / 64) * 64
  const msg = new Uint8Array(total)
  msg.set(bytes)
  msg[len] = 0x80
  const view = new DataView(msg.buffer)
  view.setUint32(total - 8, Math.floor((len * 8) / 0x100000000))
  view.setUint32(total - 4, (len * 8) >>> 0)
  const w = new Uint32Array(64)
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, h] = H
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0
      h = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }
    H[0] = (H[0] + a) >>> 0
    H[1] = (H[1] + b) >>> 0
    H[2] = (H[2] + c) >>> 0
    H[3] = (H[3] + d) >>> 0
    H[4] = (H[4] + e) >>> 0
    H[5] = (H[5] + f) >>> 0
    H[6] = (H[6] + g) >>> 0
    H[7] = (H[7] + h) >>> 0
  }
  return H.map((x) => x.toString(16).padStart(8, '0')).join('')
}
