import { describe, expect, it } from 'vitest'
import { buildProject, type SourceFile } from './build'
import { MASK, computeDiffView, diffProjects } from './diff'
import { awsSample } from '../../samples/aws'
import { gcpSample } from '../../samples/gcp'
import { dockerSample } from '../../samples/docker'

/** copy of a sample with one text replacement in one file (fails loudly if the text is missing) */
function edit(files: SourceFile[], path: string, from: string | RegExp, to: string): SourceFile[] {
  if (!files.some((f) => f.path === path)) throw new Error(`edit: no file ${path}`)
  return files.map((f) => {
    if (f.path !== path) return f
    const content = f.content.replace(from, to)
    if (content === f.content) throw new Error(`edit: ${String(from)} not found in ${path}`)
    return { path: f.path, content }
  })
}

const tf = (src: string): SourceFile[] => [{ path: 'main.tf', content: src }]
const statusOf = (d: ReturnType<typeof diffProjects>, id: string) => d.nodes.get(id)?.status

describe('diffProjects', () => {
  it('reports nothing for identical projects', () => {
    const d = diffProjects(buildProject(awsSample), buildProject(awsSample))
    expect(d.counts.added + d.counts.removed + d.counts.changed).toBe(0)
    expect(d.counts.unchanged).toBe(49)
    expect(d.edges).toEqual({ added: [], removed: [] })
  })

  it('ignores formatting, line moves and comments', () => {
    const before = tf('resource "aws_s3_bucket" "b" {\n  bucket = "x"\n  tags = { a = 1 }\n}\n')
    const after = tf('# a comment\n\n\nresource "aws_s3_bucket" "b" {\n  bucket   = "x"\n  tags = {   a = 1   }\n}\n')
    const d = diffProjects(buildProject(before), buildProject(after))
    expect(statusOf(d, 'aws_s3_bucket.b')).toBe('unchanged')
  })

  it('finds an attribute change with before / after values', () => {
    const after = edit(awsSample, 'variables.tf', 'default     = "t3.small"', 'default     = "t3.large"')
    const d = diffProjects(buildProject(awsSample), buildProject(after))
    expect(statusOf(d, 'var.instance_type')).toBe('changed')
    expect(d.nodes.get('var.instance_type')!.changes).toEqual([{ name: 'default', before: '"t3.small"', after: '"t3.large"' }])
    expect(d.counts).toMatchObject({ changed: 1, added: 0, removed: 0 })
  })

  it('treats a rename as remove + add, and the referencing node as changed', () => {
    const before = tf('resource "aws_vpc" "main" {\n  cidr_block = "10.0.0.0/16"\n}\nresource "aws_subnet" "a" {\n  vpc_id = aws_vpc.main.id\n}\n')
    const after = tf('resource "aws_vpc" "core" {\n  cidr_block = "10.0.0.0/16"\n}\nresource "aws_subnet" "a" {\n  vpc_id = aws_vpc.core.id\n}\n')
    const d = diffProjects(buildProject(before), buildProject(after))
    expect(statusOf(d, 'aws_vpc.main')).toBe('removed')
    expect(statusOf(d, 'aws_vpc.core')).toBe('added')
    const subnet = d.nodes.get('aws_subnet.a')!
    expect(subnet.status).toBe('changed')
    expect(subnet.changes).toEqual([{ name: 'vpc_id', before: 'aws_vpc.main.id', after: 'aws_vpc.core.id' }])
    expect(subnet.depsAdded.map((x) => x.target)).toEqual(['aws_vpc.core'])
    expect(subnet.depsRemoved.map((x) => x.target)).toEqual(['aws_vpc.main'])
    expect(d.edges.added).toEqual([{ source: 'aws_vpc.core', target: 'aws_subnet.a', via: 'vpc_id' }])
    expect(d.edges.removed).toEqual([{ source: 'aws_vpc.main', target: 'aws_subnet.a', via: 'vpc_id' }])
    // the removed node survives in the merged graph so it can be drawn ghosted
    expect(d.merged.nodes.has('aws_vpc.main')).toBe(true)
    expect(d.merged.nodes.has('aws_vpc.core')).toBe(true)
  })

  it('marks a dependency-only change (depends_on) as changed', () => {
    const before = tf('resource "aws_eip" "ip" {}\nresource "aws_instance" "web" {\n  ami = "x"\n}\n')
    const after = tf('resource "aws_eip" "ip" {}\nresource "aws_instance" "web" {\n  ami = "x"\n  depends_on = [aws_eip.ip]\n}\n')
    const d = diffProjects(buildProject(before), buildProject(after))
    const web = d.nodes.get('aws_instance.web')!
    expect(web.status).toBe('changed')
    expect(web.depsAdded).toEqual([expect.objectContaining({ target: 'aws_eip.ip', explicit: true })])
    expect(statusOf(d, 'aws_eip.ip')).toBe('unchanged')
  })

  it('compares nested blocks and repeated blocks by position', () => {
    const sg = (port: string, extra = '') =>
      tf(`resource "aws_security_group" "s" {\n  ingress {\n    from_port = 80\n  }\n  ingress {\n    from_port = ${port}\n  }\n${extra}}\n`)
    const d = diffProjects(buildProject(sg('443')), buildProject(sg('8443', '  egress {\n    to_port = 0\n  }\n')))
    const changes = d.nodes.get('aws_security_group.s')!.changes
    expect(changes).toContainEqual({ name: 'ingress[2].from_port', before: '443', after: '8443' })
    expect(changes).toContainEqual({ name: 'egress', before: undefined, after: '{ … }' })
    expect(changes).toContainEqual({ name: 'egress.to_port', before: undefined, after: '0' })
    expect(changes.some((c) => c.name === 'ingress.from_port')).toBe(false)
  })

  it('finds changes inside local modules (nested ids)', () => {
    const after = edit(gcpSample, 'modules/bucket/main.tf', 'name     = "${var.name}-ring"', 'name     = "${var.name}-keyring"')
    const d = diffProjects(buildProject(gcpSample), buildProject(after))
    expect(statusOf(d, 'module.storage.google_kms_key_ring.this')).toBe('changed')
    expect(d.nodes.get('module.storage.google_kms_key_ring.this')!.changes[0]).toMatchObject({ name: 'name', before: '"${var.name}-ring"', after: '"${var.name}-keyring"' })
    expect(d.counts.changed).toBe(1)
  })

  it('reports a whole module removed with everything inside it', () => {
    const after = edit(gcpSample, 'main.tf', /module "storage" \{[\s\S]*?\n\}\n/, '')
    const d = diffProjects(buildProject(gcpSample), buildProject(after))
    expect(statusOf(d, 'module.storage')).toBe('removed')
    expect(statusOf(d, 'module.storage.google_storage_bucket.this')).toBe('removed')
    expect(d.counts.added).toBe(0)
  })

  it('reports a compose service image bump', () => {
    const after = edit(dockerSample, 'compose.yaml', 'image: nginx:1.27-alpine', 'image: nginx:1.28-alpine')
    const d = diffProjects(buildProject(dockerSample), buildProject(after))
    expect(statusOf(d, 'service.proxy')).toBe('changed')
    expect(d.nodes.get('service.proxy')!.changes).toEqual([{ name: 'image', before: '"nginx:1.27-alpine"', after: '"nginx:1.28-alpine"' }])
    expect(d.counts.changed).toBe(1)
  })

  it('reports a Dockerfile stage change and a base image swap', () => {
    const after = edit(dockerSample, 'web/Dockerfile', 'FROM nginx:1.27-alpine AS runtime', 'FROM caddy:2-alpine AS runtime')
    const d = diffProjects(buildProject(dockerSample), buildProject(after))
    const stage = d.nodes.get('web/Dockerfile#stage.runtime')!
    expect(stage.status).toBe('changed')
    expect(stage.changes).toContainEqual({ name: 'FROM', before: 'nginx:1.27-alpine AS runtime', after: 'caddy:2-alpine AS runtime' })
    expect(statusOf(d, 'web/Dockerfile#image.nginx:1.27-alpine')).toBe('removed')
    expect(statusOf(d, 'web/Dockerfile#image.caddy:2-alpine')).toBe('added')
  })

  it('numbers repeated Dockerfile instructions', () => {
    const after = edit(dockerSample, 'api/Dockerfile', 'COPY --from=build /app/dist ./dist', 'COPY --from=build /app/build ./dist')
    const d = diffProjects(buildProject(dockerSample), buildProject(after))
    expect(d.nodes.get('api/Dockerfile#stage.runtime')!.changes).toEqual([{ name: 'COPY #2', before: '--from=build /app/dist ./dist', after: '--from=build /app/build ./dist' }])
  })

  it('masks secret values the same way the adapters do', () => {
    const before = tf('variable "db_password" {\n  sensitive = true\n  default = "a"\n}\nresource "aws_db_instance" "d" {\n  password = "hunter2"\n}\n')
    const after = tf('variable "db_password" {\n  sensitive = true\n  default = "b"\n}\nresource "aws_db_instance" "d" {\n  password = "hunter3"\n}\n')
    const d = diffProjects(buildProject(before), buildProject(after))
    expect(d.nodes.get('aws_db_instance.d')!.changes).toEqual([{ name: 'password', before: MASK, after: MASK, masked: true }])
    const v = d.nodes.get('var.db_password')!.changes
    expect(v.length).toBeGreaterThan(0)
    for (const c of v) expect(c).toMatchObject({ before: MASK, after: MASK, masked: true })
    expect(JSON.stringify([...d.nodes.values()])).not.toMatch(/hunter|"a"|"b"/)
  })

  it('masks .env secret values behind compose variables', () => {
    const after = edit(dockerSample, '.env', 'JWT_SECRET=dev-only-secret', 'JWT_SECRET=rotated')
    const d = diffProjects(buildProject(dockerSample), buildProject(after))
    const env = d.nodes.get('env.JWT_SECRET')!
    expect(env.status).toBe('changed')
    expect(env.changes).toEqual([{ name: '(value)', before: MASK, after: MASK, masked: true }])
  })
})

describe('computeDiffView', () => {
  const before = buildProject(awsSample)
  const afterFiles = edit(
    edit(awsSample, 'variables.tf', 'default     = "t3.small"', 'default     = "t3.large"'),
    'network.tf',
    'resource "aws_vpc" "main" {',
    'resource "aws_sqs_queue" "jobs" {\n  name = "jobs"\n}\n\nresource "aws_vpc" "main" {',
  )
  // and remove the CloudWatch alarm
  const after = buildProject(afterFiles.map((f) => (f.content.includes('aws_cloudwatch_metric_alarm') ? { ...f, content: f.content.replace(/resource "aws_cloudwatch_metric_alarm"[\s\S]*?\n\}\n/, '') } : f)))
  const d = diffProjects(before, after)

  it('keeps removed nodes in the merged view', () => {
    expect(d.counts.removed).toBe(1)
    expect(d.counts.added).toBe(1)
    const v = computeDiffView(d, 'easy')
    const ids = v.view.nodes.map((n) => n.id)
    expect(ids).toContain('aws_cloudwatch_metric_alarm.high_cpu')
    expect(ids).toContain('aws_sqs_queue.jobs')
    expect(v.nodeStatus.get('aws_cloudwatch_metric_alarm.high_cpu')).toBe('removed')
    // its incoming edges are marked removed
    const into = v.view.edges.filter((e) => e.target === 'aws_cloudwatch_metric_alarm.high_cpu')
    expect(into.length).toBeGreaterThan(0)
    for (const e of into) expect(v.edgeStatus.get(e.id)).toBe('removed')
  })

  it('filters to changes plus their containers with onlyChanges', () => {
    const v = computeDiffView(d, 'detailed', true)
    const ids = new Set(v.view.nodes.map((n) => n.id))
    expect(ids).toEqual(new Set(['var.instance_type', 'aws_sqs_queue.jobs', 'aws_cloudwatch_metric_alarm.high_cpu']))
    for (const e of v.view.edges) expect(ids.has(e.source) && ids.has(e.target)).toBe(true)
    for (const n of v.view.nodes) if (n.parent) expect(ids.has(n.parent)).toBe(true)
  })
})
