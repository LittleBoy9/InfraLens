/**
 * Dockerfile / Containerfile adapter.
 *
 * Graph: base images → build stages → final image, with stage-to-stage links
 * from `FROM <stage>`, `COPY --from=<stage>` and `RUN --mount=…,from=<stage>`,
 * and build args (ARG) feeding the instructions that use them.
 */
import type { AdapterResult, Dep, InfraNode, SourceFile } from '../model/build'
import type { HclAttribute } from '../parser/hcl'

interface Instr {
  op: string
  args: string
  line: number
  endLine: number
}

/** split into logical instructions: line continuations, comments and heredocs */
export function parseDockerfile(src: string): { instrs: Instr[]; errors: { line: number; message: string }[] } {
  const lines = src.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n')
  const escapeDirective = /^#\s*escape\s*=\s*(\S)/i.exec(lines.find((l) => l.trim()) ?? '')
  const esc = escapeDirective?.[1] ?? '\\'
  const instrs: Instr[] = []
  const errors: { line: number; message: string }[] = []
  let i = 0
  while (i < lines.length) {
    const raw = lines[i]
    const t = raw.trim()
    if (!t || t.startsWith('#')) {
      i++
      continue
    }
    const start = i
    let text = t
    // line continuation
    while (text.endsWith(esc) && i + 1 < lines.length) {
      text = text.slice(0, -1)
      // comment and blank lines inside a continuation are skipped; the instruction keeps going
      while (i + 1 < lines.length && (!lines[i + 1].trim() || lines[i + 1].trim().startsWith('#'))) i++
      if (i + 1 >= lines.length) break
      i++
      text += ' ' + lines[i].trim()
    }
    // heredocs: RUN <<EOF … EOF (possibly several)
    const heredocs = [...text.matchAll(/<<-?\s*["']?([A-Za-z_][\w]*)["']?/g)].map((m) => m[1])
    for (const marker of heredocs) {
      const body: string[] = []
      while (i + 1 < lines.length) {
        i++
        if (lines[i].trim() === marker) break
        body.push(lines[i])
      }
      text += '\n' + body.join('\n')
    }
    const m = /^([A-Za-z]+)\s*([\s\S]*)$/.exec(text)
    if (!m) errors.push({ line: start + 1, message: `Could not read "${t.slice(0, 40)}"` })
    else instrs.push({ op: m[1].toUpperCase(), args: m[2].trim(), line: start + 1, endLine: i + 1 })
    i++
  }
  return { instrs, errors }
}

const BASE_IMAGES: [RegExp, string, string][] = [
  [/^scratch$/, 'Empty image', 'Starts from nothing at all: only the files you copy in exist.'],
  [/distroless/, 'Distroless image', 'A minimal runtime image with no shell or package manager: small and harder to attack.'],
  [/(^|\/)node(:|$)/, 'Node.js runtime', 'Official Node.js image with node and npm installed.'],
  [/(^|\/)(python|pypy)(:|$)/, 'Python runtime', 'Official Python image with python and pip installed.'],
  [/(^|\/)(golang|go)(:|$)/, 'Go toolchain', 'Official Go image with the Go compiler.'],
  [/(openjdk|temurin|corretto|(^|\/)maven|(^|\/)gradle|jdk|jre)/, 'Java runtime', 'A Java (JDK/JRE) image.'],
  [/(dotnet|aspnet)/, '.NET runtime', 'A Microsoft .NET SDK or runtime image.'],
  [/(^|\/)rust(:|$)/, 'Rust toolchain', 'Official Rust image with cargo.'],
  [/(^|\/)(php)(:|$)/, 'PHP runtime', 'Official PHP image.'],
  [/(^|\/)(ruby)(:|$)/, 'Ruby runtime', 'Official Ruby image.'],
  [/(^|\/)nginx/, 'NGINX web server', 'NGINX, commonly used to serve static files or as a reverse proxy.'],
  [/(^|\/)alpine(:|$)/, 'Alpine Linux', 'A tiny (~5 MB) Linux base image.'],
  [/(^|\/)(ubuntu|debian|centos|fedora|rockylinux|almalinux|amazonlinux)(:|$)/, 'Linux distribution', 'A general-purpose Linux base image.'],
  [/(^|\/)busybox/, 'BusyBox', 'A tiny image with basic Unix tools.'],
]

function baseInfo(image: string) {
  for (const [re, name, desc] of BASE_IMAGES) if (re.test(image.toLowerCase())) return { name, desc }
  return { name: 'Base image', desc: 'A pre-built image pulled from a registry.' }
}

const varRefs = (s: string) => [...s.matchAll(/\$\{?([A-Za-z_][\w]*)/g)].map((m) => m[1])

export function dockerfileAdapter(files: SourceFile[]): AdapterResult {
  const nodes: InfraNode[] = []
  const errors: AdapterResult['errors'] = []
  const unresolved: AdapterResult['unresolved'] = []

  for (const f of files) {
    const { instrs, errors: errs } = parseDockerfile(f.content)
    for (const e of errs) errors.push({ file: f.path, ...e })
    const P = `${f.path}#`
    const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : ''
    const imageName = (dir.split('/').pop() || f.path.split('/').pop() || 'image').replace(/^Dockerfile\.?/i, '') || 'app'

    const mk = (n: Partial<InfraNode> & Pick<InfraNode, 'id' | 'kind' | 'type' | 'name' | 'line' | 'endLine'>): InfraNode => {
      const node: InfraNode = {
        format: 'dockerfile',
        file: f.path,
        modulePath: [],
        attributes: [],
        blocks: [],
        deps: [],
        category: 'container',
        friendly: n.type,
        description: '',
        icon: 'Box',
        provider: 'docker',
        ...n,
      }
      nodes.push(node)
      return node
    }

    const args = new Map<string, InfraNode>() // build args by name
    const images = new Map<string, InfraNode>() // external images by ref
    const stages: { node: InfraNode; key: string; alias?: string; index: number; base: string; lastLine: number; steps: number }[] = []

    const argNode = (name: string, def: string | undefined, line: number) => {
      let a = args.get(name)
      if (a) return a
      a = mk({
        id: `${P}arg.${name}`,
        kind: 'variable',
        type: 'build arg',
        name,
        line,
        endLine: line,
        icon: 'Variable',
        category: 'other',
        friendly: 'Build argument',
        kindLabel: 'Build arg',
        pillLabel: 'arg',
        description: 'A value you can pass at build time with --build-arg. It is only available while building, not in the running container.',
        value: def,
        valueFrom: def !== undefined ? 'default' : undefined,
        requiredHint: def === undefined ? `No default: pass it with --build-arg ${name}=… or it will be empty.` : undefined,
        attributes: [{ name: 'ARG', expr: def !== undefined ? `${name}=${def}` : name, line }],
      })
      args.set(name, a)
      return a
    }

    const imageNode = (ref: string, line: number) => {
      let n = images.get(ref)
      if (n) return n
      // show build-arg defaults substituted: node:${NODE_VERSION} → node:20
      const shown = ref.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (m, v) => args.get(v)?.value ?? m)
      const info = baseInfo(shown)
      n = mk({
        id: `${P}image.${ref}`,
        kind: 'data',
        type: shown === ref ? ref : `${ref} (default args)`,
        name: shown,
        line,
        endLine: line,
        icon: 'Package',
        friendly: info.name,
        kindLabel: 'Base image',
        easy: true,
        description: `${info.desc} It is pulled from a registry (Docker Hub unless another registry is named) and everything in the stage is built on top of it.`,
      })
      images.set(ref, n)
      return n
    }

    const stageByRef = (ref: string): (typeof stages)[number] | undefined => {
      const r = ref.toLowerCase()
      return stages.find((s) => s.alias?.toLowerCase() === r) ?? (/^\d+$/.test(ref) ? stages[Number(ref)] : undefined)
    }

    const addDep = (n: InfraNode, d: Dep) => {
      if (d.target === n.id || n.deps.some((x) => x.target === d.target && x.via === d.via)) return
      n.deps.push(d)
    }

    const linkArgRefs = (n: InfraNode, text: string, via: string) => {
      for (const v of varRefs(text)) {
        const a = args.get(v)
        if (a) addDep(n, { target: a.id, via, explicit: false })
      }
    }

    let cur: (typeof stages)[number] | undefined
    for (const ins of instrs) {
      if (ins.op === 'ARG') {
        const m = /^([A-Za-z_][\w]*)(?:=(.*))?$/.exec(ins.args.trim())
        if (!m) continue
        const def = m[2]?.replace(/^["']|["']$/g, '')
        const a = argNode(m[1], def, ins.line)
        if (cur) {
          cur.node.attributes.push({ name: 'ARG', expr: ins.args, line: ins.line })
          addDep(cur.node, { target: a.id, via: 'ARG', explicit: false })
        }
        continue
      }
      if (ins.op === 'FROM') {
        const toks = ins.args.split(/\s+/).filter((t) => !t.startsWith('--'))
        const platform = /--platform=(\S+)/.exec(ins.args)?.[1]
        const image = toks[0] ?? 'scratch'
        const asIdx = toks.findIndex((t) => t.toLowerCase() === 'as')
        const alias = asIdx > 0 ? toks[asIdx + 1] : undefined
        const index = stages.length
        const key = alias ?? String(index)
        const node = mk({
          id: `${P}stage.${key}`,
          kind: 'resource',
          type: `FROM ${image}${platform ? ` (${platform})` : ''}`,
          name: alias ?? `stage-${index}`,
          line: ins.line,
          endLine: ins.endLine,
          icon: 'Layers',
          kindLabel: 'Build stage',
          friendly: 'Build stage',
          description: '',
          attributes: [{ name: 'FROM', expr: ins.args, line: ins.line }],
        })
        const prev = stageByRef(image)
        if (prev) addDep(node, { target: prev.node.id, via: 'FROM', explicit: false })
        else if (image.toLowerCase() !== 'scratch') {
          const img = imageNode(image, ins.line)
          addDep(node, { target: img.id, via: 'FROM', explicit: false })
        }
        linkArgRefs(node, image, 'FROM')
        if (cur) cur.node.endLine = ins.line - 1
        cur = { node, key, alias, index, base: image, lastLine: ins.endLine, steps: 0 }
        stages.push(cur)
        continue
      }
      if (!cur) {
        errors.push({ file: f.path, line: ins.line, message: `${ins.op} before the first FROM` })
        continue
      }
      cur.steps++
      cur.lastLine = ins.endLine
      cur.node.endLine = ins.endLine
      const attr: HclAttribute = { name: ins.op, expr: ins.args.length > 400 ? ins.args.slice(0, 400) + '…' : ins.args, line: ins.line }
      cur.node.attributes.push(attr)
      // COPY --from / RUN --mount=…from=
      const froms = [...ins.args.matchAll(/--from=(\S+)/g)].map((m) => m[1]).concat([...ins.args.matchAll(/--mount=\S*?\bfrom=([^,\s]+)/g)].map((m) => m[1]))
      for (const ref of froms) {
        const s = stageByRef(ref)
        const via = ins.op === 'RUN' ? 'RUN --mount' : `${ins.op} --from`
        if (s) addDep(cur.node, { target: s.node.id, via, explicit: false })
        else if (!/^\d+$/.test(ref)) addDep(cur.node, { target: imageNode(ref, ins.line).id, via, explicit: false })
        else unresolved.push({ from: cur.node.id, ref: `stage ${ref}` })
      }
      linkArgRefs(cur.node, ins.args, ins.op)
    }

    if (!stages.length) {
      if (instrs.length) errors.push({ file: f.path, line: 1, message: 'No FROM instruction found' })
      continue
    }

    // final image + stage descriptions
    const last = stages[stages.length - 1]
    if (stages.length === 1 && !last.alias) last.node.name = 'build'
    const expose = last.node.attributes.filter((a) => a.name === 'EXPOSE').map((a) => a.expr).join(' ')
    const start = [...last.node.attributes].reverse().find((a) => a.name === 'CMD' || a.name === 'ENTRYPOINT')
    const notes: string[] = []
    if (expose) notes.push(`Listens on port${/\s/.test(expose) ? 's' : ''} ${expose}.`)
    if (start) notes.push(`Starts with ${start.name} ${start.expr}`)
    mk({
      id: `${P}image`,
      kind: 'output',
      type: 'image',
      name: `${imageName} image`,
      line: last.node.line,
      endLine: last.lastLine,
      icon: 'Package',
      kindLabel: 'Final image',
      pillLabel: 'image',
      friendly: 'Final image',
      easy: true,
      description: `The image this Dockerfile produces (tag it with docker build -t …). Only the last stage ("${last.node.name}") ends up in it; earlier stages are thrown away unless files are copied from them.`,
      notes,
      deps: [{ target: last.node.id, via: 'final stage', explicit: false }],
    })

    // which stages does the final image actually need?
    const needed = new Set<string>()
    const walk = (id: string) => {
      if (needed.has(id)) return
      needed.add(id)
      for (const d of nodes.find((n) => n.id === id)?.deps ?? []) walk(d.target)
    }
    walk(last.node.id)
    for (const s of stages) {
      s.node.friendly = `Build stage · ${s.steps} step${s.steps === 1 ? '' : 's'}`
      const role = s === last ? 'This is the final stage: its filesystem becomes the image.' : 'An intermediate stage, typically used to compile or install things whose results are copied into a later stage.'
      s.node.description = `Starts from ${s.base} and runs ${s.steps} instruction${s.steps === 1 ? '' : 's'} on top of it. ${role}`
      if (!needed.has(s.node.id)) {
        s.node.creatable = false
        s.node.kindLabel = 'Build stage (skipped)'
        s.node.notes = [`The final image does not use this stage, so BuildKit skips it unless you build it directly with --target ${s.key}.`]
      }
    }
  }

  return { nodes, errors, unresolved }
}
