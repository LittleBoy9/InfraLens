/** Regression tests for malformed / unusual input across the adapters. */
import { describe, expect, it } from 'vitest'
import { buildProject, type SourceFile } from '../model/build'
import { computeView } from '../model/view'
import { typeInfo } from '../model/catalog'
import { parseHcl, codeOnly } from '../parser/hcl'
import { parseDockerfile } from './dockerfile'
import { detectFormat, WANTED_FILE } from './detect'
import { isOverrideFile } from './terraform'

const deps = (p: ReturnType<typeof buildProject>, id: string) => p.nodes.get(id)?.deps.map((d) => d.target) ?? []
const compose = (content: string, extra: SourceFile[] = []) => buildProject([{ path: 'compose.yaml', content }, ...extra])

describe('Compose: malformed input never crashes the build', () => {
  const svc = 'services:\n  a:\n    image: nginx\n'
  it.each([
    ['null port entry', `${svc}    ports:\n      -\n`],
    ['ports as a string', `${svc}    ports: "80:80"\n`],
    ['null volume entry', `${svc}    volumes:\n      -\n`],
    ['volumes as a map', `${svc}    volumes:\n      data: /x\n`],
    ['null secret entry', `${svc}    secrets:\n      -\n`],
    ['null config entry', `${svc}    configs:\n      -\n`],
    ['links as a string', `${svc}    links: db\n`],
    ['networks as a string', `${svc}    networks: backend\nnetworks:\n  backend: {}\n`],
    ['services as a list', 'services:\n  - a\n  - b\n'],
    ['service as a string', 'services:\n  a: nginx\n'],
    ['top-level volumes as a list', `${svc}volumes:\n  - data\n`],
  ])('%s', (_, y) => {
    expect(() => compose(y)).not.toThrow()
    expect(compose(y).errors).toEqual([])
  })

  it('reads a string `ports:` and a scalar depends_on', () => {
    expect(compose(`${svc}    ports: "8080:80"\n`).nodes.get('service.a')?.deps.find((d) => d.target === 'host')?.via).toBe('ports 8080→80')
    expect(deps(compose('services:\n  a:\n    image: nginx\n    depends_on: db\n  db:\n    image: postgres\n'), 'service.a')).toContain('service.db')
  })

  it('long-form port without published: is a random host port', () => {
    const n = compose(`${svc}    ports:\n      - target: 80\n`).nodes.get('service.a')!
    expect(n.notes).toContain('Container port 80 is published on a random host port.')
    expect(n.notes?.join(' ')).not.toMatch(/undefined/)
  })

  it('explicit `default` network in a list creates network.default', () => {
    const p = compose('services:\n  a:\n    image: nginx\n    networks: [default, backend]\nnetworks:\n  backend: {}\n')
    expect(deps(p, 'service.a')).toEqual(expect.arrayContaining(['network.default', 'network.backend']))
    expect(p.unresolved).toEqual([])
  })

  it('only reads a file named exactly .env next to the compose file', () => {
    const y = 'services:\n  a:\n    image: postgres\n    environment:\n      X: ${DB_PASSWORD}\n'
    const p = compose(y, [
      { path: '.env', content: 'DB_PASSWORD=real\n' },
      { path: '.env.example', content: 'DB_PASSWORD=changeme\n' },
      { path: '.env.local', content: 'DB_PASSWORD=local\n' },
    ])
    expect(p.nodes.get('env.DB_PASSWORD')?.value).toBe('real')
    const q = compose(y, [{ path: '.env.example', content: 'DB_PASSWORD=changeme\n' }])
    expect(q.nodes.get('env.DB_PASSWORD')?.value).toBeUndefined()
    expect(q.nodes.get('env.DB_PASSWORD')?.requiredHint).toBeTruthy()
  })
})

describe('UTF-8 BOM', () => {
  it('does not lose the first HCL block', () => {
    const p = buildProject([{ path: 'main.tf', content: '\uFEFFresource "aws_vpc" "main" {}\nresource "aws_subnet" "a" {\n vpc_id = aws_vpc.main.id\n}\n' }])
    expect(p.errors).toEqual([])
    expect(deps(p, 'aws_subnet.a')).toContain('aws_vpc.main')
    expect(parseHcl('\uFEFFlocals {\n a = 1\n}\n', 'x.tf').blocks.length).toBe(1)
  })
  it('is stripped from Dockerfiles and Compose files', () => {
    expect(parseDockerfile('\uFEFFFROM alpine\n').instrs[0].op).toBe('FROM')
    expect(compose('\uFEFFservices:\n  a:\n    image: nginx\n').nodes.has('service.a')).toBe(true)
  })
})

describe('Terraform', () => {
  it('depends_on / refs to an expanded local module wait for everything inside it', () => {
    for (const ref of ['depends_on = [module.net]', 'tags = { x = module.net.missing_output }']) {
      const p = buildProject([
        { path: 'main.tf', content: `module "net" {\n source = "./net"\n}\nresource "aws_instance" "app" {\n ${ref}\n}\n` },
        { path: 'net/main.tf', content: 'resource "aws_vpc" "v" {}\nmodule "sub" {\n source = "./sub"\n}\n' },
        { path: 'net/sub/main.tf', content: 'resource "aws_subnet" "s" {}\n' },
      ])
      expect([...(p.applyDeps.get('aws_instance.app') ?? [])].sort()).toEqual(['module.net.aws_vpc.v', 'module.net.module.sub.aws_subnet.s'])
      expect(p.nodes.get('aws_instance.app')?.wave).toBe(1)
      for (const mode of ['easy', 'detailed'] as const) expect(computeView(p, mode).edges.map((e) => e.id)).toContain('module.net->aws_instance.app')
    }
  })

  it('module container keeps its place and draws its own depends_on', () => {
    const p = buildProject([
      { path: 'main.tf', content: 'resource "aws_vpc" "v" {}\nmodule "net" {\n source = "./net"\n depends_on = [aws_vpc.v]\n}\n' },
      { path: 'net/main.tf', content: 'resource "aws_s3_bucket" "b" {}\n' },
    ])
    const easy = computeView(p, 'easy')
    expect(easy.nodes.find((n) => n.id === 'module.net')?.parent).toBeUndefined()
    expect(easy.edges.map((e) => e.id)).toContain('aws_vpc.v->module.net')
    expect(p.nodes.get('module.net.aws_s3_bucket.b')?.wave).toBe(1)
  })

  it('resolves provider = aws.west when the provider block is in a later file', () => {
    const p = buildProject([
      { path: 'a_main.tf', content: 'resource "aws_s3_bucket" "b" {\n provider = aws.west\n}\n' },
      { path: 'z_providers.tf', content: 'provider "aws" {\n alias = "west"\n region = "us-west-2"\n}\n' },
    ])
    expect(deps(p, 'aws_s3_bucket.b')).toContain('provider.aws.west')
  })

  it('merges override.tf / *_override.tf into the base block', () => {
    expect(['override.tf', 'x/override.tf', 'dev_override.tf'].every(isOverrideFile)).toBe(true)
    expect(isOverrideFile('overrides.tf')).toBe(false)
    const p = buildProject([
      { path: 'main.tf', content: 'resource "aws_vpc" "v" {}\nresource "aws_subnet" "s" {\n vpc_id = aws_vpc.v.id\n cidr_block = "10.0.1.0/24"\n}\nlocals {\n a = 1\n b = 2\n}\n' },
      { path: 'override.tf', content: 'resource "aws_subnet" "s" {\n cidr_block = "10.0.9.0/24"\n tags = {}\n}\nlocals {\n b = 3\n}\n' },
    ])
    const s = p.nodes.get('aws_subnet.s')!
    expect(s.file).toBe('main.tf')
    expect(deps(p, 'aws_subnet.s')).toContain('aws_vpc.v')
    expect(s.attributes.map((a) => [a.name, a.expr])).toEqual([['vpc_id', 'aws_vpc.v.id'], ['cidr_block', '"10.0.9.0/24"'], ['tags', '{}']])
    expect(p.nodes.get('local.b')?.value).toBe('3')
    expect(p.nodes.get('local.a')?.value).toBe('1')
    expect(p.waves).toEqual([['aws_vpc.v'], ['aws_subnet.s']])
  })

  it('treats $${ and %%{ as literal text, not interpolation', () => {
    const f = parseHcl('resource "a_b" "c" {\n  x = "$${"\n  w = "%%{ if"\n  y = var.q\n}\nresource "a_b" "d" {\n z = 1\n}\n', 'x.tf')
    expect(f.errors).toEqual([])
    expect(f.blocks.map((b) => b.attributes.map((a) => a.name))).toEqual([['x', 'w', 'y'], ['z']])
    expect(codeOnly('"$${var.x} ${var.y}"')).not.toContain('var.x')
    expect(codeOnly('"$${var.x} ${var.y}"')).toContain('var.y')
  })

  it('resource types named like Object.prototype members do not crash', () => {
    for (const t of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(typeInfo(t).friendly).toBeTruthy()
      const p = buildProject([{ path: 'm.tf', content: `resource "${t}" "x" {}\n` }])
      expect(computeView(p, 'easy').nodes.length).toBe(1)
    }
  })
})

describe('Dockerfile', () => {
  it('keeps a continuation going across comments and blank lines', () => {
    const r = parseDockerfile('FROM debian\nRUN apt-get update && \\\n    # install curl\n    apt-get install -y curl\nRUN a && \\\n\n    b\nCMD ["x"]\n')
    expect(r.instrs.map((i) => i.op)).toEqual(['FROM', 'RUN', 'RUN', 'CMD'])
    expect(r.instrs[1].args).toMatch(/apt-get update &&\s+apt-get install -y curl/)
    expect(r.instrs[2]).toMatchObject({ line: 5, endLine: 7 })
  })
})

describe('detect', () => {
  it('understands Windows path separators', () => {
    expect(WANTED_FILE('proj\\api\\Dockerfile')).toBe(true)
    expect(WANTED_FILE('proj\\.env')).toBe(true)
    expect(detectFormat({ path: 'proj\\api\\Dockerfile', content: 'FROM x' })).toBe('dockerfile')
  })
  it('reads the extra files Kustomize needs', () => {
    expect(WANTED_FILE('overlays/prod/Kustomization')).toBe(true)
    expect(WANTED_FILE('overlays/prod/secrets.env')).toBe(true)
    expect(WANTED_FILE('config/app.properties')).toBe(true)
    expect(WANTED_FILE('notes/Kustomization.md')).toBe(false)
  })
})
