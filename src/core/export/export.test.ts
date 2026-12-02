import { describe, expect, it } from 'vitest'
import type { InfraNode } from '../model/build'
import { buildProject } from '../model/build'
import { computeView, type ViewEdge, type ViewGraph, type ViewNode } from '../model/view'
import { layoutView } from '../model/layout'
import { awsSample } from '../../samples/aws'
import { dockerSample } from '../../samples/docker'
import { mermaidText, toMermaid } from './mermaid'
import { toDrawio, xmlEscape } from './drawio'
import { safeIds } from './common'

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
  icon: 'box',
  provider: 'aws',
  ...o,
})
const vnode = (n: InfraNode, parent?: string, isContainer = false): ViewNode => ({ id: n.id, node: n, parent, isContainer, width: 240, height: 66 })
const edge = (source: string, target: string, style: ViewEdge['style'] = 'ref', labels: string[] = []): ViewEdge => ({ id: `${source}->${target}`, source, target, style, labels })

// vpc ⊃ subnet ⊃ web; a db outside; a tricky name and a node literally called "end"
const fixture: ViewGraph = {
  nodes: [
    vnode(infra('aws_instance.web', { name: 'web "prod" <1>', friendly: 'EC2 [VM] & #1' }), 'aws_subnet.a'),
    vnode(infra('aws_vpc.main', { friendly: 'VPC' }), undefined, true),
    vnode(infra('aws_subnet.a', { friendly: 'Subnet' }), 'aws_vpc.main', true),
    vnode(infra('aws_db_instance.db', { friendly: 'RDS | DB' })),
    vnode(infra('end', { name: 'end', kind: 'variable', pillLabel: 'var' })),
  ],
  edges: [
    edge('aws_db_instance.db', 'aws_instance.web', 'explicit', ['depends_on']),
    edge('end', 'aws_instance.web', 'ref', ['ami']),
    edge('aws_vpc.main', 'aws_instance.web', 'ref', ['vpc_id']), // into its own subgraph
    edge('aws_subnet.a', 'aws_db_instance.db', 'glue', ['association']),
  ],
  hiddenCount: 0,
}

describe('ids', () => {
  it('are safe identifiers and unique even when sanitising collides', () => {
    const ids = safeIds(['a.b', 'a-b', 'a_b', 'web/Dockerfile#stage.build', '…'])
    expect([...ids.values()]).toEqual(['n_a_b', 'n_a_b_2', 'n_a_b_3', 'n_web_Dockerfile_stage_build', 'n_node'])
  })
})

describe('Mermaid export', () => {
  it('escapes quotes, entities, HTML and pipes', () => {
    expect(mermaidText('a "b" <c> & #d | `e`\nf')).toBe('a #quot;b#quot; #60;c#62; #38; #35;d #124; #96;e#96; f')
  })

  it('nests subgraphs, dashes explicit/glue edges and labels edges in Detailed mode', () => {
    expect(toMermaid(fixture, { mode: 'detailed', direction: 'RIGHT' })).toBe(
      [
        'flowchart LR',
        '  n_aws_db_instance_db["db<br/>aws_thing"]',
        '  subgraph n_aws_vpc_main["main<br/>aws_thing"]',
        '    subgraph n_aws_subnet_a["a<br/>aws_thing"]',
        '      n_aws_instance_web["web #quot;prod#quot; #60;1#62;<br/>aws_thing"]',
        '    end',
        '  end',
        '  n_end(["end<br/>var"])',
        '  n_aws_db_instance_db -.->|"depends_on"| n_aws_instance_web',
        '  n_aws_subnet_a -.->|"association"| n_aws_db_instance_db',
        "  %% n_aws_vpc_main -> n_aws_instance_web omitted: Mermaid can't link a subgraph to its own contents",
        '  n_end -->|"ami"| n_aws_instance_web',
        '',
      ].join('\n'),
    )
  })

  it('uses friendly names, TB direction and only glue labels in Easy mode', () => {
    const out = toMermaid(fixture, { mode: 'easy', direction: 'DOWN' })
    expect(out.startsWith('flowchart TB\n')).toBe(true)
    expect(out).toContain('n_aws_instance_web["web #quot;prod#quot; #60;1#62;<br/>EC2 [VM] #38; #35;1"]')
    expect(out).toContain('n_aws_db_instance_db["db<br/>RDS #124; DB"]')
    expect(out).toContain('n_aws_db_instance_db -.-> n_aws_instance_web')
    expect(out).toContain('n_aws_subnet_a -.->|"association"| n_aws_db_instance_db')
    expect(out).toContain('n_end --> n_aws_instance_web')
  })

  it('is stable regardless of input order', () => {
    const shuffled: ViewGraph = { ...fixture, nodes: [...fixture.nodes].reverse(), edges: [...fixture.edges].reverse() }
    expect(toMermaid(shuffled, { mode: 'detailed', direction: 'RIGHT' })).toBe(toMermaid(fixture, { mode: 'detailed', direction: 'RIGHT' }))
  })

  it('exports the AWS sample with balanced subgraphs and every node once', () => {
    const view = computeView(buildProject(awsSample), 'easy')
    const out = toMermaid(view, { mode: 'easy', direction: 'RIGHT' })
    const lines = out.trim().split('\n')
    const opens = lines.filter((l) => /^\s*subgraph /.test(l)).length
    expect(opens).toBeGreaterThan(0)
    expect(lines.filter((l) => l.trim() === 'end').length).toBe(opens)
    expect(opens + lines.filter((l) => /^\s*n_\w+[[(]/.test(l)).length).toBe(view.nodes.length)
    // every line is a declaration, a block delimiter, an edge or a comment
    for (const l of lines.slice(1)) expect(l).toMatch(/^\s*(subgraph n_\w+\[".*"\]|end|n_\w+(\[|\(\[|\[\/)".*"(\]|\]\)|\/\])|n_\w+ (-->|-\.->)(\|".*"\|)? n_\w+|%%.*)$/)
  })
})

// ---- a tiny strict XML reader: enough to prove well-formedness and walk the cells
interface El {
  tag: string
  attrs: Record<string, string>
  children: El[]
}
function parseXml(src: string): El {
  const decl = src.match(/^<\?xml[^?]*\?>\s*/)
  let i = decl ? decl[0].length : 0
  const stack: El[] = [{ tag: '#doc', attrs: {}, children: [] }]
  const unescape = (s: string) => {
    expect(s).not.toMatch(/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/i)
    expect(s).not.toMatch(/[<]/)
    return s.replace(/&(amp|lt|gt|quot|apos|#\d+);/g, (_, e: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[e] ?? String.fromCharCode(Number(e.slice(1))))
  }
  while (i < src.length) {
    if (src[i] !== '<') {
      const next = src.indexOf('<', i)
      const text = src.slice(i, next < 0 ? undefined : next)
      expect(text.trim()).toBe('') // no mixed content in this format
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
    const m = body.match(/^([A-Za-z_][\w.-]*)((?:\s+[A-Za-z_][\w.-]*="[^"]*")*)\s*$/)
    expect(m, `bad tag <${raw}>`).toBeTruthy()
    const attrs: Record<string, string> = {}
    for (const a of m![2].matchAll(/([A-Za-z_][\w.-]*)="([^"]*)"/g)) {
      expect(attrs[a[1]], `duplicate attribute ${a[1]}`).toBeUndefined()
      attrs[a[1]] = unescape(a[2])
    }
    const el: El = { tag: m![1], attrs, children: [] }
    stack[stack.length - 1].children.push(el)
    if (!selfClose) stack.push(el)
  }
  expect(stack.length).toBe(1)
  expect(stack[0].children.length).toBe(1)
  return stack[0].children[0]
}
const find = (el: El, tag: string): El[] => (el.tag === tag ? [el] : el.children.flatMap((c) => find(c, tag)))

function checkCells(xml: string, view: ViewGraph) {
  const doc = parseXml(xml)
  expect(doc.tag).toBe('mxfile')
  const cells = find(doc, 'mxCell')
  const ids = cells.map((c) => c.attrs.id)
  expect(new Set(ids).size).toBe(ids.length)
  const byId = new Map(cells.map((c) => [c.attrs.id, c]))
  const seen = new Set<string>()
  for (const c of cells) {
    if (c.attrs.id !== '0') {
      // parent defined before the child, and it is the root layer or a container vertex
      expect(seen.has(c.attrs.parent), `${c.attrs.id} parent ${c.attrs.parent}`).toBe(true)
      const p = byId.get(c.attrs.parent)!
      if (p.attrs.id !== '1' && p.attrs.id !== '0') expect(p.attrs.style).toContain('container=1')
    }
    if (c.attrs.edge) {
      expect(byId.get(c.attrs.source)?.attrs.vertex).toBe('1')
      expect(byId.get(c.attrs.target)?.attrs.vertex).toBe('1')
    }
    seen.add(c.attrs.id)
  }
  expect(cells.filter((c) => c.attrs.vertex).length).toBe(view.nodes.length)
  expect(cells.filter((c) => c.attrs.edge).length).toBe(view.edges.length)
  return { doc, cells }
}

describe('draw.io export', () => {
  it('escapes XML', () => {
    expect(xmlEscape(`a<b>&"c"'\n\u0001`)).toBe('a&lt;b&gt;&amp;&quot;c&quot;&apos;&#10;')
  })

  it('writes well-formed XML with containers as parents and escaped labels', () => {
    const positions = new Map(fixture.nodes.map((n, i) => [n.id, { x: i * 10, y: 5, width: 100.123, height: 50 }]))
    const xml = toDrawio(fixture, { mode: 'easy', name: 'demo <&> "x"', positions })
    const { doc, cells } = checkCells(xml, fixture)
    expect(find(doc, 'diagram')[0].attrs.name).toBe('demo <&> "x"')
    const web = cells.find((c) => c.attrs.id === 'n_aws_instance_web')!
    expect(web.attrs.parent).toBe('n_aws_subnet_a')
    // HTML label: the user's text is HTML-escaped inside the (XML-escaped) attribute
    expect(web.attrs.value).toContain('<b>web &quot;prod&quot; &lt;1&gt;</b>')
    expect(web.attrs.value).toContain('EC2 [VM] &amp; #1')
    expect(cells.find((c) => c.attrs.id === 'n_aws_subnet_a')!.attrs.style).toMatch(/^swimlane;/)
    expect(find(web, 'mxGeometry')[0].attrs).toMatchObject({ x: '0', y: '5', width: '100.12', height: '50' })
    const dashed = cells.filter((c) => c.attrs.edge && c.attrs.style.includes('dashed=1'))
    expect(dashed.length).toBe(2) // explicit + glue
    expect(cells.find((c) => c.attrs.source === 'n_aws_subnet_a')!.attrs.value).toBe('association')
  })

  it('exports laid-out samples (AWS easy, Compose detailed)', async () => {
    for (const [files, mode] of [
      [awsSample, 'easy'],
      [dockerSample, 'detailed'],
    ] as const) {
      const view = computeView(buildProject(files), mode)
      const { positions } = await layoutView(view, 'RIGHT')
      const xml = toDrawio(view, { mode, name: 'sample', positions })
      const { cells } = checkCells(xml, view)
      const containers = view.nodes.filter((n) => view.nodes.some((c) => c.parent === n.id)).length
      expect(cells.filter((c) => c.attrs.style?.startsWith('swimlane;')).length).toBe(containers)
      if (mode === 'easy') expect(containers).toBeGreaterThan(0)
    }
  })
})
