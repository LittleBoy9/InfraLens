import { describe, expect, it } from 'vitest'
import { EXAMPLES, parseDeepLink } from './registry'

describe('deep links', () => {
  it('parses #example= and #builder links, rejects unknown ids', () => {
    expect(parseDeepLink('#example=aws')).toEqual({ example: 'aws' })
    expect(parseDeepLink('#example=githubActions')).toEqual({ example: 'githubActions' })
    expect(parseDeepLink('#example=constructor')).toBeNull()
    expect(parseDeepLink('#example=nope')).toBeNull()
    expect(parseDeepLink('#builder')).toEqual({ builder: 'compose' })
    expect(parseDeepLink('#builder=aws')).toEqual({ builder: 'aws' })
    expect(parseDeepLink('#v1:p=abc')).toBeNull()
    expect(parseDeepLink('')).toBeNull()
  })
  it('every example loads', async () => {
    for (const [id, ex] of Object.entries(EXAMPLES)) expect((await ex.load()).length, id).toBeGreaterThan(0)
  })
})
