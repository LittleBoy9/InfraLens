# InfraLens

Browser-only tool that turns infrastructure code into an interactive, animated
architecture diagram. Three modes:

- **Viewer** — upload Terraform/OpenTofu (HCL or a `show -json` plan/state),
  Docker Compose, Dockerfiles, Kubernetes manifests, CloudFormation/SAM templates or
  GitHub Actions workflows (files, folder or .zip). See an Easy (architecture) or
  Detailed (full graph) diagram, click anything for a plain-English explanation, and
  replay `tofu apply` / `docker compose up` / `docker build` / `kubectl apply` /
  `aws cloudformation deploy` / a workflow run step by step.
- **Builder** — drag-and-drop a Docker Compose stack; it generates a validated
  `compose.yaml`, `.env`, NGINX config and starter Dockerfiles, and runs a
  *simulated* load/throughput test (queueing model) to find bottlenecks. A second
  target, **Terraform (AWS)**, generates a secure multi-file Terraform project from
  AWS components (no load test there).
- **Landing** — the marketing/start page with an animated hero demo.

**Nothing leaves the browser; there is no backend.** That is the product pitch —
treat it as a constraint. No network calls with user data, no analytics on code,
and no third-party requests at all (fonts are self-hosted; `src/styles/fonts.test.ts`
fails if a stylesheet references a remote URL).

The one exception is opt-in and still not a backend: the **local load-test helper**
(`helper/`, a dependency-free Node script the *user* runs on their own machine).
The builder talks to it on `http://127.0.0.1:<port>` only after the user clicks
Connect / Run real test / Cancel, with a pairing token kept in memory only. Never
contact it implicitly (on load, on mode switch, on a timer), never send anything
anywhere else, and never persist the token.

## Where the detail lives

Nested `CLAUDE.md` files load when you work in that directory:

| File | Covers |
|---|---|
| `src/core/CLAUDE.md` | the format engine: graph model, adapters (Terraform / Compose / Dockerfile / Kubernetes), how to add a format, catalog, views, ELK layout |
| `src/features/builder/CLAUDE.md` | builder design model, file generation, validation rules, load model maths, canvas performance rules, recipes |
| `README.md` | human-facing overview and feature list |

## Commands

```bash
npm run dev         # http://localhost:5173
npm test            # Vitest unit tests (colocated *.test.ts)
npm run check       # tsc + oxlint + tests + production build — run before calling work done
npm run build       # static build to dist/
npm run preview     # serve dist/
npm run helper      # optional local load-test helper (node helper/infralens-helper.mjs --help)
```

Verification = `npm run check` **and** a look in the browser. Open the five
examples on the landing page (Compose app, AWS, Azure, GCP, Kubernetes) and the builder's
"Web app starter"; the console must stay clean.

## Stack

React 19 · TypeScript 7 (tsgo) · Vite 8 · `@xyflow/react` **13** · elkjs ·
`yaml` · lucide-react **1.x** · JSZip · html-to-image · Vitest 5 · oxlint.
No Tailwind, no CSS-in-JS: plain CSS files with design tokens.

## Layout

```
src/
  main.tsx, App.tsx        screen switch: landing | viewer (Workspace) | builder (viewer + builder are React.lazy)
  screens.ts               the lazy import()s for viewer/builder + preloadScreen()
  core/                    pure TS, NO React — parser, adapters, graph model, layout, export, checks/ (security hints),
                           render/ (Helm + Kustomize → manifests before the adapters) (see src/core/CLAUDE.md)
  features/
    landing/               Landing.tsx, HeroDemo.tsx (animated code→diagram demo), landing.css
    viewer/                Workspace (top bar + state), Sidebar, DetailsPanel, SimBar, ExportMenu + exportDiagram.ts, diagram/ (React Flow canvas),
                           diff/ (compare mode: useCompare, CompareDialog, DiffBar, DiffSidebar, DiffDetails)
    builder/               Builder, targets (Compose | AWS), templates, design/generate, validate, loadModel, charts, aws/ (see its CLAUDE.md)
  components/              shared UI only: Logo, Icon (lucide map), CodeView (HCL/YAML/Dockerfile highlight), EdgeMarkers,
                           ScreenLoader (lazy-screen progress bar, fallback, chunk-load error boundary)
  lib/files.ts             reading uploads (FileList, drag-drop folders, .zip), skip rules
  lib/share.ts             share links: project/design ⇄ URL fragment (#v1:p=… / #v1:b=…)
  samples/                 example projects used by the landing page AND the tests
  styles/base.css          design tokens (dark + light), fonts, buttons/inputs, React Flow theming
  styles/fonts.css         self-hosted Geist / Geist Mono @font-face (woff2 from @fontsource-variable/*)
  styles/app.css           workspace, sidebar, details, diagram nodes/edges, simulation styles
public/                    favicon.svg (adapts to light/dark tabs), og-image.png, app icons, site.webmanifest
helper/                    OPTIONAL local load-test helper (plain Node ≥ 20 ESM, no deps, not bundled):
  infralens-helper.mjs     CLI + HTTP server (127.0.0.1 only): /health, POST /runs, GET /runs/:id/events (SSE), DELETE /runs/:id
  lib/security.mjs         Host / Origin / token gate (pure)      lib/files.mjs    path + size validation, placeholder app sources
  lib/plan.mjs             plan validation + k6 script            lib/metrics.mjs  k6 JSON lines / docker stats → per-second points
  lib/compose.mjs          refuses unsafe resolved compose configs, port-reset override    lib/runner.mjs  one run: build/up/k6/stats/teardown, --dry-run
```

The helper is linted (`oxlint src helper`) and tested by Vitest (`helper/**/*.test.mjs`,
`helper.test.mjs` drives the HTTP API in `--dry-run`), but it is not type-checked or
bundled. Its security rules are in README "Real load tests"; keep them when changing it.

Dependency direction is one-way: `core` ← `components`/`lib` ← `features` ← `App`.
`core` never imports React or a feature; features never import each other
(shared pieces go to `components/`). Keep it that way.

## How the app fits together

1. **Upload** → `lib/files.ts` → `SourceFile[]` (`{ path, content }`).
2. **`buildProject(files)`** (`core/model/build.ts`) detects each file's format,
   runs the adapters, merges their `InfraNode`s, links formats (Compose
   `build:` → Dockerfile final image) and computes **waves** (build steps).
3. **`computeView(project, 'easy' | 'detailed')`** → visible nodes, containers, edges.
4. **`layoutBest(view, 'AUTO' | 'RIGHT' | 'DOWN')`** → ELK positions.
5. `features/viewer/diagram/Diagram.tsx` renders with React Flow; `Workspace`
   drives selection, search, simulation (`SimBar`) and `DetailsPanel`.
6. **`runChecks(project)`** (`core/checks`) → security findings, shown as node
   badges, the Overview "Issues" list and per-node cards (`viewer/Issues.tsx`).
7. **Code ↔ diagram**: `SourcePanel` (grid row under the canvas in `.ws-body`)
   shows a whole file. `core/model/sourceMap.ts` `buildLineMap` maps each line to
   the innermost node defined there (visible nodes win; `implicit` nodes such as
   Compose env vars / Dockerfile base images never own lines). Hover feeds the
   same `externalFocus` as sidebar hover; click goes through `pick`. While it is
   open, selecting a node elsewhere switches it to that node's file. Rows are
   virtualised at a fixed 20px height (`ROW_H` ↔ `.src-line`) and tokenised
   lazily, so keep per-row work cheap. Syntax highlighting lives in
   `components/highlight.ts` (shared with `CodeView`).

Edge direction everywhere: **source = dependency, target = dependent** (A → B
means B uses A, so A is created first and destroyed last).

**Compare mode** (viewer "Compare…"): the other version goes through the same
`buildProject`; `diffProjects(before, after)` (`core/model/diff.ts`) matches nodes
by id and `computeDiffView` draws the merged graph (removed nodes kept, edges
classified by comparing each version's view). `features/viewer/diff/useCompare`
holds the state; Workspace swaps in `DiffSidebar` / `DiffDetails` / `DiffBar` and
passes `diff` statuses through `DiagramCtx`. Simulation, the code panel and
security badges are off while comparing (they describe one version).

**Share links** (`lib/share.ts`, UI in `components/ShareButton.tsx`): JSON →
`CompressionStream('deflate-raw')` → base64url in the URL *fragment* (never sent
to a server). `v1:p=` = viewer project `{n, m, r?, f: [[path, content]]}`,
`v1:b=` = builder design (secrets stripped; `features/builder/shareDesign.ts`
rebuilds it field by field). `App.tsx` decodes on start and on `hashchange`, keeps
the hash for reloads and clears it on the way back to the landing page; bad links
show a toast on the landing page. Decoding is untrusted input: inflate capped at
8 MB, 1 MB per file, plain strings only. Bump the version if the payload changes.

The builder is separate: its `Design` → `generate()` → real files → can be
opened in the viewer ("Simulate up") through the same `buildProject` path.

## Deployment, SEO / AEO, license

- **Live site**: https://littleboy9.github.io/InfraLens/ — GitHub Pages, deployed by
  `.github/workflows/pages.yml` on every push to `main` (runs `npm run check` with
  `BASE_PATH=/InfraLens/`; `vite.config.ts` uses `base: process.env.BASE_PATH ?? '/'`, so
  dev stays at `/`). Never hard-code root paths (`/assets/…`); Vite rewrites `index.html`.
  Workflow actions are pinned to full commit SHAs.
- **SEO/AEO single source**: `src/lib/seo.ts` (`SITE`, `FEATURES`, `FORMATS`, `FAQ`). The
  `seoPlugin` in `vite.config.ts` injects `<head>` tags (title, description, canonical, Open
  Graph, Twitter, three JSON-LD blocks: WebSite, SoftwareApplication, FAQPage), puts a
  crawler-readable copy of the landing text inside `#root` (React replaces it on mount) and
  emits `robots.txt` (search + answer-engine crawlers allowed), `sitemap.xml` and `llms.txt`.
  The landing page renders the same `FAQ` visibly (Google requires FAQ structured data to be
  visible). Keep every claim true to the shipped app; update it when a format/feature lands.
- **Guide pages** (`src/lib/seoPages.ts`, `SEO_PAGES`): one static, crawler-friendly page per
  search intent (`terraform-diagram/`, `docker-compose-visualizer/`, `github-actions-visualizer/` …)
  emitted by the same plugin as `<slug>/index.html`, each with its own title/description,
  canonical, OG tags, JSON-LD (WebPage + BreadcrumbList + FAQPage), a screenshot from
  `docs/images/` (copied to `images/` at build), a code excerpt, FAQ and links to every other
  guide. `GUIDES` in `seo.ts` mirrors the slugs/names for the landing footer and home crawl links
  (a test keeps them equal). Also emitted: `404.html` (noindex) and `llms-full.txt`.
- **Deep links** (`src/samples/registry.ts`): `#example=<id>` opens a sample (aws, azure, gcp,
  docker, kubernetes, helm, kustomize, cloudformation, githubActions, tfplan; each a lazy chunk)
  and `#builder` / `#builder=aws` opens the builder on a target. `App.tsx` handles them before
  share links. Use them in guides, the README and posts.
  `public/og-image.png` (1200×630, the landing hero) and the icons are committed assets.
- **License**: GNU AGPL-3.0 (`LICENSE`, `"license": "AGPL-3.0-only"` in package.json).

## Design system (hard rule)

- **Monochrome UI**: black / grays / white (light theme mirrors it). Tokens in
  `styles/base.css`: `--bg --panel --panel-2/3 --border(-strong) --text --text-2/3
  --accent --accent-contrast --accent-soft`. Category colours `--c-*` are all
  neutral on purpose — icons carry the meaning.
- **Colour only for meaning**: `--ok --warn --danger` (sim done, overload,
  errors), code syntax highlighting, and load-test charts (`--series-1/2`,
  `--status-*` in `builder.css`, validated reference palette — don't invent new
  chart colours; status colours always come with a text label).
- No gradients/glows/purple accents — that was removed as "looks AI-generated".
  Primary button = solid `--accent` with `--accent-contrast` text.
- Fonts: Geist + Geist Mono, self-hosted variable woff2 from `@fontsource-variable/geist(-mono)`,
  declared in `styles/fonts.css` under the plain family names `'Geist'` / `'Geist Mono'`
  (imported by `base.css`). Never add a font CDN `@import` — it leaks visitors' IPs.
- Every theme-dependent colour must be a token; light mode via
  `:root[data-theme='light']`, toggled in `App.tsx` (`localStorage['infralens-theme']`).
- Respect `prefers-reduced-motion` for any new animation.

## Library gotchas (learned the hard way)

**@xyflow/react v13** (newer than most examples online):
- No `applyNodeChanges`: `onNodesChange` receives a `NodeChangeset` — use
  `changes.applyTo(nodes)`; it is iterable (`for (const c of changes)`), position
  changes carry `dragging`.
- No `colorMode` prop — use `forceColorMode={theme}`.
- Keep the React Flow attribution visible (MIT, they ask non-Pro users to); it sits
  `top-right` at low opacity.
- `fitView()` right after setting nodes fits unmeasured nodes. The viewer fits
  from ELK's known bounds with `getViewportForBounds` + `setViewport` instead.
- SVG presentation attributes can't take `var(--x)`; use `style={{ fill: ... }}`.
  Arrow markers are shared `<marker>`s in `components/EdgeMarkers.tsx` with
  `markerUnits="userSpaceOnUse"` (otherwise they scale with stroke width).
- Edge/node z-index uses the default `zIndexMode` (auto); container nodes get
  negative zIndex so edges draw above them.

**lucide-react 1.x**: icons are mapped by name in `components/Icon.tsx` — add new
names to `MAP`. Brand icons (GitHub etc.) don't exist.

**TypeScript 7 config**: `erasableSyntaxOnly` (no enums, no parameter
properties, no namespaces) and `verbatimModuleSyntax` (use `import type`).

**oxlint**: any function named `use…` is treated as a React hook — don't name
plain helpers `useX`.

**ELK**: hierarchical layout needs `elk.hierarchyHandling: INCLUDE_CHILDREN`
and each edge placed in its lowest common ancestor container (done in
`layout.ts`); `MULTI_EDGE` wrapping was tried and made diagrams worse.

## Performance rules

- Viewer: `Diagram` keeps nodes in `useNodesState`; layout runs only when the
  view or direction changes. ELK runs in Web Workers (`viewer/diagram/layoutWorker.ts`:
  elkjs's `elk-worker.min.js` via `?url`, one worker per direction for AUTO, a new
  run terminates busy stale workers, falls back to in-thread ELK if a worker fails).
- Builder canvas: see `src/features/builder/CLAUDE.md` — positions live in the
  memoised `Canvas`, are committed on drag stop, and generation/validation are
  keyed on content (not positions). Breaking this made dragging visibly jerky.
- Landing `HeroDemo` pauses its RAF loop when off-screen.
- Code splitting: the landing chunk must not pull in React Flow, ELK, html-to-image or
  JSZip. `Workspace` and `Builder` are `React.lazy` (via `src/screens.ts`); never import
  them (or `core/model/layout.ts`, `@xyflow/react`) statically from `App.tsx`, `Landing`
  or anything they import. JSZip is `await import('jszip')` in `lib/files.ts` and
  `builder/download.ts`. Screen switches in `App.tsx` run in `startTransition`, so the
  old screen stays up with a top progress bar while a chunk loads. Elements with
  `data-preload="viewer|builder"` on the landing page warm the chunk on hover/focus/drag.
  The in-thread ELK has its own `elk` chunk (`vite.config.ts`), fetched only if the
  layout worker fails; its group test ends in `\.js$` so the `?url` import stays out. Don't add a manual group for a
  React-dependent package such as `@xyflow` — it absorbs React into the landing imports.

## Testing notes

- Unit tests are colocated (`*.test.ts`), run with `npm test`. Sample projects
  in `src/samples/` double as fixtures; their expected counts/waves are asserted
  in `core/model/build.test.ts` — update both together.
- Load-model expectations (starter design saturates at exactly 1600 req/s,
  bottleneck `api`) are pinned in `features/builder/builder.test.ts`.
- Browser automation: synthetic mouse events must target an element (dispatch
  `mouseup` on the node, not `window`), otherwise React Flow's drag-end throws.
  The devtools "drag" helper uses HTML5 DnD, which React Flow ignores.

## Known limitations / roadmap

- Terraform expressions are evaluated best-effort (`src/core/hcl/`, see `src/core/CLAUDE.md`):
  known `count` / `for_each` expand into instances; values only known after apply stay
  unknown ("×N"). `.tf.json` unsupported.
- CloudFormation: intrinsic functions aren't evaluated (`Fn::If` links both
  branches), `Fn::ForEach` isn't expanded, remote nested-stack templates aren't
  fetched. Remote Compose includes (git / OCI / URL) are never fetched:
  the user adds the file and it maps to the include (`core/adapters/composeRemote.ts`). Helm charts and
  Kustomize are rendered in the browser (`core/render/`), best effort.
- The builder's load test is a model; *real* numbers need the optional local helper
  (Docker + k6). Its placeholder servers stand in for app code the builder doesn't
  have, so it measures proxy / network / container limits, not the user's app.
- ELK is ~1.5 MB minified (the worker script, loaded with the viewer); very large
  Detailed graphs still take seconds to lay out, just off the main thread.
- Builder targets: Docker Compose and Terraform for AWS. In the browser, Terraform output is checked by
  our own reader and checks (no CLI there); the AWS starter and an every-component design passed a real
  `terraform init && terraform validate` (hashicorp/terraform:1.13 in Docker). Other clouds are possible next steps.
