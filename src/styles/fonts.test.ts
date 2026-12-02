import { describe, expect, it } from 'vitest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const SRC = join(import.meta.dirname, '..')
const require = createRequire(import.meta.url)

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? cssFiles(join(dir, e.name)) : e.name.endsWith('.css') ? [join(dir, e.name)] : [],
  )
}

// "Nothing leaves the browser": stylesheets must not pull fonts, images or CSS from another origin.
describe('stylesheets stay first-party', () => {
  it('no stylesheet references a remote URL', () => {
    const remote = cssFiles(SRC).flatMap((f) =>
      [...readFileSync(f, 'utf8').matchAll(/(?:url\(\s*['"]?|@import\s+['"])((?:https?:)?\/\/[^'")\s]+)/g)].map((m) => `${f}: ${m[1]}`),
    )
    expect(remote).toEqual([])
  })

  it('fonts.css self-hosts Geist and Geist Mono under their usual family names', () => {
    const css = readFileSync(join(SRC, 'styles/fonts.css'), 'utf8')
    const families = new Set([...css.matchAll(/font-family:\s*'([^']+)'/g)].map((m) => m[1]))
    expect(families).toEqual(new Set(['Geist', 'Geist Mono']))
    expect(css).toMatch(/font-display:\s*swap/)
    const files = [...css.matchAll(/url\('([^']+\.woff2)'\)/g)].map((m) => m[1])
    expect(files.length).toBeGreaterThan(0)
    for (const f of files) expect(existsSync(require.resolve(f)), f).toBe(true)
  })
})
