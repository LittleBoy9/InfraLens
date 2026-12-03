import { describe, expect, it } from 'vitest'
import type { InfraNode } from '../model/build'
import { buildProject } from '../model/build'
import { computeView, type ViewEdge, type ViewGraph, type ViewNode } from '../model/view'
import { layoutView } from '../model/layout'
import { awsSample } from '../../samples/aws'
import { dockerSample } from '../../samples/docker'
import { bezierEdge, edgeLabelText, estimateText, fitText, toVectorSvg, type IconShape } from './svg'

const infra = (id: string, o: Partial<InfraNode> = {}): InfraNode => ({
  id,
  format: 'terraform',
  kind: 'resource',
  type: 'aws_thing',
  name: id.split('.').pop()!,
  modulePath: [],
  file: 'main.tf',
  line: 1,
  endLine: 1,
  attributes: [],
  blocks: [],
  deps: [],
  category: 'other',
  friendly: 'Thing',
  description: '',
  icon: 'Server',
  provider: 'aws',
  ...o,
})
const vnode = (n: InfraNode, parent?: string, isContainer = false): ViewNode => ({ id: n.id, node: n, parent, isContainer, width: 240, height: 66 })
const edge = (source: string, target: string, style: ViewEdge['style'] = 'ref', labels: string[] = []): ViewEdge => ({ id: `${source}->${target}`, source, target, style, labels })

// vpc ⊃ subnet ⊃ web; a db outside; a tricky name and a variable pill
const fixture: ViewGraph = {
  nodes: [
    vnode(infra('aws_instance.web', { name: 'web "prod" <1> & co', friendly: 'EC2 [VM]' }), 'aws_subnet.a'),
    vnode(infra('aws_vpc.main', { friendly: 'VPC' }), undefined, true),
    vnode(infra('aws_subnet.a', { friendly: 'Subnet' }), 'aws_vpc.main', true),
    vnode(infra('aws_db_instance.db', { friendly: 'RDS', count: '2' })),
    { ...vnode(infra('var.region', { name: 'region', kind: 'variable' })), width: 200, height: 50 },
  ],
  edges: [
    edge('aws_db_instance.db', 'aws_instance.web', 'explicit', ['depends_on']),
    edge('var.region', 'aws_instance.web', 'ref', ['var.region']),
    edge('aws_subnet.a', 'aws_db_instance.db', 'glue', ['association']),
  ],
  hiddenCount: 0,
}
const positions = new Map([
  ['aws_vpc.main', { x: 300, y: 0, width: 400, height: 300 }],
  ['aws_subnet.a', { x: 20, y: 50, width: 360, height: 200 }],
  ['aws_instance.web', { x: 30, y: 60, width: 240, height: 66 }],
  ['aws_db_instance.db', { x: 0, y: 400, width: 240, height: 66 }],
  ['var.region', { x: 0, y: 100, width: 200, height: 50 }],
])

// ---------- tiny XML parser (elements, attributes, text) that fails the test on malformed input
interface El {
  tag: string
  attrs: Record<string, string>
  children: El[]
  text: string
}
function parseXml(src: string): El {
  const decl = src.match(/^<\?xml[^?]*\?>\s*/)
  let i = decl ? decl[0].length : 0
  const stack: El[] = [{ tag: '#doc', attrs: {}, children: [], text: '' }]
  const unescape = (s: string) => {
    expect(s).not.toMatch(/&(?!(amp|lt|gt|quot|apos|#\d+);)/)
    expect(s).not.toMatch(/[<>]/)
    return s.replace(/&(amp|lt|gt|quot|apos|#\d+);/g, (_, e: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[e] ?? String.fromCharCode(Number(e.slice(1))))
  }
  while (i < src.length) {
    if (src[i] !== '<') {
      const next = src.indexOf('<', i)
      stack[stack.length - 1].text += unescape(src.slice(i, next < 0 ? undefined : next))
      i = next < 0 ? src.length : next
      continue
    }
    const close = src.indexOf('>', i)
    expect(close).toBeGreaterThan(i)
    const raw = src.slice(i + 1, close)
    i = close + 1
    if (raw.startsWith('/')) {
      const el = stack.pop()!
      expect(raw.slice(1)).toBe(el.tag)
      continue
    }
    const selfClose = raw.endsWith('/')
    const body = selfClose ? raw.slice(0, -1) : raw
    const m = body.match(/^([A-Za-z_][\w.:-]*)((?:\s+[A-Za-z_][\w.:-]*="[^"]*")*)\s*$/)
    expect(m, `bad tag <${raw}>`).toBeTruthy()
    const attrs: Record<string, string> = {}
    for (const a of m![2].matchAll(/([A-Za-z_][\w.:-]*)="([^"]*)"/g)) {
      expect(attrs[a[1]], `duplicate attribute ${a[1]}`).toBeUndefined()
      attrs[a[1]] = unescape(a[2])
    }
    const el: El = { tag: m![1], attrs, children: [], text: '' }
    stack[stack.length - 1].children.push(el)
    if (!selfClose) stack.push(el)
  }
  expect(stack.length).toBe(1)
  expect(stack[0].children.length).toBe(1)
  return stack[0].children[0]
}
const find = (el: El, tag: string): El[] => (el.tag === tag ? [el] : el.children.flatMap((c) => find(c, tag)))
const byId = (el: El, id: string): El | undefined => (el.attrs.id === id ? el : el.children.map((c) => byId(c, id)).find(Boolean))

describe('vector SVG export', () => {
  const svg = toVectorSvg(fixture, { mode: 'detailed', direction: 'RIGHT', name: 'demo <&> "x"', positions })
  const doc = parseXml(svg)

  it('is a standalone, well-formed SVG with size, viewBox and a background', () => {
    expect(doc.tag).toBe('svg')
    expect(doc.attrs.xmlns).toBe('http://www.w3.org/2000/svg')
    const { width, height, viewBox } = doc.attrs
    expect(viewBox).toBe(`0 0 ${width} ${height}`)
    expect(Number(width)).toBeGreaterThan(700)
    expect(find(doc, 'title')[0].text).toBe('demo <&> "x"')
    const bg = doc.children.find((c) => c.tag === 'rect')!
    expect(bg.attrs).toMatchObject({ width, height, fill: '#ffffff' })
    expect(svg).not.toMatch(/foreignObject|xlink:href|href=|url\((?!#arrow\))/)
  })

  it('defines the arrowhead marker and uses it on every edge, dashing explicit and glue edges', () => {
    const marker = find(doc, 'marker')
    expect(marker.map((m) => m.attrs.id)).toEqual(['arrow'])
    expect(find(marker[0], 'path').length).toBe(1)
    const paths = find(byId(doc, 'edges')!, 'path')
    expect(paths.length).toBe(fixture.edges.length)
    for (const p of paths) {
      expect(p.attrs['marker-end']).toBe('url(#arrow)')
      expect(p.attrs.d).toMatch(/^M-?[\d.]+,-?[\d.]+ C(-?[\d.]+,-?[\d.]+ ){2}-?[\d.]+,-?[\d.]+$/)
    }
    expect(paths.map((p) => p.attrs['stroke-dasharray'] ?? '').sort()).toEqual(['', '2 5', '6 5'])
  })

  it('converts nested container positions to absolute coordinates', () => {
    const rect = (id: string) => find(byId(doc, id)!, 'rect')[0].attrs
    const vpc = rect('n_aws_vpc_main')
    const subnet = rect('n_aws_subnet_a')
    const web = rect('n_aws_instance_web')
    // subnet is (20, 50) inside the vpc, web is (30, 60) inside the subnet
    expect(Number(subnet.x) - Number(vpc.x)).toBe(20)
    expect(Number(subnet.y) - Number(vpc.y)).toBe(50)
    expect(Number(web.x) - Number(vpc.x)).toBe(50)
    expect(Number(web.y) - Number(vpc.y)).toBe(110)
    // containers draw below edges, edges below cards
    const order = doc.children.map((c) => c.attrs.id).filter(Boolean)
    expect(order).toEqual(['containers', 'edges', 'nodes', 'edge-labels'])
    expect(byId(byId(doc, 'containers')!, 'n_aws_subnet_a')).toBeTruthy()
    expect(byId(byId(doc, 'nodes')!, 'n_aws_instance_web')).toBeTruthy()
  })

  it('escapes text and shows name, type, badges and edge labels', () => {
    expect(svg).toContain('web &quot;prod&quot; &lt;1&gt; &amp; co')
    const texts = find(doc, 'text').map((t) => t.text)
    expect(texts).toContain('web "prod" <1> & co')
    expect(texts).toContain('aws_thing') // Detailed shows the raw type
    expect(texts).toContain('×2')
    expect(texts).toContain('VAR')
    expect(texts).toContain('region') // var.region → last segment
    expect(texts).toContain('depends_on')
    expect(texts).toContain('association')
  })

  it('hides non-glue edge labels in Easy mode and is deterministic', () => {
    const easy = toVectorSvg(fixture, { mode: 'easy', direction: 'DOWN', name: 'x', positions })
    const texts = find(parseXml(easy), 'text').map((t) => t.text)
    expect(texts).toContain('association')
    expect(texts).not.toContain('depends_on')
    expect(texts).toContain('EC2 [VM]')
    const shuffled = { ...fixture, nodes: [...fixture.nodes].reverse(), edges: [...fixture.edges].reverse() }
    expect(toVectorSvg(shuffled, { mode: 'easy', direction: 'DOWN', name: 'x', positions })).toBe(easy)
  })

  it('inlines icon shapes, dropping anything that is not plain geometry', () => {
    const icons = new Map<string, IconShape[]>([
      ['Server', [['rect', { x: '2', y: '2', width: '20', height: '8', rx: '2', onclick: 'x' }], ['script', { d: 'alert(1)' }], ['path', { d: 'M6 6h.01' }]]],
    ])
    const out = parseXml(toVectorSvg(fixture, { mode: 'easy', direction: 'RIGHT', name: 'x', positions, icons }))
    const g = byId(out, 'n_aws_instance_web')!.children.find((c) => c.tag === 'g')!
    const card = byId(out, 'n_aws_instance_web')!.children[0].attrs
    // 18 px icon centred in the 38 px icon box 10 px from the card's left edge
    expect(g.attrs.transform).toBe(`translate(${Number(card.x) + 20} ${Number(card.y) + 33 - 9}) scale(0.75)`)
    expect(g.children.map((c) => c.tag)).toEqual(['rect', 'path'])
    expect(g.children[0].attrs.onclick).toBeUndefined()
    expect(find(out, 'script')).toEqual([])
  })

  it('uses the palette it is given', () => {
    const pal = { bg: '#000000', card: '#0a0a0a', containerBg: '#040404', border: '#1f1f1f', borderStrong: '#2e2e2e', text: '#ededed', text2: '#a1a1a1', text3: '#6e6e6e', panel: '#0a0a0a', panel2: '#111111', panel3: '#1a1a1a', edge: '#3a3a3a' }
    const dark = toVectorSvg(fixture, { mode: 'easy', direction: 'RIGHT', name: 'x', positions, palette: pal })
    expect(dark).not.toContain('#ffffff')
    expect(dark).toContain('fill="#3a3a3a"') // arrowhead
  })

  it('exports laid-out samples compactly', async () => {
    for (const [files, mode] of [
      [awsSample, 'easy'],
      [awsSample, 'detailed'],
      [dockerSample, 'detailed'],
    ] as const) {
      const view = computeView(buildProject(files), mode)
      const { positions: pos, direction } = await layoutView(view, 'RIGHT')
      const out = toVectorSvg(view, { mode, direction, name: 'sample', positions: pos })
      const parsed = parseXml(out)
      expect(out.length).toBeLessThan(200_000)
      const groups = [...byId(parsed, 'containers')!.children, ...byId(parsed, 'nodes')!.children].filter((g) => g.tag === 'g' && g.attrs.id?.startsWith('n_'))
      expect(groups.length).toBe(view.nodes.length)
      expect(find(byId(parsed, 'edges')!, 'path').length).toBe(view.edges.length)
    }
  })
})

describe('helpers', () => {
  it('ports React Flow bezier geometry', () => {
    // getBezierPath({ sourceX: 0, sourceY: 0, sourcePosition: right, targetX: 100, targetY: 50, targetPosition: left, curvature: 0.3 })
    const { points, label } = bezierEdge([0, 0], 'right', [100, 50], 'left')
    expect(points).toEqual([[0, 0], [50, 0], [50, 50], [100, 50]])
    expect(label).toEqual([50, 25])
    // backwards edge: control points curve out by curvature * 25 * sqrt(distance)
    const back = bezierEdge([100, 0], 'right', [0, 0], 'left')
    expect(back.points[1][0]).toBeCloseTo(100 + 0.3 * 25 * 10)
  })

  it('truncates text with an ellipsis', () => {
    const font = { size: 10, weight: 400, mono: true }
    expect(fitText('short', 100, font, estimateText)).toBe('short')
    const cut = fitText('a-very-long-resource-name', 60, font, estimateText)
    expect(cut.endsWith('…')).toBe(true)
    expect(estimateText(cut, font)).toBeLessThanOrEqual(60)
  })

  it('shortens edge labels like the canvas', () => {
    expect(edgeLabelText(['aws_vpc.main.id', 'vpc_id', 'vpc_id'])).toBe('id, vpc_id')
    expect(edgeLabelText(['a', 'b', 'c', 'd'])).toBe('a, b +2')
  })
})
