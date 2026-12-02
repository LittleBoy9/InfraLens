import { describe, expect, it, vi } from 'vitest'
import { buildProject } from './build'

// simulate an adapter bug on hostile input
vi.mock('../adapters/compose', () => ({
  composeAdapter: () => {
    throw new Error('boom')
  },
}))

describe('buildProject isolates adapter failures', () => {
  it('turns an adapter exception into errors and keeps the other formats', () => {
    const p = buildProject([
      { path: 'main.tf', content: 'resource "aws_vpc" "v" {}\n' },
      { path: 'compose.yaml', content: 'services:\n  a:\n    image: nginx\n' },
    ])
    expect(p.nodes.has('aws_vpc.v')).toBe(true)
    expect(p.formats).toEqual(['terraform'])
    expect(p.errors).toEqual([{ file: 'compose.yaml', line: 1, message: 'Could not read this Docker Compose file: boom' }])
  })
})
