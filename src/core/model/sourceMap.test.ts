import { describe, expect, it } from 'vitest'
import { buildProject, type Project } from './build'
import { computeView } from './view'
import { buildLineMap, segmentAt, segmentFrom, splitLines, visibleRange } from './sourceMap'
import { awsSample } from '../../samples/aws'
import { azureSample } from '../../samples/azure'
import { gcpSample } from '../../samples/gcp'
import { dockerSample } from '../../samples/docker'
import { cloudformationSample } from '../../samples/cloudformation'

const linesOf = (p: Project, path: string) => splitLines(p.files.find((f) => f.path === path)!.content)
const range = (p: Project, id: string) => {
  const n = p.nodes.get(id)!
  return [n.line, n.endLine]
}

describe('node line ranges', () => {
  it('Terraform blocks span from their header to the closing brace', () => {
    for (const sample of [awsSample, azureSample, gcpSample]) {
      const p = buildProject(sample)
      for (const n of p.nodes.values()) {
        if (n.format !== 'terraform' || n.kind === 'local') continue
        const lines = linesOf(p, n.file)
        expect(lines[n.line - 1], n.id).toMatch(/^\s*(resource|data|variable|output|provider|module)\s+"/)
        expect(lines[n.endLine - 1].trim(), n.id).toMatch(/}$/)
      }
    }
    const aws = buildProject(awsSample)
    expect(range(aws, 'aws_vpc.main')).toEqual([5, 11])
    expect(range(aws, 'var.region')).toEqual([1, 5])
    // a multi-line local covers its whole expression
    expect(range(aws, 'local.common_tags')).toEqual([34, 37])
  })

  it('Compose services, networks and volumes cover their whole YAML entry', () => {
    const p = buildProject(dockerSample)
    expect(range(p, 'service.proxy')).toEqual([4, 15])
    expect(range(p, 'service.api')).toEqual([25, 41])
    expect(range(p, 'network.backend')).toEqual([89, 90])
    expect(range(p, 'volume.pgdata')).toEqual([93, 93])
    const lines = linesOf(p, 'compose.yaml')
    for (const n of p.nodes.values()) {
      if (n.format !== 'compose' || n.implicit) continue
      expect(lines[n.line - 1], n.id).toMatch(new RegExp(`^\\s+${n.name}:`))
      // the next line is blank, a sibling or dedented: nothing of the entry is left out
      const next = lines[n.endLine] ?? ''
      const indent = (s: string) => s.length - s.trimStart().length
      expect(next.trim() === '' || indent(next) <= indent(lines[n.line - 1]), n.id).toBe(true)
    }
  })

  it('CloudFormation resources, parameters and outputs cover their whole YAML entry', () => {
    const p = buildProject(cloudformationSample)
    expect(range(p, 'cfn.param.EnvName')).toEqual([5, 9])
    expect(range(p, 'cfn.Vpc')).toEqual([33, 40])
    expect(range(p, 'cfn.InternetGateway')).toEqual([72, 73])
    expect(range(p, 'cfn.output.DatabaseEndpoint')).toEqual([364, 365])
    const lines = linesOf(p, 'cloudformation/template.yaml')
    const indent = (s: string) => s.length - s.trimStart().length
    for (const n of p.nodes.values()) {
      expect(lines[n.line - 1], n.id).toMatch(new RegExp(`^\\s*${n.name}:`))
      const next = lines[n.endLine] ?? ''
      expect(next.trim() === '' || indent(next) <= indent(lines[n.line - 1]), n.id).toBe(true)
    }
  })

  it('Dockerfile stages end at their last instruction (not at the next FROM)', () => {
    const p = buildProject(dockerSample)
    expect(range(p, 'api/Dockerfile#stage.deps')).toEqual([4, 7])
    expect(range(p, 'api/Dockerfile#stage.runtime')).toEqual([18, 25])
    expect(range(p, 'api/Dockerfile#arg.NODE_VERSION')).toEqual([2, 2])
    expect(range(p, 'web/Dockerfile#stage.build')).toEqual([1, 7])
  })

  it('marks referenced-but-not-defined nodes as implicit', () => {
    const p = buildProject(dockerSample)
    expect(p.nodes.get('env.JWT_SECRET')?.implicit).toBe(true)
    expect(p.nodes.get('host')?.implicit).toBe(true)
    expect([...p.nodes.values()].some((n) => n.kind === 'data' && n.format === 'dockerfile' && n.implicit)).toBe(true)
    expect(p.nodes.get('service.api')?.implicit).toBeUndefined()
  })
})

describe('buildLineMap', () => {
  it('maps every line of a block to its node and leaves gaps unowned', () => {
    const p = buildProject(dockerSample)
    const lines = linesOf(p, 'compose.yaml')
    const m = buildLineMap(p, 'compose.yaml', lines.length)
    expect(m.owner[4]).toBe('service.proxy')
    expect(m.owner[15]).toBe('service.proxy')
    expect(m.owner[16]).toBeNull()
    expect(m.owner[1]).toBeNull() // `name: shop` (host is implicit and anchored here)
    // the ${JWT_SECRET} line stays with the service, env vars are implicit
    const jwt = lines.findIndex((l) => l.includes('JWT_SECRET:')) + 1
    expect(m.owner[jwt]).toBe('service.api')
    expect(m.segments.map((s) => s.id).slice(0, 3)).toEqual(['service.proxy', 'service.web', 'service.api'])
  })

  it('prefers the innermost node, unless only another one is visible', () => {
    const p = buildProject(dockerSample)
    const path = 'web/Dockerfile'
    const n = linesOf(p, path).length
    const all = buildLineMap(p, path, n)
    expect(all.owner[6]).toBe('web/Dockerfile#arg.PUBLIC_API_URL')
    expect(all.owner[5]).toBe('web/Dockerfile#stage.build')
    // Easy view hides build args: the line falls back to the visible stage
    const easy = new Set(computeView(p, 'easy').nodes.map((v) => v.id))
    const m = buildLineMap(p, path, n, easy)
    expect(m.owner[6]).toBe('web/Dockerfile#stage.build')
    expect(m.segments[0]).toEqual({ id: 'web/Dockerfile#stage.build', start: 1, end: 7 })
    // the final image has the same span as the last stage; the stage (a card) wins
    expect(m.owner[9]).toBe('web/Dockerfile#stage.runtime')
  })

  it('ignores out-of-range lines and other files', () => {
    const p = buildProject([{ path: 'a.tf', content: 'resource "x" "y" {\n}\n' }])
    expect(buildLineMap(p, 'b.tf', 10).segments).toEqual([])
    expect(buildLineMap(p, 'a.tf', 1).segments).toEqual([{ id: 'x.y', start: 1, end: 1 }])
  })

  it('stays fast on a 5k-line file', () => {
    const blocks: string[] = []
    for (let i = 0; i < 1000; i++) blocks.push(`resource "aws_s3_bucket" "b${i}" {\n  bucket = "b${i}"\n  tags   = { n = ${i} }\n}\n\n`)
    const content = blocks.join('')
    const p = buildProject([{ path: 'big.tf', content }])
    const lines = splitLines(content)
    expect(lines.length).toBeGreaterThanOrEqual(5000)
    const t = performance.now()
    const m = buildLineMap(p, 'big.tf', lines.length)
    expect(performance.now() - t).toBeLessThan(250)
    expect(m.segments.length).toBe(1000)
    expect(m.segments[999]).toEqual({ id: 'aws_s3_bucket.b999', start: 4996, end: 4999 })
    expect(m.segments[segmentAt(m.segments, 4997)].id).toBe('aws_s3_bucket.b999')
  })
})

describe('segment helpers', () => {
  const segs = [
    { id: 'a', start: 2, end: 4 },
    { id: 'b', start: 7, end: 7 },
    { id: 'c', start: 9, end: 12 },
  ]
  it('finds the segment at a line', () => {
    expect(segmentAt(segs, 3)).toBe(0)
    expect(segmentAt(segs, 7)).toBe(1)
    expect(segmentAt(segs, 5)).toBe(-1)
    expect(segmentAt(segs, 13)).toBe(-1)
  })
  it('finds the next segment from a line', () => {
    expect(segmentFrom(segs, 1)).toBe(0)
    expect(segmentFrom(segs, 5)).toBe(1)
    expect(segmentFrom(segs, 10)).toBe(2)
    expect(segmentFrom(segs, 13)).toBe(3)
  })
  it('computes the rows of a virtual list', () => {
    expect(visibleRange(0, 200, 20, 5000, 5)).toEqual({ start: 0, end: 16 })
    expect(visibleRange(2000, 200, 20, 5000, 5)).toEqual({ start: 95, end: 116 })
    expect(visibleRange(99_999, 200, 20, 5000, 5).end).toBe(5000)
  })
})
