/**
 * Dockerfile checks. Each file is re-split into instructions with the
 * adapter's parser so rules see full instruction text and exact lines.
 * Values built from `$ARG` / `${ARG}` are references and never flagged.
 */
import type { Project } from '../model/build'
import { detectFormat } from '../adapters/detect'
import { parseDockerfile } from '../adapters/dockerfile'
import type { Hit, Rule } from './types'
import { isSecretName } from './secrets'

interface Instr {
  op: string
  args: string
  line: number
}

interface Stage {
  nodeId: string
  /** FROM argument */
  base: string
  /** earlier stage this one starts from */
  parent?: Stage
  instrs: Instr[]
  line: number
}

export interface DockerFileInfo {
  path: string
  stages: Stage[]
  /** instructions before the first FROM (global ARGs) */
  preamble: Instr[]
  /** final stage plus the stages it starts FROM: their files and ENV end up in the image */
  finalChain: Stage[]
}

export function dockerfiles(p: Project): DockerFileInfo[] {
  const out: DockerFileInfo[] = []
  for (const f of p.files) {
    if (detectFormat(f) !== 'dockerfile') continue
    const { instrs } = parseDockerfile(f.content)
    const stages: (Stage & { alias?: string })[] = []
    const preamble: Instr[] = []
    for (const ins of instrs) {
      if (ins.op === 'FROM') {
        const toks = ins.args.split(/\s+/).filter((t) => t && !t.startsWith('--'))
        const base = toks[0] ?? 'scratch'
        const asIdx = toks.findIndex((t) => t.toLowerCase() === 'as')
        const alias = asIdx > 0 ? toks[asIdx + 1] : undefined
        const parent = stages.find((s) => s.alias?.toLowerCase() === base.toLowerCase()) ?? (/^\d+$/.test(base) ? stages[Number(base)] : undefined)
        stages.push({ nodeId: `${f.path}#stage.${alias ?? stages.length}`, base, parent, alias, instrs: [], line: ins.line })
      } else (stages.at(-1)?.instrs ?? preamble).push(ins)
    }
    if (!stages.length) continue
    const finalChain: Stage[] = []
    for (let s: Stage | undefined = stages.at(-1); s && !finalChain.includes(s); s = s.parent) finalChain.push(s)
    out.push({ path: f.path, stages, preamble, finalChain })
  }
  return out
}

const perFile = (check: (d: DockerFileInfo, p: Project) => Hit[]) => (p: Project) =>
  dockerfiles(p).flatMap((d) => check(d, p).map((h) => ({ file: d.path, ...h })).filter((h) => p.nodes.has(h.nodeId)))

/** base images that already run as an unprivileged user */
const NONROOT_BASE = /(nonroot|rootless|unprivileged|^cgr\.dev\/chainguard\/)/i
const ROOT_USER = /^(root|0)(:.*)?$/

/** names set by ENV (KEY=value … or legacy KEY value) */
export function envNames(args: string): string[] {
  if (/^[A-Za-z_]\w*\s*=/.test(args)) return [...args.matchAll(/(?:^|\s)([A-Za-z_]\w*)=/g)].map((m) => m[1])
  const m = /^([A-Za-z_]\w*)/.exec(args)
  return m ? [m[1]] : []
}

const PIPE_TO_SHELL = /\b(curl|wget)\b[^|;&\n]*\|\s*(sudo\s+)?(-?\w*\/)*(ba|z|da|k)?sh\b/
const APT_INSTALL = /\bapt(-get)?\s+(-\S+\s+)*install\b/
const APT_CLEAN = /rm\s+-[rf]+\s+[^;&|]*\/var\/lib\/apt\/lists/
const APK_ADD = /\bapk\s+(-\S+\s+)*add\b/
const CACHE_MOUNT = /--mount=[^\s]*type=cache[^\s]*\/var\/(cache|lib)\/(apt|apk)/

export const DOCKERFILE_RULES: Rule[] = [
  {
    id: 'docker-root-user', format: 'dockerfile', severity: 'medium', title: 'Container runs as root',
    why: 'The final stage never switches to another USER, so the app runs as root inside the container. Any bug that lets an attacker run code gives them root, which makes escaping to the host much easier.',
    fix: 'Create and switch to an unprivileged user at the end, e.g.\nRUN addgroup -S app && adduser -S app -G app\nUSER app\n(or use a non-root base such as nginxinc/nginx-unprivileged or distroless :nonroot).',
    check: perFile((d) => {
      const final = d.finalChain[0]
      // the last USER in the chain wins (an earlier stage's USER is inherited)
      let user: Instr | undefined
      for (const s of d.finalChain) if ((user = s.instrs.findLast((i) => i.op === 'USER'))) break
      if (user) return ROOT_USER.test(user.args.trim()) ? [{ nodeId: final.nodeId, line: user.line, title: 'Container explicitly runs as root' }] : []
      const root = d.finalChain.at(-1)!
      if (NONROOT_BASE.test(root.base) || root.base.includes('$')) return []
      return [{ nodeId: final.nodeId, line: final.line }]
    }),
  },
  {
    id: 'docker-add-remote', format: 'dockerfile', severity: 'medium', title: 'ADD downloads from a URL',
    why: 'ADD <url> fetches a file at build time without verifying it: if the server or connection is compromised, the build silently ships whatever it got.',
    fix: 'Use ADD --checksum=sha256:<hash> <url> …, or RUN curl -fsSL <url> -o file && echo "<sha256>  file" | sha256sum -c -.',
    check: perFile((d) => d.stages.flatMap((s) => s.instrs.filter((i) => i.op === 'ADD' && /(^|\s)https?:\/\//i.test(i.args) && !/--checksum=/.test(i.args)).map((i) => ({ nodeId: s.nodeId, line: i.line })))),
  },
  {
    id: 'docker-curl-pipe-shell', format: 'dockerfile', severity: 'medium', title: 'Script piped from the internet into a shell',
    why: 'curl … | sh runs whatever the server returns at build time, unverified. A compromised or hijacked URL runs arbitrary code in your image.',
    fix: 'Download to a file, verify its checksum or signature, then run it: RUN curl -fsSLo install.sh <url> && echo "<sha256>  install.sh" | sha256sum -c - && sh install.sh',
    check: perFile((d) => d.stages.flatMap((s) => s.instrs.filter((i) => i.op === 'RUN' && PIPE_TO_SHELL.test(i.args)).map((i) => ({ nodeId: s.nodeId, line: i.line })))),
  },
  {
    id: 'docker-image-tag', format: 'dockerfile', severity: 'low', title: 'Base image not pinned to a version',
    why: 'Without a tag (or with :latest) each build can start from a different base image, so builds are not reproducible and a breaking or malicious upstream change slips in unnoticed.',
    fix: 'Pin a version, e.g. FROM node:20.15-alpine (or a digest: node@sha256:…).',
    check: perFile((d) =>
      d.stages.flatMap((s) => {
        const img = s.base
        if (s.parent || img.toLowerCase() === 'scratch' || img.includes('$') || img.includes('@')) return []
        const last = img.split('/').pop() ?? ''
        const tag = last.includes(':') ? last.slice(last.lastIndexOf(':') + 1) : undefined
        if (tag !== undefined && tag !== 'latest') return []
        return [{ nodeId: `${d.path}#image.${img}`, line: s.line, title: tag ? `Base image ${img} uses :latest` : `Base image ${img} has no tag` }]
      }),
    ),
  },
  {
    id: 'docker-secret-env', format: 'dockerfile', severity: 'high', title: 'Secret in ENV',
    why: 'ENV values are stored in the image metadata: anyone who can pull the image reads them with docker inspect, and they stay in every container started from it.',
    fix: 'Pass secrets at run time (docker run -e / Compose secrets), or for build-time use RUN --mount=type=secret,id=npm_token … and docker build --secret id=npm_token,env=NPM_TOKEN.',
    check: perFile((d) => {
      const hits: Hit[] = []
      for (const s of d.stages)
        for (const i of s.instrs) {
          if (i.op === 'ENV')
            for (const k of envNames(i.args).filter(isSecretName))
              hits.push({ nodeId: s.nodeId, line: i.line, title: `Secret in ENV ${k}`, ...(d.finalChain.includes(s) ? {} : { severity: 'medium' as const, why: `ENV ${k} is set in an intermediate stage; it does not reach the final image, but it is stored in that stage's layers and build cache.` }) })
          if (i.op === 'ARG') {
            const k = /^([A-Za-z_]\w*)/.exec(i.args)?.[1]
            if (k && isSecretName(k)) hits.push({ nodeId: s.nodeId, line: i.line, severity: 'medium', title: `Secret passed as build arg ${k}`, why: 'Build args are recorded in the image history (docker history shows them) and in the build cache, so the secret leaks to anyone with the image.' })
          }
        }
      for (const i of d.preamble) {
        const k = i.op === 'ARG' ? /^([A-Za-z_]\w*)/.exec(i.args)?.[1] : undefined
        if (k && isSecretName(k)) hits.push({ nodeId: `${d.path}#arg.${k}`, line: i.line, severity: 'medium', title: `Secret passed as build arg ${k}`, why: 'Build args are recorded in the image history (docker history shows them) and in the build cache, so the secret leaks to anyone with the image.' })
      }
      return hits
    }),
  },
  {
    id: 'docker-package-cache', format: 'dockerfile', severity: 'low', title: 'Package manager cache left in the image',
    why: 'apt-get install / apk add keep their package index in the layer, adding tens of MB to every pull and deploy for nothing.',
    fix: 'Clean up in the same RUN: apt-get update && apt-get install -y --no-install-recommends … && rm -rf /var/lib/apt/lists/*  (Alpine: apk add --no-cache …).',
    check: perFile((d) =>
      d.finalChain.flatMap((s) =>
        s.instrs
          .filter((i) => i.op === 'RUN' && !CACHE_MOUNT.test(i.args) && ((APT_INSTALL.test(i.args) && !APT_CLEAN.test(i.args)) || (APK_ADD.test(i.args) && !/--no-cache\b/.test(i.args))))
          .map((i) => ({ nodeId: s.nodeId, line: i.line })),
      ),
    ),
  },
]
