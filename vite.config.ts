/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'
import { readFileSync } from 'node:fs'
import { configDefaults } from 'vitest/config'
import { headTags, llmsTxt, robotsTxt, sitemapXml, staticContent } from './src/lib/seo.ts'
import { llmsFullTxt, notFoundHtml, pageHtml, SEO_PAGES } from './src/lib/seoPages.ts'

/**
 * SEO / AEO from src/lib/seo.ts + seoPages.ts: <head> tags + JSON-LD, crawler-readable landing
 * text inside #root (React replaces it on mount), the static search-intent guide pages
 * (<slug>/index.html) with their screenshots, a 404, and robots.txt / sitemap.xml / llms.txt /
 * llms-full.txt in the build.
 */
function seoPlugin(): Plugin {
  return {
    name: 'infralens-seo',
    transformIndexHtml(html) {
      return html.replace('<!-- seo:head -->', headTags().trimStart()).replace('<div id="root"></div>', `<div id="root">${staticContent()}</div>`)
    },
    generateBundle() {
      const lastmod = new Date().toISOString().slice(0, 10)
      this.emitFile({ type: 'asset', fileName: 'robots.txt', source: robotsTxt() })
      this.emitFile({ type: 'asset', fileName: 'sitemap.xml', source: sitemapXml(lastmod) })
      this.emitFile({ type: 'asset', fileName: 'llms.txt', source: llmsTxt() })
      this.emitFile({ type: 'asset', fileName: 'llms-full.txt', source: llmsFullTxt() })
      this.emitFile({ type: 'asset', fileName: '404.html', source: notFoundHtml() })
      for (const p of SEO_PAGES) this.emitFile({ type: 'asset', fileName: `${p.slug}/index.html`, source: pageHtml(p) })
      // the screenshots the guide pages show (also used by the README), emitted once each
      for (const img of new Set(SEO_PAGES.map((p) => p.image))) {
        this.emitFile({ type: 'asset', fileName: `images/${img}.png`, source: readFileSync(new URL(`./docs/images/${img}.png`, import.meta.url)) })
      }
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  // GitHub Pages serves the site under /InfraLens/ (the Pages workflow sets BASE_PATH); dev stays at /
  base: process.env.BASE_PATH ?? '/',
  plugins: [react(), seoPlugin()],
  build: {
    rolldownOptions: {
      output: {
        // The viewer and builder are lazy (src/screens.ts). Layout runs in a Web Worker
        // (elk-worker.min.js, emitted as-is via `?url`); the in-thread ELK is a dynamic import
        // only used as a fallback, in a stable chunk of its own. The `$` keeps the `?url` module
        // (just the worker's URL) out of that chunk, or the viewer would import it statically.
        // (Don't add groups for packages React-dependent code shares, e.g. @xyflow: the group then
        // absorbs React and drags itself into the landing chunk's imports.)
        codeSplitting: {
          groups: [{ name: 'elk', test: /[\\/]node_modules[\\/]elkjs[\\/].*\.js$/ }],
        },
      },
    },
    // ELK alone is ~1.4 MB minified and can't be split further; the viewer only loads it if the worker fails.
    chunkSizeWarningLimit: 1500,
  },
  test: {
    // local agent worktrees hold full copies of the repo; don't run their tests
    exclude: [...configDefaults.exclude, '.claude/**'],
  },
})
