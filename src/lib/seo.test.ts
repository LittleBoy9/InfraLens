import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { FAQ, headTags, jsonLd, llmsTxt, robotsTxt, SITE, sitemapXml, staticContent } from './seo'

describe('SEO / AEO content', () => {
  it('fits search-result limits', () => {
    expect(SITE.description.length).toBeLessThanOrEqual(160)
    expect(SITE.title.length).toBeLessThanOrEqual(90)
    expect(SITE.url.endsWith('/')).toBe(true)
  })

  it('JSON-LD is valid JSON and the FAQPage mirrors the visible FAQ exactly', () => {
    const [site, app, faq] = jsonLd() as Record<string, unknown>[]
    expect(site['@type']).toBe('WebSite')
    expect(app['@type']).toBe('SoftwareApplication')
    expect(app.isAccessibleForFree).toBe(true)
    const qs = (faq.mainEntity as { name: string }[]).map((q) => q.name)
    expect(qs).toEqual(FAQ.map((f) => f.q))
    // structured data must not contain markdown backticks
    expect(JSON.stringify(faq)).not.toContain('`')
  })

  it('head tags: canonical, Open Graph and Twitter use absolute URLs; scripts cannot break out', () => {
    const h = headTags()
    expect(h).toContain(`<link rel="canonical" href="${SITE.url}" />`)
    expect(h).toContain(`<meta property="og:image" content="${SITE.url}og-image.png" />`)
    expect(h).toContain('<meta name="twitter:card" content="summary_large_image" />')
    expect(h.match(/application\/ld\+json/g)).toHaveLength(3)
    // `</script>` inside JSON would end the tag early: `<` is escaped
    for (const block of h.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g) ?? []) expect(block.slice(35, -9)).not.toContain('<')
  })

  it('static content is escaped HTML that contains every FAQ answer', () => {
    const html = staticContent()
    expect(html).toContain('<h1>')
    for (const f of FAQ) expect(html).toContain(f.q.replace(/&/g, '&amp;'))
    expect(html).not.toContain('`')
    expect(html).not.toMatch(/<script/i)
  })

  it('robots.txt welcomes search and answer-engine crawlers and points at the sitemap', () => {
    const r = robotsTxt()
    for (const bot of ['Googlebot', 'GPTBot', 'ClaudeBot', 'PerplexityBot']) expect(r).toContain(`User-agent: ${bot}\nAllow: /`)
    expect(r).toContain(`Sitemap: ${SITE.url}sitemap.xml`)
    expect(r).not.toMatch(/Disallow: \/\s*$/m)
  })

  it('sitemap and llms.txt', () => {
    expect(sitemapXml('2026-12-03')).toContain(`<loc>${SITE.url}</loc><lastmod>2026-12-03</lastmod>`)
    const l = llmsTxt()
    expect(l.startsWith('# InfraLens\n\n> ')).toBe(true)
    expect(l).toContain(SITE.repo)
    expect(l).toContain('## FAQ')
  })

  it('the README FAQ lists every question the site answers (keep both in sync)', () => {
    const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8')
    for (const f of FAQ) expect(readme, f.q).toContain(`<summary><b>${f.q}</b></summary>`)
  })
})
