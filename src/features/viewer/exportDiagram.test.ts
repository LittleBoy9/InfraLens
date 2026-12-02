import { describe, expect, it } from 'vitest'
import { exportFileName, pruneFontFaces } from './exportDiagram'

describe('exportFileName', () => {
  it('is <project>-<mode>.<ext> with unsafe characters replaced', () => {
    expect(exportFileName('AWS three-tier', 'easy', 'drawio')).toBe('AWS_three-tier-easy.drawio')
    expect(exportFileName('a/b:c', 'detailed', 'mmd')).toBe('a_b_c-detailed.mmd')
    expect(exportFileName('', 'easy', 'svg')).toBe('diagram-easy.svg')
  })
})

describe('pruneFontFaces', () => {
  const face = (name: string, range?: string) => `@font-face { font-family: ${name}; src: url(x);${range ? ` unicode-range: ${range};` : ''} }`
  const css = [face('latin', 'U+0000-00FF, U+0131'), face('cyrillic', 'U+0400-045F, U+0490-0491'), face('wild', 'U+4??'), face('plain')].join('\n')

  it('keeps faces covering used characters and those without a range', () => {
    const out = pruneFontFaces(css, 'web api')
    expect(out).toContain('latin')
    expect(out).not.toContain('cyrillic')
    expect(out).not.toContain('wild')
    expect(out).toContain('plain')
  })

  it('handles ranges, single code points and wildcards', () => {
    expect(pruneFontFaces(css, 'ı')).toContain('latin') // U+0131
    expect(pruneFontFaces(css, 'Ґ')).toContain('cyrillic') // U+0490
    expect(pruneFontFaces(css, 'Ҡ')).toContain('wild') // U+4?? = U+0400-04FF
  })
})
