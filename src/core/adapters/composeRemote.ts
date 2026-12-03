/**
 * Remote Compose sources: `include:` / `extends.file` entries that point at a git
 * repository, an OCI artifact or a URL instead of a file next to the compose file.
 *
 * InfraLens never downloads them (no third-party requests, ever). Instead the user
 * adds the file(s) and they are mapped to the reference:
 *
 * - **Provided files** live under a deterministic virtual folder, `root` below:
 *   `.remote/<host>/<repo>@<ref>/<path>` (git, OCI) or `.remote/<host>/<url dir>/<file>`
 *   (plain URLs). They are ordinary project files, so they show in the code panel and
 *   travel in share links.
 * - **Auto-mapping** (`findProvided`): if no file is under `root`, an uploaded file is
 *   used when its path ends with `<folder>/<path in the repo>` and `<folder>` is named
 *   after the repository: `repo`, `repo-<ref>`, `repo-<ref without a leading v>` (GitHub
 *   archive downloads) or `repo@<ref>` (case-insensitive; shortest path wins). For a URL
 *   the folder is the URL's last directory (or its host).
 *
 * When the reference names a folder (no `.yml` / `.yaml` path), Compose looks for
 * compose.yaml, compose.yml, docker-compose.yml, docker-compose.yaml in it, in that order.
 */
import type { SourceFile } from '../model/build'
import { dirOf, joinPath } from './composeMerge'

export type RemoteKind = 'git' | 'oci' | 'http' | 'other'

export interface RemoteRef {
  /** as written in the compose file */
  raw: string
  kind: RemoteKind
  /** registry / git host (with port), or the URL scheme for unknown schemes */
  host: string
  /** repository path (`org/repo`), OCI repository, or the URL's directory */
  repo: string
  /** branch / tag / commit (git), tag or digest (OCI); undefined = default branch / `latest` */
  ref?: string
  /** path inside the repository / artifact ('' = its root folder) */
  path: string
  /** `path` is a folder: Compose looks for a default compose file name in it */
  isDir: boolean
  /** virtual folder provided files are placed in */
  root: string
  /** short text for people: `github.com/org/repo @ v1 → compose.yaml` */
  label: string
  /** shorter still, for a diagram card: `org/repo @ v1`, `acme/stack:1.4`, `monitoring/compose.yaml` */
  name: string
}

/** one remote reference in the project and what it resolved to */
export interface RemoteInclude {
  ref: RemoteRef
  via: 'include' | 'extends'
  /** compose file that holds the reference, and its line */
  file: string
  line: number
  /** project file used for it (provided or auto-mapped); undefined = still missing */
  mapped?: string
  /** placeholder node shown while it is missing */
  nodeId?: string
}

/** virtual folder for files the user provides for remote references */
export const REMOTE_DIR = '.remote'
/** `InfraNode.type` of the placeholder card for a remote reference that has no file yet */
export const REMOTE_INCLUDE_TYPE = 'remote include'

/** the one-line explanation shown wherever a remote source is missing */
export const NO_DOWNLOAD_TEXT = "InfraLens doesn't download remote includes — that would send requests to third parties. Add the file and it will be used."

export const KIND_TEXT: Record<RemoteKind, string> = { git: 'Git repository', oci: 'OCI artifact', http: 'URL', other: 'Remote URL' }

/** Compose's default file names, in the order it looks for them in a folder */
export const DEFAULT_COMPOSE_NAMES = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml']

/** a path in include: / extends.file that is not a local file */
export const isRemoteRef = (p: string) => /^([a-z][\w+.-]*:\/\/|git@)/i.test(p.trim())

const GIT_HOSTS = /^(www\.)?(github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)$/i

/** one safe path segment (no separators, no `.`/`..`) */
const seg = (s: string) => {
  const out = s.replace(/[^\w.@+-]+/g, '_')
  return out === '.' || out === '..' || !out ? '_' : out
}
const segs = (p: string) => p.split('/').filter((s) => s && s !== '.').map(seg)
const isYamlPath = (p: string) => /\.ya?ml$/i.test(p)
const cleanPath = (p: string) => joinPath(p.replace(/^\/+/, ''))

/** classify a remote reference; undefined for local paths */
export function parseRemoteRef(raw: string): RemoteRef | undefined {
  const s = raw.trim()
  if (!isRemoteRef(s)) return undefined
  let kind: RemoteKind
  let host = ''
  let repo = ''
  let ref: string | undefined
  let path = ''

  // `#ref:path` (Compose / BuildKit git fragment); `#ref` alone is a ref
  const gitFragment = (frag: string) => {
    const f = decodeURIComponentSafe(frag.replace(/^#/, ''))
    if (!f) return
    const i = f.indexOf(':')
    ref = (i < 0 ? f : f.slice(0, i)) || undefined
    path = i < 0 ? '' : cleanPath(f.slice(i + 1))
  }

  const scp = /^git@([^:/]+):([^#?]*)(\?[^#]*)?(#.*)?$/i.exec(s)
  if (scp) {
    kind = 'git'
    host = scp[1]
    repo = scp[2]
    queryRef(scp[3])
    gitFragment(scp[4] ?? '')
  } else if (/^oci:\/\//i.test(s)) {
    kind = 'oci'
    const body = s.slice(6).replace(/[?#].*$/, '')
    const slash = body.indexOf('/')
    host = slash < 0 ? body : body.slice(0, slash)
    let rest = slash < 0 ? '' : body.slice(slash + 1)
    const at = rest.indexOf('@')
    if (at >= 0) {
      ref = rest.slice(at + 1) || undefined
      rest = rest.slice(0, at)
    } else {
      const colon = rest.lastIndexOf(':')
      if (colon > rest.lastIndexOf('/')) {
        ref = rest.slice(colon + 1) || undefined
        rest = rest.slice(0, colon)
      }
    }
    repo = rest
  } else {
    let url: URL | undefined
    try {
      url = new URL(s)
    } catch {
      url = undefined
    }
    const scheme = (url?.protocol ?? s.slice(0, s.indexOf(':') + 1)).replace(/:$/, '').toLowerCase()
    host = url?.host || scheme
    const pathname = cleanPath(decodeURIComponentSafe(url?.pathname ?? ''))
    const parts = pathname.split('/').filter(Boolean)
    const gitScheme = /^(git|ssh|git\+ssh|git\+https?|ssh\+git)$/.test(scheme)
    const gitLike = gitScheme || /\.git$/i.test(pathname) || (/^https?$/.test(scheme) && GIT_HOSTS.test(url?.hostname ?? '') && parts.length === 2)
    if (gitLike) {
      kind = 'git'
      repo = pathname
      queryRef(url?.search)
      gitFragment(url?.hash ?? '')
    } else {
      kind = /^https?$/.test(scheme) ? 'http' : 'other'
      if (kind === 'other') host = [scheme, url?.host].filter(Boolean).join('/')
      const file = parts.length && isYamlPath(parts[parts.length - 1]) ? parts.pop()! : ''
      repo = parts.join('/')
      path = file
    }
  }

  // `?ref=…&subdir=…` (newer BuildKit form); the fragment wins when both are given
  function queryRef(search: string | undefined) {
    if (!search) return
    const q = new URLSearchParams(search)
    ref = q.get('ref') || undefined
    path = cleanPath(q.get('subdir') ?? '')
  }

  repo = repo.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  const isDir = !path || !isYamlPath(path)
  const versioned = kind === 'git' || kind === 'oci'
  const shownRef = ref ?? (kind === 'oci' ? 'latest' : undefined)
  const root = [REMOTE_DIR, ...segs(host), ...segs(repo)].join('/') + (versioned ? `@${seg(ref ?? (kind === 'oci' ? 'latest' : 'HEAD'))}` : '')
  const where = [host, repo].filter(Boolean).join('/')
  const label =
    kind === 'oci'
      ? `${where}${ref?.includes(':') ? `@${ref}` : `:${shownRef}`}`
      : kind === 'git'
        ? `${where}${ref ? ` @ ${ref}` : ''}${path ? ` → ${path}` : ''}`
        : [where, path].filter(Boolean).join('/')
  const name =
    kind === 'oci'
      ? label.slice(host.length + 1)
      : kind === 'git'
        ? `${repo || host}${ref ? ` @ ${ref}` : ''}`
        : [repo.split('/').pop(), path].filter(Boolean).join('/') || host
  return { raw: s, kind, host, repo, ref, path, isDir, root, label, name }
}

function decodeURIComponentSafe(s: string) {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/** paths (relative to `ref.root`) Compose would load for this reference, in order */
export function remoteTargets(ref: RemoteRef): string[] {
  return ref.isDir ? DEFAULT_COMPOSE_NAMES.map((n) => joinPath(ref.path, n)) : [ref.path]
}

/** where a file for this reference is expected (shown to the user) */
export const expectedPath = (ref: RemoteRef) => `${ref.root}/${remoteTargets(ref)[0]}`

/** folder names an uploaded copy of the repository / artifact may have (lower-case) */
function folderNames(ref: RemoteRef): Set<string> {
  const base = (ref.repo.split('/').pop() || ref.host).toLowerCase()
  const names = new Set([base])
  if (ref.ref && ref.kind !== 'http') {
    const r = ref.ref.toLowerCase()
    for (const v of [r, r.replace(/^v(?=\d)/, '')]) {
      names.add(`${base}-${v}`)
      names.add(`${base}-${seg(v)}`)
    }
    names.add(`${base}@${r}`)
    names.add(`${base}@${seg(r)}`)
  }
  return names
}

/**
 * The project file to use for a remote reference: a provided file under `ref.root`,
 * else an uploaded copy in a folder named after the repository (see the file header).
 */
export function findProvided(ref: RemoteRef, paths: Iterable<string>): string | undefined {
  const all = [...paths]
  const have = new Set(all)
  const targets = remoteTargets(ref)
  for (const t of targets) if (have.has(`${ref.root}/${t}`)) return `${ref.root}/${t}`
  const names = folderNames(ref)
  for (const t of targets) {
    const hits = all.filter((p) => {
      if (p.startsWith(`${REMOTE_DIR}/`) || !p.endsWith(`/${t}`)) return false
      const folder = p.slice(0, -(t.length + 1)).split('/').pop() ?? ''
      return names.has(folder.toLowerCase())
    })
    if (hits.length) return hits.sort((a, b) => a.length - b.length || a.localeCompare(b))[0]
  }
  return undefined
}

export type Placement = { ok: true; files: SourceFile[]; target: string } | { ok: false; error: string }

/**
 * Put files the user picked for a remote reference under its virtual folder.
 * The file the reference points at is found by name (the deepest match of its path wins),
 * and everything in the same folder tree keeps its place relative to it, so a whole
 * repository folder works as well as the single compose file. A lone YAML file is used
 * whatever its name.
 */
export function placeProvided(ref: RemoteRef, picked: SourceFile[]): Placement {
  if (!picked.length) return { ok: false, error: 'No files were selected.' }
  const targets = remoteTargets(ref)
  // anchor = picked file sharing the longest path suffix with a target
  let best: { file: SourceFile; target: string; k: number } | undefined
  for (const f of picked) {
    const fp = f.path.split('/')
    for (const t of targets) {
      const tp = t.split('/')
      let k = 0
      while (k < fp.length && k < tp.length && fp[fp.length - 1 - k] === tp[tp.length - 1 - k]) k++
      if (k && (!best || k > best.k || (k === best.k && f.path.length < best.file.path.length))) best = { file: f, target: t, k }
    }
  }
  let anchorDir: string
  let targetDir: string
  let target: string
  if (best) {
    anchorDir = best.file.path.split('/').slice(0, -best.k).join('/')
    targetDir = best.target.split('/').slice(0, -best.k).join('/')
    target = best.target
  } else {
    const yaml = picked.filter((f) => isYamlPath(f.path))
    if (yaml.length !== 1) {
      const want = targets.map((t) => t.split('/').pop()).filter((v, i, a) => a.indexOf(v) === i).join(' or ')
      return { ok: false, error: `None of these files is ${want}. Pick the file ${ref.label} points at, or the folder that contains it.` }
    }
    anchorDir = dirOf(yaml[0].path)
    target = targets[0]
    targetDir = dirOf(target)
    // the lone YAML file stands in for the target whatever it is called
    const files = picked
      .filter((f) => f === yaml[0] || inside(f.path, anchorDir))
      .map((f) => ({ path: f === yaml[0] ? `${ref.root}/${target}` : joinPath(ref.root, targetDir, rel(f.path, anchorDir)), content: f.content }))
    return { ok: true, files: dedupe(files), target: `${ref.root}/${target}` }
  }
  const files = picked.filter((f) => inside(f.path, anchorDir)).map((f) => ({ path: joinPath(ref.root, targetDir, rel(f.path, anchorDir)), content: f.content }))
  return { ok: true, files: dedupe(files), target: `${ref.root}/${target}` }
}

const inside = (p: string, dir: string) => !dir || p.startsWith(`${dir}/`)
const rel = (p: string, dir: string) => (dir ? p.slice(dir.length + 1) : p)
// joinPath drops `..`, so two picked paths can land on one virtual path: keep the first
function dedupe(files: SourceFile[]) {
  const seen = new Set<string>()
  return files.filter((f) => !seen.has(f.path) && !!seen.add(f.path))
}
