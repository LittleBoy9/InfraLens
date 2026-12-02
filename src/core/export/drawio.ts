/**
 * ViewGraph + laid-out positions → uncompressed draw.io (diagrams.net) file.
 * Containers are swimlane cells and their children are parented to them, so
 * positions stay relative to the container exactly as ELK / React Flow keep them.
 * Styles are monochrome (the light theme's greys) so the file reads in any doc.
 */
import type { Positioned } from '../model/layout'
import type { ViewGraph, ViewMode } from '../model/view'
import { edgeCaption, flatten, isSmall, nodeCaption, safeIds, sortedEdges, viewTree } from './common'

export interface DrawioOptions {
  mode: ViewMode
  /** diagram (page) name, e.g. the project name */
  name: string
  /** node positions relative to their parent container, plus sizes */
  positions: Map<string, Positioned>
}

/** Escape for an XML attribute value or text node. */
export function xmlEscape(s: string): string {
  return (
    s
      // characters XML 1.0 doesn't allow at all
      // oxlint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
      .replace(/[&<>"'\n\r\t]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;', '\n': '&#10;', '\r': '&#13;', '\t': '&#9;' })[c]!)
  )
}

/** draw.io labels with `html=1` are HTML: escape the user's text for HTML first. */
const html = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

const INK = '#0a0a0a'
const INK_2 = '#525252'
const INK_3 = '#8f8f8f'
const PAPER = '#ffffff'
const PAPER_2 = '#fafafa'

const style = (o: Record<string, string | number>) =>
  Object.entries(o)
    .map(([k, v]) => (v === '' ? k : `${k}=${v}`)) // '' = bare shape name, e.g. `swimlane`
    .join(';') + ';'

const num = (n: number) => String(Math.round(n * 100) / 100)

export function toDrawio(view: ViewGraph, { mode, name, positions }: DrawioOptions): string {
  const order = flatten(viewTree(view))
  const ids = safeIds(order.map((t) => t.node.id))
  const cells: string[] = ['<mxCell id="0"/>', '<mxCell id="1" parent="0"/>']

  for (const { node: v, children } of order) {
    const n = v.node
    const id = ids.get(v.id)!
    const parent = (v.parent && ids.get(v.parent)) || '1'
    const p = positions.get(v.id) ?? { x: 0, y: 0, width: v.width, height: v.height }
    const { title, subtitle } = nodeCaption(n, mode)
    let value: string
    let st: string
    if (children.length) {
      value = `<b>${html(title)}</b>&nbsp;&nbsp;<font color="${INK_3}">${html(subtitle)}</font>`
      st = style({
        swimlane: '',
        html: 1,
        whiteSpace: 'wrap',
        container: 1,
        collapsible: 0,
        startSize: 32,
        rounded: 1,
        arcSize: 4,
        align: 'left',
        spacingLeft: 12,
        fontSize: 12,
        fontColor: INK,
        strokeColor: INK_3,
        fillColor: PAPER_2,
        swimlaneFillColor: PAPER_2,
        swimlaneLine: 0,
        ...(n.kind === 'module' ? { dashed: 1, dashPattern: '6 4' } : {}),
      })
    } else {
      value = `<b>${html(title)}</b><br><font style="font-size:11px" color="${INK_2}">${html(subtitle)}</font>`
      st = style({
        rounded: 1,
        arcSize: isSmall(n) ? 50 : 14,
        whiteSpace: 'wrap',
        html: 1,
        align: 'left',
        spacingLeft: 12,
        fontSize: 12,
        fontColor: INK,
        strokeColor: INK_2,
        fillColor: PAPER,
        ...(n.kind === 'data' ? { dashed: 1 } : {}),
      })
    }
    cells.push(
      `<mxCell id="${xmlEscape(id)}" value="${xmlEscape(value)}" style="${xmlEscape(st)}" vertex="1" parent="${xmlEscape(parent)}">` +
        `<mxGeometry x="${num(p.x)}" y="${num(p.y)}" width="${num(p.width)}" height="${num(p.height)}" as="geometry"/></mxCell>`,
    )
  }

  sortedEdges(view).forEach((e, i) => {
    const s = ids.get(e.source)
    const t = ids.get(e.target)
    if (!s || !t) return
    const cap = edgeCaption(e, mode)
    const st = style({
      edgeStyle: 'orthogonalEdgeStyle',
      rounded: 1,
      html: 1,
      endArrow: 'block',
      endFill: 1,
      strokeColor: INK_3,
      strokeWidth: 1.5,
      fontSize: 10,
      fontColor: INK_2,
      labelBackgroundColor: PAPER,
      ...(e.style === 'explicit' ? { dashed: 1, dashPattern: '6 5' } : e.style === 'glue' ? { dashed: 1, dashPattern: '2 5' } : {}),
    })
    cells.push(
      `<mxCell id="e_${i + 1}" value="${xmlEscape(html(cap))}" style="${xmlEscape(st)}" edge="1" parent="1" source="${xmlEscape(s)}" target="${xmlEscape(t)}">` +
        `<mxGeometry relative="1" as="geometry"/></mxCell>`,
    )
  })

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<mxfile host="InfraLens" type="device">',
    `  <diagram id="infralens-${mode}" name="${xmlEscape(name)}">`,
    '    <mxGraphModel dx="0" dy="0" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="0" pageScale="1" math="0" shadow="0">',
    '      <root>',
    ...cells.map((c) => `        ${c}`),
    '      </root>',
    '    </mxGraphModel>',
    '  </diagram>',
    '</mxfile>',
    '',
  ].join('\n')
}
