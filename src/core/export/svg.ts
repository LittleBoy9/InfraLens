/**
 * ViewGraph + laid-out positions → standalone vector SVG: real <rect>/<text>/<path>
 * elements (no foreignObject, no external refs), so the file stays small and opens as
 * editable shapes in Inkscape, Illustrator and Figma.
 *
 * Geometry mirrors the canvas: cards, pills and container boxes use the same sizes as
 * the CSS in `styles/app.css`; edges are React Flow's bezier (`getBezierPath`,
 * curvature 0.3) between the same handles, ported here because core can't import
 * React Flow. Colours come from the caller (the viewer passes the current theme's
 * resolved tokens) and default to the light theme.
 */
import { isTerraformFamily, moduleWord, type InfraNode } from '../model/build'
import type { Direction, Positioned } from '../model/layout'
import type { ViewGraph, ViewMode } from '../model/view'
import { edgeCaption, flatten, safeIds, sortedEdges, viewTree } from './common'
import { xmlEscape } from './drawio'

export interface SvgPalette {
  bg: string
  card: string
  containerBg: string
  border: string
  borderStrong: string
  text: string
  text2: string
  text3: string
  panel: string
  panel2: string
  panel3: string
  edge: string
}

/** light theme tokens (`styles/base.css`), alpha tokens pre-composited on white */
export const LIGHT_PALETTE: SvgPalette = {
  bg: '#ffffff',
  card: '#ffffff',
  containerBg: '#fcfcfc',
  border: '#ebebeb',
  borderStrong: '#d6d6d6',
  text: '#0a0a0a',
  text2: '#525252',
  text3: '#8f8f8f',
  panel: '#ffffff',
  panel2: '#fafafa',
  panel3: '#f0f0f0',
  edge: '#c7c7c7',
}

/** One shape of a 24×24 icon (lucide's `[tag, attrs]` node format). */
export type IconShape = [tag: string, attrs: Record<string, string>]

export interface TextFont {
  size: number
  weight: number
  mono?: boolean
}

/** width of `text` in px; the viewer passes a canvas-based measurer, tests use the estimate */
export type MeasureText = (text: string, font: TextFont) => number

export interface SvgOptions {
  mode: ViewMode
  /** layout direction in use: decides which sides edges leave and enter */
  direction: Direction
  /** document title, e.g. the project name */
  name: string
  /** node positions relative to their parent container, plus sizes (as React Flow / ELK keep them) */
  positions: Map<string, Positioned>
  palette?: SvgPalette
  /** icon shapes keyed by `InfraNode.icon`; nodes whose icon is missing just get the empty icon box */
  icons?: Map<string, IconShape[]>
  measure?: MeasureText
}

export const SANS = 'Geist, system-ui, sans-serif'
export const MONO = "'Geist Mono', ui-monospace, monospace"

/** Rough text width for when no real measurer is available (Node / tests). */
export const estimateText: MeasureText = (text, { size, weight, mono }) => [...text].length * size * (mono ? 0.6 : weight >= 600 ? 0.58 : 0.54)

const num = (n: number) => String(Math.round(n * 100) / 100)

/** Cut `text` so it fits `max` px, ending in an ellipsis (like CSS `text-overflow: ellipsis`). */
export function fitText(text: string, max: number, font: TextFont, measure: MeasureText): string {
  if (measure(text, font) <= max) return text
  const chars = [...text]
  let lo = 0
  let hi = chars.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (measure(chars.slice(0, mid).join('') + '…', font) <= max) lo = mid
    else hi = mid - 1
  }
  return lo ? chars.slice(0, lo).join('').trimEnd() + '…' : ''
}

// ---------- React Flow's bezier edge (getBezierPath in @xyflow/system), curvature 0.3

type Side = 'left' | 'right' | 'top' | 'bottom'
type Pt = [number, number]

const controlOffset = (distance: number, c: number) => (distance >= 0 ? 0.5 * distance : c * 25 * Math.sqrt(-distance))

function control(side: Side, [x1, y1]: Pt, [x2, y2]: Pt, c: number): Pt {
  switch (side) {
    case 'left':
      return [x1 - controlOffset(x1 - x2, c), y1]
    case 'right':
      return [x1 + controlOffset(x2 - x1, c), y1]
    case 'top':
      return [x1, y1 - controlOffset(y1 - y2, c)]
    case 'bottom':
      return [x1, y1 + controlOffset(y2 - y1, c)]
  }
}

/** Edge geometry: cubic bezier points and the label centre, exactly as the canvas draws it. */
export function bezierEdge(s: Pt, sSide: Side, t: Pt, tSide: Side, curvature = 0.3) {
  const c1 = control(sSide, s, t, curvature)
  const c2 = control(tSide, t, s, curvature)
  const label: Pt = [s[0] * 0.125 + c1[0] * 0.375 + c2[0] * 0.375 + t[0] * 0.125, s[1] * 0.125 + c1[1] * 0.375 + c2[1] * 0.375 + t[1] * 0.125]
  return { points: [s, c1, c2, t] as [Pt, Pt, Pt, Pt], label }
}

/**
 * Where an edge meets a node: React Flow's 6 px handle sits centred on the inside of the
 * card's 1 px border, and the edge attaches to its outer side, i.e. 3 − 1 = 2 px outside the box.
 */
const HANDLE_OUTSET = 2
function handlePoint(r: Positioned, side: Side): Pt {
  const h = HANDLE_OUTSET
  switch (side) {
    case 'left':
      return [r.x - h, r.y + r.height / 2]
    case 'right':
      return [r.x + r.width + h, r.y + r.height / 2]
    case 'top':
      return [r.x + r.width / 2, r.y - h]
    case 'bottom':
      return [r.x + r.width / 2, r.y + r.height + h]
  }
}

const bezierAt = ([p0, p1, p2, p3]: [Pt, Pt, Pt, Pt], t: number): Pt => {
  const u = 1 - t
  const a = u * u * u
  const b = 3 * u * u * t
  const c = 3 * u * t * t
  const d = t * t * t
  return [a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0], a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1]]
}

// ---------- card text (same wording as the canvas, features/viewer/diagram/nodes.tsx)

const SMALL = new Set(['variable', 'local', 'output', 'provider'])
const shortSrc = (s?: string) => (!s ? 'module' : s.length > 34 ? '…' + s.slice(-33) : s)

function cardType(n: InfraNode, mode: ViewMode) {
  const word = moduleWord(n)
  if (mode === 'easy') return word ? `${word} · ${shortSrc(n.source)}` : n.friendly
  return word ? shortSrc(n.source) : n.type
}

function pillLabel(n: InfraNode) {
  return n.pillLabel ?? (n.kind === 'variable' ? 'var' : n.kind === 'local' ? 'local' : n.kind === 'output' ? 'output' : 'provider')
}

function badges(n: InfraNode): string[] {
  const out: string[] = []
  if (n.instances !== undefined) out.push(`×${n.instances}`)
  else if (n.count) out.push(`×${/^\d+$/.test(n.count.trim()) ? n.count.trim() : 'N'}`)
  else if (n.forEach) out.push('for_each')
  if (n.kind === 'data') out.push(isTerraformFamily(n.format) ? 'read' : 'pull')
  return out
}

/** Edge label text as the canvas shows it: last path segment of each label, at most two. */
export function edgeLabelText(labels: string[]): string {
  const uniq = [...new Set(labels.map((x) => x.split('.').pop()!))]
  return uniq.length > 2 ? `${uniq.slice(0, 2).join(', ')} +${uniq.length - 2}` : uniq.join(', ')
}

// ---------- SVG building blocks

const attrs = (o: Record<string, string | number | undefined>) =>
  Object.entries(o)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => ` ${k}="${xmlEscape(typeof v === 'number' ? num(v) : v!)}"`)
    .join('')

const el = (tag: string, o: Record<string, string | number | undefined>, body?: string) => (body === undefined ? `<${tag}${attrs(o)}/>` : `<${tag}${attrs(o)}>${body}</${tag}>`)

const ICON_TAGS = new Set(['path', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'rect'])
const ICON_ATTRS = new Set(['d', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'width', 'height', 'points'])

/** Icon shapes, scaled from lucide's 24×24 grid into a `size` box at (x, y). Unknown tags / attributes are dropped. */
function icon(shapes: IconShape[] | undefined, x: number, y: number, size: number, color: string): string {
  if (!shapes?.length) return ''
  const body = shapes
    .filter(([tag]) => ICON_TAGS.has(tag))
    .map(([tag, a]) => el(tag, Object.fromEntries(Object.entries(a).filter(([k, v]) => ICON_ATTRS.has(k) && typeof v === 'string'))))
    .join('')
  if (!body) return ''
  return el(
    'g',
    { transform: `translate(${num(x)} ${num(y)}) scale(${num(size / 24)})`, fill: 'none', stroke: color, 'stroke-width': 1.9, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
    body,
  )
}

export function toVectorSvg(view: ViewGraph, opts: SvgOptions): string {
  const { mode, direction, name, positions } = opts
  const pal = opts.palette ?? LIGHT_PALETTE
  const measure = opts.measure ?? estimateText
  const icons = opts.icons ?? new Map<string, IconShape[]>()

  // absolute boxes: positions are relative to the parent container, so walk parents first
  const order = flatten(viewTree(view))
  const ids = safeIds(order.map((t) => t.node.id))
  const abs = new Map<string, Positioned>()
  for (const { node: v } of order) {
    const p = positions.get(v.id) ?? { x: 0, y: 0, width: v.width, height: v.height }
    const parent = v.parent ? abs.get(v.parent) : undefined
    abs.set(v.id, { x: p.x + (parent?.x ?? 0), y: p.y + (parent?.y ?? 0), width: p.width, height: p.height })
  }

  // edges first (they decide part of the bounds)
  const [sSide, tSide]: [Side, Side] = direction === 'DOWN' ? ['bottom', 'top'] : ['right', 'left']
  const edges = sortedEdges(view).flatMap((e) => {
    const s = abs.get(e.source)
    const t = abs.get(e.target)
    if (!s || !t) return []
    const geo = bezierEdge(handlePoint(s, sSide), sSide, handlePoint(t, tSide), tSide)
    const showLabel = edgeCaption(e, mode) !== ''
    return [{ e, geo, label: showLabel ? edgeLabelText(e.labels) : '' }]
  })

  const labelFont = (glue: boolean): TextFont => ({ size: 10, weight: 400, mono: !glue })
  const labels = edges
    .filter((x) => x.label)
    .map((x) => {
      const font = labelFont(x.e.style === 'glue')
      const text = fitText(x.label, 180 - 14, font, measure)
      const w = Math.min(180, measure(text, font) + 14)
      const h = 17
      const [cx, cy] = x.geo.label
      return { x: cx - w / 2, y: cy - h / 2, w, h, text, glue: x.e.style === 'glue' }
    })

  // bounds over nodes, sampled edge curves and labels
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  const grow = (x: number, y: number) => {
    minX = Math.min(minX, x)
    minY = Math.min(minY, y)
    maxX = Math.max(maxX, x)
    maxY = Math.max(maxY, y)
  }
  for (const r of abs.values()) {
    grow(r.x, r.y)
    grow(r.x + r.width, r.y + r.height)
  }
  for (const { geo } of edges) for (let i = 0; i <= 16; i++) grow(...bezierAt(geo.points, i / 16))
  for (const l of labels) {
    grow(l.x, l.y)
    grow(l.x + l.w, l.y + l.h)
  }
  if (minX === Infinity) minX = minY = maxX = maxY = 0
  const pad = 40
  const ox = pad - minX
  const oy = pad - minY
  const width = Math.ceil(maxX - minX + pad * 2)
  const height = Math.ceil(maxY - minY + pad * 2)
  const X = (x: number) => x + ox
  const Y = (y: number) => y + oy

  const out: string[] = []
  const text = (x: number, y: number, s: string, font: TextFont, fill: string, extra: Record<string, string | number> = {}) =>
    s
      ? el(
          'text',
          {
            x,
            y,
            'font-family': font.mono ? MONO : undefined,
            'font-size': font.size,
            'font-weight': font.weight === 400 ? undefined : font.weight,
            fill,
            ...extra,
          },
          xmlEscape(s),
        )
      : ''

  const badgeFont: TextFont = { size: 10, weight: 600, mono: true }
  const badgeRow = (list: string[], x: number, cy: number) => {
    let bx = x
    const parts: string[] = []
    for (const b of list) {
      const w = measure(b, badgeFont) + 12
      const dashed = b === 'read' || b === 'pull'
      parts.push(
        el('rect', { x: bx, y: cy - 8, width: w, height: 16, rx: 5, fill: 'none', stroke: pal.borderStrong, 'stroke-dasharray': dashed ? '3 2' : undefined }),
        text(bx + 6, cy + 3.5, b, badgeFont, pal.text2),
      )
      bx += w + 6
    }
    return parts.join('')
  }
  const badgeWidth = (list: string[]) => list.reduce((w, b) => w + measure(b, badgeFont) + 12 + 6, 0)

  // containers (parents before children), then edges, then cards, then edge labels — the canvas z-order
  const containerIds = new Set(view.nodes.filter((n) => n.isContainer).map((n) => n.id))
  for (const { node: v, children } of order) if (children.length) containerIds.add(v.id)

  out.push('<g id="containers">')
  for (const { node: v } of order) {
    if (!containerIds.has(v.id)) continue
    const n = v.node
    const r = abs.get(v.id)!
    const x = X(r.x)
    const y = Y(r.y)
    const isModule = n.kind === 'module'
    const parts = [
      el('rect', { x, y, width: r.width, height: r.height, rx: 14, fill: pal.containerBg, stroke: pal.borderStrong, 'stroke-dasharray': isModule ? '6 4' : undefined }),
      el('rect', { x: x + 14, y: y + 8, width: 24, height: 24, rx: 7, fill: pal.panel3, stroke: pal.borderStrong }),
      icon(icons.get(n.icon), x + 19, y + 13, 14, pal.text),
    ]
    const nameFont: TextFont = { size: 15, weight: 700 }
    const typeFont: TextFont = { size: 12.5, weight: 400 }
    const marks = badges(n)
    const room = r.width - 14 - 24 - 8 - 14 - (marks.length ? badgeWidth(marks) + 2 : 0)
    const title = fitText(n.name, room, nameFont, measure)
    const nameW = measure(title, nameFont)
    const typeText = fitText(moduleWord(n) ? `${moduleWord(n)} · ${shortSrc(n.source)}` : n.friendly, room - nameW - 8, typeFont, measure)
    const tx = x + 14 + 24 + 8
    parts.push(text(tx, y + 25.25, title, nameFont, pal.text))
    let after = tx + nameW + 8
    if (typeText) {
      parts.push(text(after, y + 24.4, typeText, typeFont, pal.text3))
      after += measure(typeText, typeFont) + 8
    }
    if (marks.length) parts.push(badgeRow(marks, after, y + 20))
    out.push(el('g', { id: ids.get(v.id) }, parts.join('')))
  }
  out.push('</g>')

  out.push('<g id="edges" fill="none">')
  for (const { e, geo } of edges) {
    const [p0, p1, p2, p3] = geo.points.map(([x, y]) => `${num(X(x))},${num(Y(y))}`)
    out.push(
      el('path', {
        d: `M${p0} C${p1} ${p2} ${p3}`,
        stroke: pal.edge,
        'stroke-width': e.style === 'glue' ? 2 : 1.6,
        'stroke-dasharray': e.style === 'explicit' ? '6 5' : e.style === 'glue' ? '2 5' : undefined,
        'stroke-linecap': e.style === 'glue' ? 'round' : undefined,
        'marker-end': 'url(#arrow)',
      }),
    )
  }
  out.push('</g>')

  out.push('<g id="nodes">')
  const leaves = order.filter((t) => !containerIds.has(t.node.id))
  for (const { node: v } of leaves) {
    const n = v.node
    const r = abs.get(v.id)!
    const x = X(r.x)
    const y = Y(r.y)
    const cy = y + r.height / 2
    const parts: string[] = []
    if (SMALL.has(n.kind)) {
      parts.push(
        el('rect', { x, y, width: r.width, height: r.height, rx: r.height / 2, fill: pal.card, stroke: pal.border }),
        el('circle', { cx: x + 6 + 15, cy, r: 15, fill: pal.panel2, stroke: pal.border }),
        icon(icons.get(n.icon), x + 6 + 8, cy - 7, 14, pal.text2),
      )
      const tx = x + 44
      const room = r.width - 44 - 14
      const kindFont: TextFont = { size: 10, weight: 700 }
      const nameFont: TextFont = { size: 13.5, weight: 500, mono: true }
      parts.push(
        text(tx, cy - 6.3, fitText(pillLabel(n).toUpperCase(), room, { ...kindFont, size: 10.8 }, measure), kindFont, pal.text3, { 'letter-spacing': 0.8 }),
        text(tx, cy + 12, fitText(n.name, room, nameFont, measure), nameFont, pal.text),
      )
    } else {
      const dashed = n.kind === 'data' || n.kind === 'module'
      parts.push(
        el('rect', {
          x,
          y,
          width: r.width,
          height: r.height,
          rx: 12,
          fill: pal.card,
          stroke: n.kind === 'module' ? pal.borderStrong : pal.border,
          'stroke-dasharray': dashed ? '6 4' : undefined,
        }),
        el('rect', { x: x + 10, y: cy - 19, width: 38, height: 38, rx: 9, fill: pal.panel2, stroke: pal.border }),
        icon(icons.get(n.icon), x + 10 + 10, cy - 9, 18, pal.text),
      )
      const tx = x + 59
      const room = r.width - 59 - 12
      const nameFont: TextFont = { size: 15, weight: 600 }
      const typeFont: TextFont = { size: 12, weight: 400 }
      const marks = badges(n)
      const title = fitText(n.name, room - (marks.length ? badgeWidth(marks) : 0), nameFont, measure)
      parts.push(text(tx, cy - 3.5, title, nameFont, pal.text))
      if (marks.length) parts.push(badgeRow(marks, tx + measure(title, nameFont) + 6, cy - 8.5))
      parts.push(text(tx, cy + 15, fitText(cardType(n, mode), room, typeFont, measure), typeFont, pal.text3))
    }
    out.push(el('g', { id: ids.get(v.id) }, parts.join('')))
  }
  out.push('</g>')

  if (labels.length) {
    out.push('<g id="edge-labels">')
    for (const l of labels) {
      const font = labelFont(l.glue)
      out.push(
        el('rect', { x: X(l.x), y: Y(l.y), width: l.w, height: l.h, rx: 6, fill: pal.panel, stroke: pal.border }),
        text(X(l.x) + 7, Y(l.y) + l.h / 2 + 3.5, l.text, font, pal.text3, l.glue ? { 'font-style': 'italic' } : {}),
      )
    }
    out.push('</g>')
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${xmlEscape(SANS)}">`,
    el('title', {}, xmlEscape(name)),
    '<defs>' +
      el(
        'marker',
        { id: 'arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 11, markerHeight: 11, markerUnits: 'userSpaceOnUse', orient: 'auto' },
        el('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: pal.edge }),
      ) +
      '</defs>',
    el('rect', { width, height, fill: pal.bg }),
    ...out,
    '</svg>',
    '',
  ].join('\n')
}
