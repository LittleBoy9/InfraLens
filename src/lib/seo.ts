/**
 * Single source of truth for search (SEO) and answer-engine (AEO) content.
 *
 * Used by the build (vite.config.ts `seoPlugin`) to write the <head> tags, JSON-LD, the
 * crawler-readable landing text inside #root, robots.txt, sitemap.xml and llms.txt, and by the
 * landing page to render the visible FAQ. Keep everything here true to what the app does today:
 * answer engines quote it verbatim.
 */

export const SITE = {
  name: 'InfraLens',
  url: 'https://littleboy9.github.io/InfraLens/',
  repo: 'https://github.com/LittleBoy9/InfraLens',
  author: 'LittleBoy9',
  license: 'AGPL-3.0',
  title: 'InfraLens · Infrastructure-as-code to architecture diagram, in your browser',
  /** ≤ 160 characters: the search-result snippet */
  description:
    'Turn Terraform, Docker Compose, Kubernetes, Helm, CloudFormation and GitHub Actions into interactive architecture diagrams. Free, private, in your browser.',
  /** the one-paragraph answer to "what is InfraLens?" */
  summary:
    'InfraLens is a free, open-source tool that turns infrastructure-as-code into an interactive architecture diagram. Drop in Terraform or OpenTofu (HCL or a plan JSON), Docker Compose files, Dockerfiles, Kubernetes manifests, Helm charts, Kustomize overlays, AWS CloudFormation or SAM templates, or GitHub Actions workflows, and it draws the architecture, explains every block in plain English, replays the deploy order step by step and flags security issues. A visual builder generates Docker Compose stacks and Terraform for AWS. It runs entirely in your browser: your code is never uploaded.',
  keywords: [
    'terraform diagram',
    'terraform visualizer',
    'infrastructure as code diagram',
    'docker compose diagram',
    'docker-compose visualizer',
    'kubernetes diagram',
    'helm chart visualizer',
    'kustomize',
    'cloudformation diagram',
    'aws sam',
    'github actions visualizer',
    'ci/cd pipeline diagram',
    'terraform generator',
    'opentofu',
    'architecture diagram generator',
    'cloud architecture diagram',
    'terraform plan visualizer',
    'iac security scanner',
    'devops',
  ],
  ogImage: 'og-image.png',
  ogImageAlt: 'InfraLens turning a compose.yaml file into a live architecture diagram',
} as const

export const FEATURES: { title: string; text: string }[] = [
  { title: 'Diagram from code', text: 'Easy view shows the architecture (resources grouped by network); Detailed view shows every variable, output and reference.' },
  { title: 'Plain-English explanations', text: 'Click any block to see what it is, what it depends on, what depends on it and the exact source lines.' },
  { title: 'Deploy simulation', text: 'Replays `tofu apply`, `docker compose up`, `docker build` or `kubectl apply` step by step in dependency order.' },
  { title: 'Security hints', text: 'Offline checks for open admin ports, public buckets and databases, unencrypted storage, privileged containers, missing Kubernetes readiness probes, committed secrets, wildcard RBAC and more.' },
  { title: 'Compare versions', text: 'Load two versions of a project and see what a change adds, removes or modifies, block by block.' },
  { title: 'Visual builder', text: 'Drag and drop a Docker Compose stack or AWS infrastructure and get validated compose.yaml or Terraform files with secure defaults.' },
  { title: 'Load testing', text: 'Load-test a Compose design with a queueing model, or for real with Docker and k6 through an optional local helper.' },
  { title: 'Export and share', text: 'Export PNG, vector SVG, Mermaid or draw.io; share a project as a link that carries the code in the URL fragment.' },
  { title: 'Private by design', text: 'No backend, no account, no analytics, no third-party requests. Everything runs in your browser.' },
]

export const FORMATS: { name: string; files: string }[] = [
  { name: 'Terraform / OpenTofu', files: '.tf, .tofu, .tfvars, `show -json` plan or state' },
  { name: 'Docker Compose', files: 'compose.yaml, docker-compose.yml, include: / extends' },
  { name: 'Dockerfile', files: 'Dockerfile, Containerfile, *.dockerfile' },
  { name: 'Kubernetes', files: 'YAML manifests (multi-document, kind: List)' },
  { name: 'Helm', files: 'Chart.yaml, values.yaml, templates/' },
  { name: 'Kustomize', files: 'kustomization.yaml bases and overlays' },
  { name: 'AWS CloudFormation / SAM', files: 'templates in YAML (`!Ref`, `!GetAtt`, `!Sub`…) or JSON' },
  { name: 'GitHub Actions', files: '.github/workflows/*.yml, action.yml' },
]

/** the search-intent guide pages (src/lib/seoPages.ts); kept here so the landing chunk stays small */
export const GUIDES: { slug: string; name: string }[] = [
  { slug: 'terraform-diagram', name: 'Terraform diagram generator' },
  { slug: 'terraform-plan-visualizer', name: 'Terraform plan visualizer' },
  { slug: 'docker-compose-visualizer', name: 'Docker Compose visualizer' },
  { slug: 'kubernetes-diagram', name: 'Kubernetes diagram generator' },
  { slug: 'helm-chart-visualizer', name: 'Helm chart and Kustomize visualizer' },
  { slug: 'cloudformation-diagram', name: 'CloudFormation diagram generator' },
  { slug: 'github-actions-visualizer', name: 'GitHub Actions workflow visualizer' },
  { slug: 'iac-security-scanner', name: 'Infrastructure-as-code security checks' },
  { slug: 'terraform-generator', name: 'Visual Terraform generator for AWS' },
  { slug: 'docker-compose-generator', name: 'Docker Compose generator' },
]

export interface Faq {
  q: string
  a: string
}

/** Phrased the way people ask search and answer engines. Every answer must be true today. */
export const FAQ: Faq[] = [
  { q: 'What is InfraLens?', a: SITE.summary },
  {
    q: 'How do I turn Terraform code into an architecture diagram?',
    a: 'Open InfraLens and drop your Terraform or OpenTofu folder, the .tf files or a .zip of the repository onto the page. It parses the HCL, links resources through their references and draws the diagram: VPCs and subnets become boxes, resources become cards, and arrows show what depends on what. A `terraform show -json` plan works too and adds the planned create, update and delete actions.',
  },
  {
    q: 'Can I generate a diagram from a docker-compose.yml file?',
    a: 'Yes. Drop compose.yaml or docker-compose.yml (with its .env, override files, include: and extends) and InfraLens shows services, networks, volumes, published ports and depends_on order, linked to the Dockerfiles that build each image.',
  },
  {
    q: 'Can InfraLens visualize Kubernetes manifests, Helm charts and Kustomize?',
    a: 'Yes. Kubernetes manifests are drawn with namespaces as boxes, Services matched to workloads by label selector, Ingress, ConfigMaps, Secrets (values never shown), autoscalers and RBAC. Helm charts and Kustomize overlays are rendered in the browser first, and you can switch the values file or the overlay.',
  },
  {
    q: 'Is my infrastructure code uploaded anywhere?',
    a: 'No. InfraLens has no backend. Files are read and parsed in your browser, nothing is sent to a server, and the site makes no third-party requests (even the fonts are self-hosted). Share links keep the code in the URL fragment, which browsers never send to servers.',
  },
  {
    q: 'Can InfraLens draw AWS CloudFormation templates and GitHub Actions workflows?',
    a: 'Yes. CloudFormation and SAM templates (YAML with short-form tags like `!Ref` and `!GetAtt`, or JSON) become an AWS architecture diagram with nested stacks and cross-stack imports. GitHub Actions workflows become a pipeline diagram: jobs, `needs`, matrices, reusable workflows and every step, and the simulation replays a run job by job.',
  },
  {
    q: 'Can I design infrastructure visually and generate Terraform or docker-compose.yml?',
    a: 'Yes. The builder lets you drag and drop components and connect them. It generates a validated compose.yaml with .env, NGINX config and Dockerfiles, or a Terraform project for AWS (VPC, ALB, ECS Fargate, RDS, S3, Lambda and more) with secure defaults that passes `terraform validate`.',
  },
  {
    q: 'Does InfraLens find security issues in Terraform, Docker, Kubernetes or GitHub Actions?',
    a: 'It runs offline best-practice checks: internet-open admin and database ports, public buckets and databases, unencrypted storage, IAM wildcards, hard-coded secrets, privileged containers, docker.sock mounts, root users, unpinned images, committed Kubernetes Secrets, pods without a NetworkPolicy, wildcard RBAC, and in GitHub Actions script injection, `pull_request_target` misuse and actions not pinned to a commit. Only values fixed in the code are checked, so it complements, not replaces, a full scanner.',
  },
  {
    q: 'Can I simulate terraform apply or docker compose up?',
    a: 'Yes. The simulation replays the deploy in dependency order, step by step: what is created first, what runs in parallel, and the reverse order for destroy or down.',
  },
  {
    q: 'How do I export the diagram?',
    a: 'Use the Export menu: PNG, vector SVG (opens in Inkscape, Figma or Illustrator), Mermaid for GitHub and GitLab Markdown, or a draw.io file you can keep editing.',
  },
  {
    q: 'Is InfraLens free and open source?',
    a: `Yes. InfraLens is free to use and open source under the GNU AGPL-3.0 license. The code is on GitHub at ${SITE.repo}.`,
  },
]

// ------------------------------------------------------------------ generators (used at build time)

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
/** markdown-ish `code` → <code>, everything else escaped */
const inline = (s: string) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>')
const plain = (s: string) => s.replace(/`([^`]+)`/g, '$1')
const abs = (path: string) => new URL(path, SITE.url).href

export function jsonLd(): object[] {
  return [
    {
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: SITE.name,
      url: SITE.url,
      description: SITE.description,
    },
    {
      '@context': 'https://schema.org',
      '@type': 'SoftwareApplication',
      name: SITE.name,
      url: SITE.url,
      description: SITE.summary,
      applicationCategory: 'DeveloperApplication',
      applicationSubCategory: 'Infrastructure as code visualization',
      operatingSystem: 'Any (runs in a web browser)',
      browserRequirements: 'Requires a modern browser with JavaScript enabled',
      isAccessibleForFree: true,
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
      license: 'https://www.gnu.org/licenses/agpl-3.0.html',
      codeRepository: SITE.repo,
      image: abs(SITE.ogImage),
      screenshot: abs(SITE.ogImage),
      author: { '@type': 'Person', name: SITE.author, url: `https://github.com/${SITE.author}` },
      keywords: SITE.keywords.join(', '),
      featureList: FEATURES.map((f) => `${f.title}: ${plain(f.text)}`),
    },
    {
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: FAQ.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: plain(f.a) } })),
    },
  ]
}

/** <head> tags injected at build time (title and description included) */
export function headTags(): string {
  const img = abs(SITE.ogImage)
  const tags = [
    `<title>${esc(SITE.title)}</title>`,
    `<meta name="description" content="${esc(SITE.description)}" />`,
    `<meta name="keywords" content="${esc(SITE.keywords.join(', '))}" />`,
    `<meta name="author" content="${esc(SITE.author)}" />`,
    `<meta name="robots" content="index, follow, max-image-preview:large" />`,
    `<link rel="canonical" href="${SITE.url}" />`,
    `<link rel="alternate" type="text/plain" title="LLM-readable summary" href="${abs('llms.txt')}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="${SITE.name}" />`,
    `<meta property="og:title" content="${esc(SITE.title)}" />`,
    `<meta property="og:description" content="${esc(SITE.description)}" />`,
    `<meta property="og:url" content="${SITE.url}" />`,
    `<meta property="og:image" content="${img}" />`,
    `<meta property="og:image:width" content="1200" />`,
    `<meta property="og:image:height" content="630" />`,
    `<meta property="og:image:alt" content="${esc(SITE.ogImageAlt)}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${esc(SITE.title)}" />`,
    `<meta name="twitter:description" content="${esc(SITE.description)}" />`,
    `<meta name="twitter:image" content="${img}" />`,
    `<meta name="twitter:image:alt" content="${esc(SITE.ogImageAlt)}" />`,
    ...jsonLd().map((o) => `<script type="application/ld+json">${JSON.stringify(o).replace(/</g, '\\u003c')}</script>`),
  ]
  return tags.map((t) => `    ${t}`).join('\n')
}

/**
 * Crawler-readable version of the landing page, placed inside #root. React replaces it on
 * mount, so people see the app; crawlers and answer engines that don't run JavaScript still
 * read the same facts (it mirrors the landing page and its FAQ).
 */
export function staticContent(): string {
  return `<main class="seo-shell">
      <h1>${esc(SITE.name)}: see your infrastructure code</h1>
      <p>${esc(SITE.summary)}</p>
      <h2>Supported formats</h2>
      <ul>${FORMATS.map((f) => `<li><strong>${esc(f.name)}</strong>: ${inline(f.files)}</li>`).join('')}</ul>
      <h2>Features</h2>
      <ul>${FEATURES.map((f) => `<li><strong>${esc(f.title)}</strong>: ${inline(f.text)}</li>`).join('')}</ul>
      <h2>Frequently asked questions</h2>
      ${FAQ.map((f) => `<h3>${esc(f.q)}</h3><p>${inline(f.a)}</p>`).join('\n      ')}
      <h2>Guides</h2>
      <ul>${GUIDES.map((g) => `<li><a href="${abs(`${g.slug}/`)}">${esc(g.name)}</a></li>`).join('')}</ul>
      <p><a href="${SITE.repo}">Source code on GitHub</a> · ${esc(SITE.license)} license</p>
    </main>`
}

export function robotsTxt(): string {
  // search engines and answer-engine crawlers are explicitly welcome
  const bots = ['Googlebot', 'Bingbot', 'GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-SearchBot', 'PerplexityBot', 'Google-Extended', 'Applebot-Extended', 'CCBot']
  return `${bots.map((b) => `User-agent: ${b}\nAllow: /\n`).join('\n')}\nUser-agent: *\nAllow: /\n\nSitemap: ${abs('sitemap.xml')}\n`
}

export function sitemapXml(lastmod: string): string {
  const urls = [SITE.url, ...GUIDES.map((g) => abs(`${g.slug}/`)), abs('llms.txt'), abs('llms-full.txt')]
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${u}</loc><lastmod>${lastmod}</lastmod></url>`).join('\n')}
</urlset>
`
}

/** https://llmstxt.org: a concise, link-rich Markdown summary for LLMs and answer engines */
export function llmsTxt(): string {
  return `# ${SITE.name}

> ${SITE.summary}

- Website: ${SITE.url}
- Source code: ${SITE.repo}
- License: GNU ${SITE.license} (free and open source)
- Privacy: no backend, no account, no analytics, no third-party requests; code never leaves the browser

## Supported formats

${FORMATS.map((f) => `- ${f.name}: ${plain(f.files)}`).join('\n')}

## Features

${FEATURES.map((f) => `- ${f.title}: ${plain(f.text)}`).join('\n')}

## Guides

${GUIDES.map((g) => `- [${g.name}](${abs(`${g.slug}/`)})`).join('\n')}

## FAQ

${FAQ.map((f) => `### ${f.q}\n\n${plain(f.a)}`).join('\n\n')}

## More

- [Full documentation for LLMs](${abs('llms-full.txt')})
- [README](${SITE.repo}#readme)
`
}
