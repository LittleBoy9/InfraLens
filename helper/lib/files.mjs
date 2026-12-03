/**
 * Validation of the files the browser sends (compose.yaml, .env, nginx config, Dockerfiles)
 * and placeholder app sources for services the builder only has a Dockerfile for.
 */

export const LIMITS = {
  maxFiles: 200,
  maxFileBytes: 512 * 1024,
  maxTotalBytes: 4 * 1024 * 1024,
  maxPathLength: 200,
  maxDepth: 4,
  /** request body cap (JSON overhead on top of the files) */
  maxBodyBytes: 5 * 1024 * 1024,
}

export class InputError extends Error {}

const SEGMENT = /^[A-Za-z0-9._-]+$/
/**
 * Permissions for files written into a run directory. The run directory itself is created
 * private (mkdtemp → 0700), so nothing below it is reachable by other local users. Inside it,
 * build contexts must be world-readable: `COPY` keeps file modes, and the starter images switch
 * to a non-root USER (`node`) that otherwise can't read its own code (`Cannot find module`).
 * `.env` files hold generated passwords and are only read by the Docker CLI, so they stay 0600.
 */
export const DIR_MODE = 0o755
export const fileMode = (path) => (/(^|\/)\.env(\.[\w.-]+)?$/.test(path) ? 0o600 : 0o644)

export const COMPOSE_NAMES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml']

/** a relative path inside the run directory: no absolute paths, no `..`, no odd characters */
export function checkPath(path) {
  if (typeof path !== 'string' || !path) return 'path must be a non-empty string'
  if (path.length > LIMITS.maxPathLength) return `path is longer than ${LIMITS.maxPathLength} characters`
  if (path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:/.test(path)) return 'absolute paths are not allowed'
  if (path.includes('\\')) return 'backslashes are not allowed'
  const parts = path.split('/')
  if (parts.length > LIMITS.maxDepth) return `paths may be at most ${LIMITS.maxDepth} levels deep`
  for (const p of parts) {
    if (p === '' || p === '.' || p === '..') return 'empty, "." and ".." path segments are not allowed'
    if (!SEGMENT.test(p)) return 'only letters, digits, ".", "_" and "-" are allowed in file names'
  }
  return null
}

/** throws InputError with a readable message; returns the files as [{ path, content }] */
export function validateFiles(files) {
  if (!Array.isArray(files) || !files.length) throw new InputError('files must be a non-empty array')
  if (files.length > LIMITS.maxFiles) throw new InputError(`too many files (max ${LIMITS.maxFiles})`)
  const seen = new Set()
  let total = 0
  const out = []
  for (const f of files) {
    if (!f || typeof f !== 'object') throw new InputError('each file must be { path, content }')
    const bad = checkPath(f.path)
    if (bad) throw new InputError(`${JSON.stringify(String(f.path).slice(0, 80))}: ${bad}`)
    if (typeof f.content !== 'string') throw new InputError(`${f.path}: content must be a string`)
    const bytes = Buffer.byteLength(f.content)
    if (bytes > LIMITS.maxFileBytes) throw new InputError(`${f.path} is larger than ${LIMITS.maxFileBytes / 1024} KB`)
    total += bytes
    const key = f.path.toLowerCase()
    if (seen.has(key)) throw new InputError(`duplicate file ${f.path}`)
    seen.add(key)
    out.push({ path: f.path, content: f.content })
  }
  if (total > LIMITS.maxTotalBytes) throw new InputError(`files are larger than ${LIMITS.maxTotalBytes / 1024 / 1024} MB in total`)
  if (!out.some((f) => COMPOSE_NAMES.includes(f.path))) throw new InputError('a compose.yaml at the top level is required')
  return out
}

export const PLACEHOLDER_KINDS = ['node', 'static', 'python', 'go']

const nodeServer = (port) => `// Placeholder written by the InfraLens helper: replace with your app.
const http = require('node:http')
const port = Number(process.env.PORT) || ${port}
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.end('ok\\n')
})
server.listen(port, '0.0.0.0')
process.on('SIGTERM', () => server.close(() => process.exit(0)))
`
const nodeWorker = `// Placeholder written by the InfraLens helper: replace with your worker.
const t = setInterval(() => {}, 1 << 30)
process.on('SIGTERM', () => { clearInterval(t); process.exit(0) })
`
const pkg = (scripts) => JSON.stringify({ name: 'app', version: '1.0.0', private: true, ...(scripts ? { scripts } : {}) }, null, 2) + '\n'
const lock = JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'app', version: '1.0.0' } } }, null, 2) + '\n'

/**
 * Tiny stand-in sources so the starter Dockerfiles build and answer HTTP: the builder knows a
 * service's Dockerfile but not its code. Responses are immediate, so measured numbers show the
 * proxy, network and container limits, not your app's own work.
 */
export function placeholderFiles(service, kind, port) {
  const p = Number.isInteger(port) && port > 0 && port < 65536 ? port : kind === 'static' ? 80 : kind === 'python' ? 8000 : 3000
  const at = (f) => `${service}/${f}`
  switch (kind) {
    case 'node':
      return [
        { path: at('package.json'), content: pkg() },
        { path: at('package-lock.json'), content: lock },
        { path: at('dist/index.js'), content: nodeServer(p) },
        { path: at('dist/worker.js'), content: nodeWorker },
      ]
    case 'static':
      return [
        { path: at('package.json'), content: pkg({ build: 'mkdir -p dist && echo ok > dist/index.html' }) },
        { path: at('package-lock.json'), content: lock },
      ]
    case 'python':
      return [
        { path: at('requirements.txt'), content: 'uvicorn==0.30.6\n' },
        {
          path: at('main.py'),
          content: `# Placeholder written by the InfraLens helper: replace with your app.
async def app(scope, receive, send):
    if scope["type"] != "http":
        return
    await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"text/plain")]})
    await send({"type": "http.response.body", "body": b"ok\\n"})
`,
        },
      ]
    case 'go':
      return [
        { path: at('go.mod'), content: 'module app\n\ngo 1.23\n' },
        { path: at('go.sum'), content: '' },
        {
          path: at('main.go'),
          content: `// Placeholder written by the InfraLens helper: replace with your app.
package main

import (
	"net/http"
	"os"
)

func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "${p}"
	}
	http.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("ok\\n")) })
	http.ListenAndServe(":"+port, nil)
}
`,
        },
      ]
    default:
      return []
  }
}

/**
 * Add placeholders for `{ [service]: { kind, port } }`, but only where the build context has
 * nothing except its Dockerfile (never overwrite or mix with real sources).
 */
export function withPlaceholders(files, placeholders) {
  if (!placeholders || typeof placeholders !== 'object') return { files, added: [] }
  const out = [...files]
  const added = []
  for (const [service, spec] of Object.entries(placeholders)) {
    if (checkPath(service) || service.includes('/') || !spec || !PLACEHOLDER_KINDS.includes(spec.kind)) continue
    const inDir = files.filter((f) => f.path.startsWith(`${service}/`))
    if (inDir.length !== 1 || inDir[0].path !== `${service}/Dockerfile`) continue
    out.push(...placeholderFiles(service, spec.kind, spec.port))
    added.push(service)
  }
  return { files: out, added }
}
