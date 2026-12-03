import { describe, expect, it } from 'vitest'
import { exportFileName } from './exportDiagram'

describe('exportFileName', () => {
  it('is <project>-<mode>.<ext> with unsafe characters replaced', () => {
    expect(exportFileName('AWS three-tier', 'easy', 'drawio')).toBe('AWS_three-tier-easy.drawio')
    expect(exportFileName('a/b:c', 'detailed', 'mmd')).toBe('a_b_c-detailed.mmd')
    expect(exportFileName('', 'easy', 'svg')).toBe('diagram-easy.svg')
  })
})
