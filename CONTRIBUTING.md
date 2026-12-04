# Contributing to InfraLens

Thanks for helping! InfraLens turns infrastructure-as-code into interactive architecture diagrams, entirely in the browser. Bug reports, new formats, security rules, builder components, docs and examples are all welcome.

## Ground rules

- **Nothing leaves the browser.** No backend, no analytics, no third-party requests (not even fonts or CDNs). This is the product's promise; pull requests that send user code or make external requests can't be merged. The one exception is the optional local load-test helper in `helper/`, which only runs on the user's own machine.
- **Every claim must be true.** The site's SEO text, FAQ and README describe what the app really does. If you add a format or feature, update `src/lib/seo.ts`, `src/lib/seoPages.ts` and the README in the same pull request.
- **Monochrome UI.** Black, greys and white; colour only for meaning (ok / warn / danger), always with a text label. Use the design tokens in `src/styles/base.css`.
- Be kind. This project follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Getting started

Node 20 or newer.

```bash
git clone https://github.com/LittleBoy9/InfraLens.git
cd InfraLens
npm install
npm run dev        # http://localhost:5173
```

Before opening a pull request:

```bash
npm run check      # typecheck + lint + unit tests + production build
```

Then check the app in the browser: open every example on the landing page and the builder's "Web app starter". The console must stay clean.

## Where things live

The architecture is documented next to the code:

| File | Covers |
|---|---|
| [`CLAUDE.md`](CLAUDE.md) | the whole app: layout, data flow, design system, performance rules, deployment and SEO |
| [`src/core/CLAUDE.md`](src/core/CLAUDE.md) | the format engine: graph model, adapters, renderers, views, layout, security checks |
| [`src/features/builder/CLAUDE.md`](src/features/builder/CLAUDE.md) | the builder: design model, generators, validation, load model |

`src/core` is pure TypeScript (no React) and must run in Node and Vitest.

## Common contributions

- **A new format** (Pulumi, Bicep, Ansible …): follow "Recipe: add a format" in `src/core/CLAUDE.md`. Add a sample in `src/samples/`, its assertions in `src/core/model/build.test.ts`, a deep link in `src/samples/registry.ts` and, ideally, a guide page in `src/lib/seoPages.ts`.
- **A security rule**: add it to the matching file in `src/core/checks/` with a positive *and* a negative test. Only flag values the code itself fixes; never guess about variables.
- **A builder component**: see "Recipes" in `src/features/builder/CLAUDE.md`.
- **A bug fix**: add a test that fails without the fix.

## Pull requests

- One feature or fix per pull request, with tests.
- Conventional commit messages (`feat:`, `fix:`, `docs:`, `test:` …).
- Describe what changed, why, and how you verified it (tests and the browser).

## License

By contributing, you agree that your contributions are licensed under the [GNU AGPL-3.0](LICENSE), the license of this project.
