/**
 * Share links without a backend: the project travels inside the URL fragment
 * (`#v1:p=…` for viewer projects, `#v1:b=…` for builder designs). Browsers never
 * send the fragment to a server, so the code only exists in the link itself.
 *
 * Payload = JSON → deflate-raw (CompressionStream) → base64url.
 * Decoding treats the fragment as untrusted input: size-capped while inflating,
 * strict JSON, and every field checked to be a plain string within limits.
 */
import type { SourceFile } from '../core/model/build'
import type { ViewMode } from '../core/model/view'
import { MAX_FILES, maxBytes } from './files'

export const SHARE_VERSION = 1
/** some chat apps, email clients and URL shorteners cut links longer than this */
export const LONG_LINK_CHARS = 30_000
/** links longer than this are refused (roughly the longest URL Chrome accepts) */
export const MAX_LINK_CHARS = 2_000_000
/** cap on the inflated JSON, so a tiny link can't expand into gigabytes */
export const MAX_JSON_BYTES = 8_000_000
const MAX_PATH = 1024
const MAX_NAME = 200

export interface SharedProject {
  name: string
  files: SourceFile[]
  mode: ViewMode
  /** chosen root module folder, when the user picked one */
  root?: string
}

export type ShareResult =
  | { kind: 'project'; project: SharedProject }
  /** raw design JSON: the builder checks its shape (lib can't know the Design type) */
  | { kind: 'design'; design: unknown }
  | { kind: 'error'; message: string }

export const SHARE_ERRORS = {
  version: 'This share link was made by a different version of InfraLens and cannot be opened here.',
  corrupt: 'This share link is damaged or incomplete. It may have been cut off when it was pasted; ask for the full link.',
  large: 'This share link is too large to open.',
  shape: 'This share link does not contain a project InfraLens can open.',
} as const

const HASH_RE = /^#?v(\d+):([a-z])=(.*)$/s

/** does this location.hash look like a share link (of any version)? */
export const isShareHash = (hash: string) => /^#?v\d+:/.test(hash)

/** `.env*` and `*.tfvars` files often hold real secrets: the share UI leaves them out unless asked */
export const isSecretProne = (path: string) => /(^|\/)\.env(\.[\w.-]+)?$/.test(path) || /\.tfvars$/i.test(path)

/** full URL for a fragment, on the page the app is served from */
export function linkFor(fragment: string, href: string): string {
  const i = href.indexOf('#')
  return `${i < 0 ? href : href.slice(0, i)}#${fragment}`
}

// ------------------------------------------------------------ encode

export async function encodeProject(p: SharedProject): Promise<string> {
  const body: { n: string; m: ViewMode; f: [string, string][]; r?: string } = { n: p.name, m: p.mode, f: p.files.map((f) => [f.path, f.content]) }
  if (p.root !== undefined) body.r = p.root
  return `v${SHARE_VERSION}:p=${await pack(body)}`
}

export async function encodeDesign(design: unknown): Promise<string> {
  return `v${SHARE_VERSION}:b=${await pack(design)}`
}

async function pack(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  return toBase64Url(await pipe(bytes, new CompressionStream('deflate-raw'), Infinity))
}

// ------------------------------------------------------------ decode

/** decode `location.hash`; null when it isn't a share link at all */
export async function decodeShare(hash: string): Promise<ShareResult | null> {
  if (!isShareHash(hash)) return null
  if (hash.length > MAX_LINK_CHARS) return fail('large')
  const m = HASH_RE.exec(hash)
  if (!m) return fail('corrupt')
  if (Number(m[1]) !== SHARE_VERSION) return fail('version')
  const kind = m[2]
  if (kind !== 'p' && kind !== 'b') return fail('version')

  let json: unknown
  try {
    const raw = await pipe(fromBase64Url(m[3]), new DecompressionStream('deflate-raw'), MAX_JSON_BYTES)
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  } catch (e) {
    return fail(e instanceof TooLarge ? 'large' : 'corrupt')
  }
  if (kind === 'b') return isPlainObject(json) ? { kind: 'design', design: json } : fail('shape')
  const project = readProject(json)
  return project ? { kind: 'project', project } : fail('shape')
}

const fail = (why: keyof typeof SHARE_ERRORS): ShareResult => ({ kind: 'error', message: SHARE_ERRORS[why] })

function readProject(v: unknown): SharedProject | null {
  if (!isPlainObject(v) || !Array.isArray(v.f) || v.f.length > MAX_FILES) return null
  const enc = new TextEncoder()
  const files: SourceFile[] = []
  for (const entry of v.f as unknown[]) {
    if (!Array.isArray(entry) || entry.length !== 2) return null
    const [path, content] = entry as unknown[]
    if (typeof path !== 'string' || typeof content !== 'string') return null
    if (!path || path.length > MAX_PATH || path.includes('\0')) return null
    // same per-file limit as uploads (1 MB, plan JSON 25 MB; UTF-8 bytes, checked cheaply by length first)
    const limit = maxBytes(path)
    if (content.length > limit || (content.length * 3 > limit && enc.encode(content).byteLength > limit)) return null
    files.push({ path, content })
  }
  const name = typeof v.n === 'string' && v.n.trim() ? v.n.slice(0, MAX_NAME) : 'Shared project'
  const mode: ViewMode = v.m === 'detailed' ? 'detailed' : 'easy'
  const root = typeof v.r === 'string' && v.r.length <= MAX_PATH ? v.r : undefined
  return { name, files, mode, ...(root !== undefined ? { root } : {}) }
}

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype

// ------------------------------------------------------------ bytes

class TooLarge extends Error {}

/** run bytes through a (de)compression stream, giving up once the output passes `limit` */
async function pipe(input: Uint8Array<ArrayBuffer>, transform: CompressionStream | DecompressionStream, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const reader = new Blob([input]).stream().pipeThrough(transform).getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel().catch(() => {})
      throw new TooLarge()
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.byteLength
  }
  return out
}

export function toBase64Url(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function fromBase64Url(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) throw new Error('not base64url')
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
