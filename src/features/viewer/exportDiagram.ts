/**
 * Export actions for the viewer's Export menu. Everything happens in the page:
 * images are rendered from the canvas DOM, Mermaid / draw.io are generated from
 * the view graph, and the result is downloaded or put on the clipboard.
 */
import { getFontEmbedCSS, toBlob, toPng, toSvg } from 'html-to-image'
import type { ViewGraph, ViewMode } from '../../core/model/view'
import { toMermaid } from '../../core/export/mermaid'
import { toDrawio } from '../../core/export/drawio'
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

/**
 * Keep only the @font-face rules whose `unicode-range` covers a character in `text`
 * (rules without a range are kept). Google Fonts ships every weight × script subset,
 * and embedding all of them made SVG exports megabytes larger for no visible change.
 */
export function pruneFontFaces(css: string, text: string): string {
  const cps = new Set<number>()
  for (const ch of text) cps.add(ch.codePointAt(0)!)
  const covered = (range: string) =>
    range.split(',').some((part) => {
      const m = part.trim().match(/^U\+([0-9A-F?]+)(?:-([0-9A-F]+))?$/i)
      if (!m) return true // unknown syntax: keep the face
      const lo = parseInt(m[1].replace(/\?/g, '0'), 16)
      const hi = m[2] ? parseInt(m[2], 16) : parseInt(m[1].replace(/\?/g, 'F'), 16)
      for (const cp of cps) if (cp >= lo && cp <= hi) return true
      return false
    })
  return css.replace(/@font-face\s*\{[^}]*\}/g, (rule) => {
    const range = rule.match(/unicode-range:\s*([^;}]+)/i)
    return !range || covered(range[1]) ? rule : ''
  })
}

const svgWithUsedFonts: typeof toSvg = async (el, options) =>
  toSvg(el, { ...options, fontEmbedCSS: pruneFontFaces(await getFontEmbedCSS(el, options), el.textContent ?? '') })

/** Run one export; resolves to a short confirmation for the UI, rejects with a user-facing message. */
export async function runExport(action: ExportAction, { diagram, view, mode, name }: ExportContext): Promise<string> {
  const file = (ext: string) => exportFileName(name, mode, ext)
  switch (action) {
    case 'png':
    case 'svg': {
      let url: string
      try {
        url = await diagram.capture(action === 'png' ? toPng : svgWithUsedFonts)
      } catch (err) {
        console.error(`${action.toUpperCase()} export failed`, err)
        throw new Error(`Sorry, the ${action.toUpperCase()} export failed. Try a smaller view (Easy mode) or another browser.`)
      }
      download(url, file(action))
      return `Saved ${file(action)}`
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
