import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { GUIDES, SITE } from './seo'
import { EXAMPLES } from '../samples/registry'
import { exampleHref, llmsFullTxt, notFoundHtml, pageHtml, pageJsonLd, pageUrl, SEO_PAGES } from './seoPages'

describe('search-intent guide pages', () => {
  it('GUIDES (used by the landing page) lists exactly the pages that exist', () => {
    expect(GUIDES.map((g) => g.slug)).toEqual(SEO_PAGES.map((p) => p.slug))
    expect(GUIDES.map((g) => g.name)).toEqual(SEO_PAGES.map((p) => p.h1))
  })

  it('each page has a unique, search-sized title and description', () => {
    const titles = new Set(SEO_PAGES.map((p) => p.title))
    const descriptions = new Set(SEO_PAGES.map((p) => p.description))
    expect(titles.size).toBe(SEO_PAGES.length)
    expect(descriptions.size).toBe(SEO_PAGES.length)
    for (const p of SEO_PAGES) {
      expect(p.title.length, p.slug).toBeLessThanOrEqual(65)
      expect(p.description.length, p.slug).toBeLessThanOrEqual(160)
      expect(p.slug).toMatch(/^[a-z0-9-]+$/)
      expect(p.faq.length).toBeGreaterThanOrEqual(2)
    }
  })

  it('screenshots exist and examples deep-link to something real', () => {
    for (const p of SEO_PAGES) {
      expect(existsSync(new URL(`../../docs/images/${p.image}.png`, import.meta.url)), p.image).toBe(true)
      if (p.example.kind === 'project') expect(Object.hasOwn(EXAMPLES, p.example.sample), p.example.sample).toBe(true)
      expect(exampleHref(p).startsWith(`${SITE.url}#`)).toBe(true)
    }
  })

  it('HTML: canonical, structured data, escaped text, links to every other guide', () => {
    for (const p of SEO_PAGES) {
      const html = pageHtml(p)
      expect(html).toContain(`<link rel="canonical" href="${pageUrl(p)}" />`)
      expect(html.match(/application\/ld\+json/g)).toHaveLength(3)
      expect(html).toContain(`<h1>`)
      for (const o of SEO_PAGES) if (o !== p) expect(html).toContain(`href="../${o.slug}/"`)
      // the code sample is escaped, never live markup
      expect(html).not.toMatch(/<code[^>]*>[^<]*<(?!\/code)/)
      const faq = pageJsonLd(p)[2] as { mainEntity: unknown[] }
      expect(faq.mainEntity).toHaveLength(p.faq.length)
    }
  })

  it('404 is not indexed and llms-full.txt covers every page', () => {
    expect(notFoundHtml()).toContain('<meta name="robots" content="noindex" />')
    const full = llmsFullTxt()
    for (const p of SEO_PAGES) expect(full).toContain(`## ${p.h1}`)
  })
})
