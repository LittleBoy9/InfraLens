/**
 * Export actions for the viewer's Export menu. Everything happens in the page:
 * PNG is rendered from the canvas DOM; SVG (vector), Mermaid and draw.io are
 * generated from the view graph and the laid-out positions, and the result is
 * downloaded or put on the clipboard.
 */
import { toBlob, toPng } from 'html-to-image'
import type { ViewGraph, ViewMode } from '../../core/model/view'
import { toMermaid } from '../../core/export/mermaid'
import { toDrawio } from '../../core/export/drawio'
import { LIGHT_PALETTE, MONO, SANS, toVectorSvg, type IconShape, type MeasureText, type SvgPalette } from '../../core/export/svg'
import type { DiagramHandle } from './diagram/Diagram'

export type ExportAction = 'png' | 'svg' | 'copy-png' | 'mermaid' | 'copy-mermaid' | 'drawio'

export interface ExportContext {
  diagram: DiagramHandle
  view: ViewGraph
  mode: ViewMode
  /** project name, used for file names */
  name: string
}

/** `<project>-<mode>.<ext>` with anything odd in the project name replaced */
export const exportFileName = (name: string, mode: ViewMode, ext: string) => `${name.replace(/[^\w.-]+/g, '_') || 'diagram'}-${mode}.${ext}`

/** Whether the browser can put an image on the clipboard (not Firefox < 127, not insecure origins). */
export const canCopyImage = () => typeof ClipboardItem !== 'undefined' && typeof navigator !== 'undefined' && !!navigator.clipboard?.write

function download(href: string, fileName: string) {
  const a = document.createElement('a')
  a.href = href
  a.download = fileName
  a.click()
}

function downloadText(text: string, fileName: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }))
  download(url, fileName)
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}

const PALETTE_TOKENS: Record<keyof SvgPalette, string> = {
  bg: '--bg',
  card: '--card',
  containerBg: '--container-bg',
  border: '--border',
  borderStrong: '--border-strong',
  text: '--text',
  text2: '--text-2',
  text3: '--text-3',
  panel: '--panel',
  panel2: '--panel-2',
  panel3: '--panel-3',
  edge: '--edge',
}

const hex = (n: number) => n.toString(16).padStart(2, '0')

/**
 * The current theme's tokens as plain `#rrggbb` (translucent ones composited over `--bg`),
 * so the SVG matches the screen and still opens in editors without CSS colour support.
 */
export function themePalette(): SvgPalette {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return LIGHT_PALETTE
  // a probe element resolves var() / color-mix() into a computed colour the canvas understands
  const probe = document.createElement('span')
  probe.style.display = 'none'
  document.body.append(probe)
  const root = getComputedStyle(document.documentElement)
  const resolve = (token: string, under: string) => {
    probe.style.color = ''
    probe.style.color = root.getPropertyValue(token).trim()
    ctx.clearRect(0, 0, 1, 1)
    ctx.fillStyle = under
    ctx.fillRect(0, 0, 1, 1)
    ctx.fillStyle = getComputedStyle(probe).color
    ctx.fillRect(0, 0, 1, 1)
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
    return `#${hex(r)}${hex(g)}${hex(b)}`
  }
  try {
    const bg = resolve('--bg', '#ffffff')
    return Object.fromEntries(Object.entries(PALETTE_TOKENS).map(([k, token]) => [k, resolve(token, bg)])) as unknown as SvgPalette
  } finally {
    probe.remove()
  }
}

/** Text widths from the page's own fonts (Geist), so labels are cut like the cards on screen. */
function canvasMeasure(): MeasureText | undefined {
  const ctx = document.createElement('canvas').getContext('2d')
  if (!ctx) return undefined
  return (text, { size, weight, mono }) => {
    ctx.font = `${weight} ${size}px ${mono ? MONO : SANS}`
    return ctx.measureText(text).width
  }
}

/** A rendered lucide icon <svg> → its shapes (`[tag, attributes]`), for the vector SVG writer. */
export const readIconShapes = (svg: SVGSVGElement): IconShape[] =>
  Array.from(svg.children, (c) => [c.tagName.toLowerCase(), Object.fromEntries(Array.from(c.attributes, (a) => [a.name, a.value]))])

/** Run one export; resolves to a short confirmation for the UI, rejects with a user-facing message. */
export async function runExport(action: ExportAction, { diagram, view, mode, name }: ExportContext): Promise<string> {
  const file = (ext: string) => exportFileName(name, mode, ext)
  switch (action) {
    case 'png': {
      let url: string
      try {
        url = await diagram.capture(toPng)
      } catch (err) {
        console.error('PNG export failed', err)
        throw new Error('Sorry, the PNG export failed. Try a smaller view (Easy mode) or another browser.')
      }
      download(url, file('png'))
      return `Saved ${file('png')}`
    }
    case 'svg': {
      let svg: string
      try {
        const { direction, positions } = diagram.layout()
        const icons = await diagram.icons(readIconShapes)
        svg = toVectorSvg(view, { mode, direction, name, positions, icons, palette: themePalette(), measure: canvasMeasure() })
      } catch (err) {
        console.error('SVG export failed', err)
        throw new Error('Sorry, the SVG export failed. Try another browser or the draw.io export.')
      }
      downloadText(svg, file('svg'), 'image/svg+xml')
      return `Saved ${file('svg')}`
    }
    case 'copy-png': {
      // hand ClipboardItem a promise so the write starts inside the click (Safari needs that)
      const blob = diagram.capture(toBlob).then((b) => {
        if (!b) throw new Error('empty image')
        return b
      })
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
      } catch (err) {
        console.error('Copy PNG failed', err)
        throw new Error('Couldn’t copy the image. The browser blocked clipboard access; try Export PNG instead.')
      }
      return 'PNG copied to clipboard'
    }
    case 'mermaid':
    case 'copy-mermaid': {
      const text = toMermaid(view, { mode, direction: diagram.layout().direction })
      if (action === 'mermaid') {
        downloadText(text, file('mmd'), 'text/plain;charset=utf-8')
        return `Saved ${file('mmd')}`
      }
      try {
        await navigator.clipboard.writeText(text)
      } catch (err) {
        console.error('Copy Mermaid failed', err)
        throw new Error('Couldn’t copy to the clipboard. Use “Mermaid (.mmd)” to download it instead.')
      }
      return 'Mermaid copied to clipboard'
    }
    case 'drawio': {
      const { positions } = diagram.layout()
      downloadText(toDrawio(view, { mode, name, positions }), file('drawio'), 'application/vnd.jgraph.mxfile')
      return `Saved ${file('drawio')}`
    }
  }
}
